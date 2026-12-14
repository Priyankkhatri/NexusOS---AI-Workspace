import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  BrowserOperationName,
  DEFAULT_BROWSER_RESOURCE_LIMITS,
  ExecutionLeaseHeader,
} from '@nexusos/contracts';
import {
  PolicyEvaluator,
  PolicyDecisionRequest,
  PolicyDecisionResult,
  PolicyEffect,
  PolicySnapshot,
} from '@nexusos/policy';
import { computeLeaseSignature } from '@nexusos/backend';
import { ExecutionLeaseBoundary } from '../src/permissions/lease-boundary.js';
import {
  DomainSecurityService,
  DomainSecurityResult,
} from '../src/runtimes/browser/domain-security.js';
import { BrowserSessionManager } from '../src/runtimes/browser/session-manager.js';
import { PlaywrightBrowserEngine } from '../src/runtimes/browser/engine.js';
import { BrowserRuntime } from '../src/runtimes/browser/runtime.js';

class AllowAllPolicyEvaluator implements PolicyEvaluator {
  async evaluate(request: PolicyDecisionRequest): Promise<PolicyDecisionResult> {
    return {
      decisionId: crypto.randomUUID(),
      effect: PolicyEffect.ALLOW,
      allowed: true,
      policyVersion: '1.0.0',
      policyHash: 'chromium-test-policy-hash',
      reason: 'Allowed in Chromium integration test',
      evaluatedAt: new Date().toISOString(),
      requestId: request.context.requestId,
      correlationId: request.context.correlationId,
    };
  }

  getSnapshot(): PolicySnapshot {
    return {
      policyVersion: '1.0.0',
      policyHash: 'chromium-test-policy-hash',
      createdAt: new Date().toISOString(),
      rules: [],
    };
  }
}

/**
 * Test-only DomainSecurityService subclass that permits ONLY the deterministic
 * local fixture server origin (`http://127.0.0.1:<port>`), while preserving all
 * SSRF, scheme, metadata, private-IP, and unauthorized-domain protections for
 * every other destination.
 */
class LoopbackFixtureDomainSecurityService extends DomainSecurityService {
  constructor(private readonly allowedFixtureOrigin: string) {
    super();
  }

  public override validateUrl(rawUrl: string, allowedDomains: string[]): DomainSecurityResult {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.origin === this.allowedFixtureOrigin) {
        if (
          allowedDomains.length > 0 &&
          !allowedDomains.includes('127.0.0.1') &&
          !allowedDomains.includes(parsed.host)
        ) {
          return {
            valid: false,
            normalizedUrl: rawUrl,
            error: {
              code: 'UNAUTHORIZED_DOMAIN',
              message: `Fixture host '${parsed.host}' is not in allowedDomains.`,
            },
          };
        }
        return {
          valid: true,
          normalizedUrl: parsed.toString(),
          domain: parsed.hostname,
        };
      }
    } catch {
      // Fall through to strict production validation
    }
    return super.validateUrl(rawUrl, allowedDomains);
  }
}

const TEST_LEASE_SECRET = 'chromium-integration-test-lease-secret-32-chars';

function createSignedLease(taskId: string, tenantId: string): ExecutionLeaseHeader {
  const unsigned = {
    lease_id: crypto.randomUUID(),
    task_id: taskId,
    agent_id: 'chromium-test-agent',
    tenant_id: tenantId,
    issued_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 120_000).toISOString(),
    scopes: [
      'browser:read',
      'browser:write',
      BrowserOperationName.NAVIGATE,
      BrowserOperationName.EXTRACT,
      BrowserOperationName.INTERACT,
      BrowserOperationName.SCREENSHOT,
      BrowserOperationName.DOWNLOAD,
      BrowserOperationName.UPLOAD,
      BrowserOperationName.CLEAR_SESSION,
    ],
    nonce: crypto.randomUUID(),
  };
  return {
    ...unsigned,
    signature: computeLeaseSignature(unsigned, TEST_LEASE_SECRET),
  };
}

describe('Task 068/Prompt 4 — Real Headless Chromium Integration Suite', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let runtime: BrowserRuntime;
  let leaseBoundary: ExecutionLeaseBoundary;
  let lastUploadedPayload = '';
  let formSubmitHits = 0;
  const downloadBytes = Buffer.from('NEXUSOS_REAL_CHROMIUM_DOWNLOAD_PAYLOAD_2026\n', 'utf8');

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusos-chromium-int-'));

    server = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/' || reqUrl.startsWith('/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html>
<head><title>NexusOS Fixture</title></head>
<body>
  <h1 id="heading">NexusOS Real Chromium Fixture</h1>
  <p id="status-text">Initial State</p>
  <button id="action-btn" type="button" onclick="document.getElementById('status-text').textContent = 'Button Clicked';">Click Me</button>
  <form id="demo-form" action="/save-note" method="POST">
    <input id="note-input" name="note" type="text" placeholder="Enter note" />
    <input id="secret-field" name="secret" type="password" placeholder="Password" />
    <button id="submit-btn" type="submit">Submit</button>
  </form>
  <input id="file-upload" type="file" />
  <div id="upload-status">No file</div>
  <script>
    document.getElementById('file-upload').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const text = await file.text();
      await fetch('/upload-receiver', { method: 'POST', body: text });
      document.getElementById('upload-status').textContent = 'Uploaded: ' + file.name + ':' + text.length;
    });
  </script>
</body>
</html>`);
        return;
      }

      if (reqUrl === '/storage-test') {
        const cookieHeader = req.headers.cookie ?? '';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          ...(req.headers['x-set-cookie'] ? {} : {}),
        });
        res.end(`<!DOCTYPE html>
<html>
<body>
  <div id="cookie-val">${cookieHeader}</div>
  <div id="ls-val"></div>
  <script>
    document.getElementById('ls-val').textContent = localStorage.getItem('session_marker') || 'none';
  </script>
</body>
</html>`);
        return;
      }

      if (reqUrl.startsWith('/set-cookie?val=')) {
        const val = decodeURIComponent(reqUrl.slice('/set-cookie?val='.length));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': `nexus_test=${val}; Path=/`,
        });
        res.end(`<!DOCTYPE html><html><body>
          <div id="set-ok">Cookie set: ${val}</div>
          <script>localStorage.setItem('session_marker', ${JSON.stringify(val)});</script>
        </body></html>`);
        return;
      }

      if (reqUrl === '/download/sample.bin') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="sample.bin"',
          'Content-Length': String(downloadBytes.length),
        });
        res.end(downloadBytes);
        return;
      }

      if (reqUrl === '/redirect-evil') {
        res.writeHead(302, { Location: 'https://evil-blocked.example.com/landing' });
        res.end();
        return;
      }

      if (reqUrl === '/upload-receiver' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          lastUploadedPayload = Buffer.concat(chunks).toString('utf8');
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('OK');
        });
        return;
      }

      if (reqUrl === '/click-submit-test') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html>
<head><title>Click Submit Guard</title></head>
<body>
  <div id="click-state">Ready</div>
  <form id="innocuous-form" action="/save-entry" method="POST">
    <input id="plain-note" name="note" type="text" placeholder="Note" />
    <button id="continue" type="submit">Continue</button>
    <button id="implicit-save">Save</button>
    <input id="input-go" type="submit" value="Go" />
    <input id="input-img" type="image" alt="Proceed" />
    <button id="helper-btn" type="button" onclick="document.getElementById('click-state').textContent = 'Helper Clicked';">Helper</button>
  </form>
</body>
</html>`);
        return;
      }

      if (reqUrl === '/save-entry') {
        formSubmitHits++;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!DOCTYPE html><html><body>Submitted</body></html>');
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind fixture HTTP server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const domainSecurity = new LoopbackFixtureDomainSecurityService(baseUrl);
    const engine = new PlaywrightBrowserEngine(domainSecurity);
    const sessionManager = new BrowserSessionManager({
      ...DEFAULT_BROWSER_RESOURCE_LIMITS,
      maxConcurrentSessions: 3,
    });
    leaseBoundary = new ExecutionLeaseBoundary(new AllowAllPolicyEvaluator(), TEST_LEASE_SECRET);
    runtime = new BrowserRuntime(
      leaseBoundary,
      domainSecurity,
      sessionManager,
      undefined,
      undefined,
      engine,
    );
  });

  after(async () => {
    await runtime.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('loads real webpage, extracts text, clicks button, fills field, blocks sensitive submit, captures valid PNG, downloads and uploads real files', async () => {
    const taskId = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const lease = createSignedLease(taskId, tenantId);
    const ctx = { lease, allowedRoots: [tmpDir] };

    const session = runtime.sessionManager.createSession(taskId, workspaceId, tmpDir, tenantId);

    // 1. Navigate to real fixture page
    const nav = await runtime.navigate(
      {
        sessionId: session.sessionId,
        url: `${baseUrl}/index.html`,
        allowedDomains: ['127.0.0.1'],
      },
      ctx,
    );
    assert.equal(nav.result.success, true, JSON.stringify(nav.result.error));
    assert.equal(nav.result.data, `${baseUrl}/index.html`);

    // 2. Extract real page text (full page & selector-scoped)
    const fullExtract = await runtime.extractContent({ sessionId: session.sessionId }, ctx);
    assert.equal(fullExtract.result.success, true);
    assert.ok(fullExtract.result.data?.includes('NexusOS Real Chromium Fixture'));

    const scopedExtract = await runtime.extractContent(
      { sessionId: session.sessionId, selector: '#status-text' },
      ctx,
    );
    assert.equal(scopedExtract.result.success, true);
    assert.equal(scopedExtract.result.data?.trim(), 'Initial State');

    // 3. Normal button click changes real DOM state
    const clickRes = await runtime.interactForm(
      {
        sessionId: session.sessionId,
        selector: '#action-btn',
        actionType: 'click',
      },
      ctx,
    );
    assert.equal(clickRes.result.success, true, JSON.stringify(clickRes.result));

    const updatedText = await runtime.extractContent(
      { sessionId: session.sessionId, selector: '#status-text' },
      ctx,
    );
    assert.equal(updatedText.result.data?.trim(), 'Button Clicked');

    // 4. Normal form field can be filled
    const fillRes = await runtime.interactForm(
      {
        sessionId: session.sessionId,
        selector: '#note-input',
        actionType: 'fill',
        value: 'hello-chromium',
      },
      ctx,
    );
    assert.equal(fillRes.result.success, true);

    // 5. Submit action & password field are blocked with human intervention
    const submitRes = await runtime.interactForm(
      {
        sessionId: session.sessionId,
        selector: '#submit-btn',
        actionType: 'submit',
      },
      ctx,
    );
    assert.equal(submitRes.result.success, false);
    assert.equal(submitRes.result.humanInterventionRequired, true);

    const passwordRes = await runtime.interactForm(
      {
        sessionId: session.sessionId,
        selector: '#secret-field',
        actionType: 'fill',
        value: 'super-secret',
      },
      ctx,
    );
    assert.equal(passwordRes.result.success, false);
    assert.equal(passwordRes.result.humanInterventionRequired, true);

    // 6. Real PNG screenshot is produced and has valid PNG magic header + IHDR
    const screenshotPath = path.join(tmpDir, 'real-shot.png');
    const shotRes = await runtime.captureScreenshot(
      {
        sessionId: session.sessionId,
        destinationPath: screenshotPath,
        format: 'png',
      },
      ctx,
    );
    assert.equal(shotRes.result.success, true);
    assert.ok(fs.existsSync(screenshotPath));
    const pngBuf = fs.readFileSync(screenshotPath);
    assert.ok(pngBuf.length > 100);
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    assert.equal(pngBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    // IHDR chunk at bytes 12..16
    assert.equal(pngBuf.subarray(12, 16).toString('ascii'), 'IHDR');

    // 7. Real downloadable fixture file saved with exact matching bytes
    const downloadDest = path.join(tmpDir, 'sample.bin');
    const dlRes = await runtime.downloadFile(
      {
        sessionId: session.sessionId,
        downloadUrl: `${baseUrl}/download/sample.bin`,
        destinationPath: downloadDest,
        allowedDomains: ['127.0.0.1'],
      },
      ctx,
    );
    assert.equal(dlRes.result.success, true);
    assert.deepEqual(fs.readFileSync(downloadDest), downloadBytes);

    // 8. Real file upload reaches the fixture page
    const uploadSource = path.join(tmpDir, 'upload-payload.txt');
    const uploadText = 'REAL_UPLOAD_CONTENT_12345';
    fs.writeFileSync(uploadSource, uploadText, 'utf8');

    const upRes = await runtime.uploadFile(
      {
        sessionId: session.sessionId,
        selector: '#file-upload',
        sourceFilePath: uploadSource,
      },
      ctx,
    );
    assert.equal(upRes.result.success, true);

    // Wait briefly for the page's fetch('/upload-receiver') to complete
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(lastUploadedPayload, uploadText);

    await runtime.clearSession({ sessionId: session.sessionId }, ctx);
  });

  it('denies redirects to blocked domains and blocks private-network SSRF targets', async () => {
    const taskId = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const lease = createSignedLease(taskId, tenantId);
    const ctx = { lease, allowedRoots: [tmpDir] };

    const session = runtime.sessionManager.createSession(taskId, workspaceId, tmpDir, tenantId);

    // 9. Redirect to unauthorized external domain is denied
    const redirectRes = await runtime.navigate(
      {
        sessionId: session.sessionId,
        url: `${baseUrl}/redirect-evil`,
        allowedDomains: ['127.0.0.1'],
      },
      ctx,
    );
    assert.equal(redirectRes.result.success, false);
    assert.ok(
      redirectRes.result.error?.code === 'UNAUTHORIZED_REDIRECT' ||
        redirectRes.result.error?.code === 'UNAUTHORIZED_DOMAIN',
    );

    // 10. Private-network / metadata target is blocked
    const ssrfRes = await runtime.navigate(
      {
        sessionId: session.sessionId,
        url: 'http://169.254.169.254/latest/meta-data/',
        allowedDomains: ['127.0.0.1'],
      },
      ctx,
    );
    assert.equal(ssrfRes.result.success, false);
    assert.ok(
      ssrfRes.result.error?.code === 'PROHIBITED_DESTINATION' ||
        ssrfRes.result.error?.code === 'SSRF_BLOCKED',
    );

    await runtime.clearSession({ sessionId: session.sessionId }, ctx);
  });

  it('blocks native form submission through click actions on innocuous submit controls while allowing non-submit buttons and fields', async () => {
    formSubmitHits = 0;
    const taskId = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const lease = createSignedLease(taskId, tenantId);
    const ctx = { lease, allowedRoots: [tmpDir] };

    const session = runtime.sessionManager.createSession(taskId, workspaceId, tmpDir, tenantId);
    const targetUrl = `${baseUrl}/click-submit-test`;
    const nav = await runtime.navigate(
      {
        sessionId: session.sessionId,
        url: targetUrl,
        allowedDomains: ['127.0.0.1'],
      },
      ctx,
    );
    assert.equal(nav.result.success, true, JSON.stringify(nav.result.error));

    // 1. <button id="continue" type="submit">Continue</button> clicked with actionType: 'click'
    const btnSubmit = await runtime.interactForm(
      { sessionId: session.sessionId, selector: '#continue', actionType: 'click' },
      ctx,
    );
    assert.equal(btnSubmit.result.success, false);
    assert.equal(btnSubmit.result.humanInterventionRequired, true);
    assert.equal(btnSubmit.result.receipt?.status, 'INTERVENTION_REQUIRED');

    // 2. <button id="implicit-save">Save</button> (omitted type inside form) clicked
    const implicitBtn = await runtime.interactForm(
      { sessionId: session.sessionId, selector: '#implicit-save', actionType: 'click' },
      ctx,
    );
    assert.equal(implicitBtn.result.success, false);
    assert.equal(implicitBtn.result.humanInterventionRequired, true);
    assert.equal(implicitBtn.result.receipt?.status, 'INTERVENTION_REQUIRED');

    // 3. <input type="submit"> and <input type="image"> clicked
    const inputSubmit = await runtime.interactForm(
      { sessionId: session.sessionId, selector: '#input-go', actionType: 'click' },
      ctx,
    );
    assert.equal(inputSubmit.result.success, false);
    assert.equal(inputSubmit.result.humanInterventionRequired, true);
    assert.equal(inputSubmit.result.receipt?.status, 'INTERVENTION_REQUIRED');

    const inputImage = await runtime.interactForm(
      { sessionId: session.sessionId, selector: '#input-img', actionType: 'click' },
      ctx,
    );
    assert.equal(inputImage.result.success, false);
    assert.equal(inputImage.result.humanInterventionRequired, true);
    assert.equal(inputImage.result.receipt?.status, 'INTERVENTION_REQUIRED');

    // Server-side endpoint must have received zero requests and page must not have navigated
    assert.equal(formSubmitHits, 0);
    assert.equal(runtime.sessionManager.getSession(session.sessionId)?.activeUrl, targetUrl);

    // 4. Normal <button type="button"> inside the same form remains clickable
    const helperClick = await runtime.interactForm(
      { sessionId: session.sessionId, selector: '#helper-btn', actionType: 'click' },
      ctx,
    );
    assert.equal(helperClick.result.success, true, JSON.stringify(helperClick.result));
    const clickState = await runtime.extractContent(
      { sessionId: session.sessionId, selector: '#click-state' },
      ctx,
    );
    assert.equal(clickState.result.data?.trim(), 'Helper Clicked');

    // 5. Normal non-sensitive text field remains fillable
    const fillNote = await runtime.interactForm(
      {
        sessionId: session.sessionId,
        selector: '#plain-note',
        actionType: 'fill',
        value: 'safe-note-value',
      },
      ctx,
    );
    assert.equal(fillNote.result.success, true, JSON.stringify(fillNote.result));
    assert.equal(formSubmitHits, 0);

    await runtime.clearSession({ sessionId: session.sessionId }, ctx);
  });

  it('isolates cookies/storage across sessions, clears one session without affecting another, and enforces maxConcurrentSessions', async () => {
    const taskA = crypto.randomUUID();
    const taskB = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();

    const leaseA = createSignedLease(taskA, tenantId);
    const leaseB = createSignedLease(taskB, tenantId);
    const ctxA = { lease: leaseA, allowedRoots: [tmpDir] };
    const ctxB = { lease: leaseB, allowedRoots: [tmpDir] };

    const sessA = runtime.sessionManager.createSession(taskA, workspaceId, tmpDir, tenantId);
    const sessB = runtime.sessionManager.createSession(taskB, workspaceId, tmpDir, tenantId);

    // Set cookie & localStorage in Session A
    const setRes = await runtime.navigate(
      {
        sessionId: sessA.sessionId,
        url: `${baseUrl}/set-cookie?val=alpha_only`,
        allowedDomains: ['127.0.0.1'],
      },
      ctxA,
    );
    assert.equal(setRes.result.success, true);

    // 11. Session B must NOT see Session A's cookie or localStorage
    await runtime.navigate(
      {
        sessionId: sessB.sessionId,
        url: `${baseUrl}/storage-test`,
        allowedDomains: ['127.0.0.1'],
      },
      ctxB,
    );
    const cookieB = await runtime.extractContent(
      { sessionId: sessB.sessionId, selector: '#cookie-val' },
      ctxB,
    );
    const lsB = await runtime.extractContent(
      { sessionId: sessB.sessionId, selector: '#ls-val' },
      ctxB,
    );
    assert.equal(cookieB.result.data?.trim(), '');
    assert.equal(lsB.result.data?.trim(), 'none');

    // Enforce maxConcurrentSessions (configured to 3 above; create 3rd then 4th fails)
    const taskC = `task_${crypto.randomUUID()}`;
    const sessC = runtime.sessionManager.createSession(taskC, workspaceId, tmpDir, tenantId);
    assert.throws(() => {
      runtime.sessionManager.createSession(
        `task_${crypto.randomUUID()}`,
        workspaceId,
        tmpDir,
        tenantId,
      );
    }, /Concurrent browser session limit/);

    // 12. Clearing Session A closes its context & removes profile without affecting Session B
    const clearA = await runtime.clearSession({ sessionId: sessA.sessionId }, ctxA);
    assert.equal(clearA.result.success, true);
    assert.equal(fs.existsSync(sessA.profilePath), false);

    const checkB = await runtime.extractContent(
      { sessionId: sessB.sessionId, selector: '#ls-val' },
      ctxB,
    );
    assert.equal(checkB.result.success, true);
    assert.equal(checkB.result.data?.trim(), 'none');

    // 13. Shutdown closes all remaining browser contexts cleanly
    await runtime.shutdown();
    assert.equal(runtime.sessionManager.listSessions().length, 0);
    assert.equal(fs.existsSync(sessB.profilePath), false);
    assert.equal(fs.existsSync(sessC.profilePath), false);
  });
});
