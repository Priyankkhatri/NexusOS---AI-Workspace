import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadControlPlaneConfig,
  createControlPlaneRuntime,
  parsePolicyRulesJson,
  INSECURE_DEFAULT_IDENTITY_SECRET,
  ControlPlaneRuntime,
} from '../src/index.js';
import { base64UrlEncode, PrincipalType } from '@nexusos/identity';
import { SqliteTaskRepository } from '@nexusos/backend';
import { TaskLifecycleState } from '@nexusos/contracts';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = '33333333-3333-4333-8333-333333333333';
const AGENT_A = '44444444-4444-4444-8444-444444444444';

const TEST_IDENTITY_SECRET = 'nexusos-cp-identity-secret-key-min-32-chars-01!';
const TEST_LEASE_SECRET = 'nexusos-cp-lease-signing-secret-min-32-chars-02!';
const TEST_RECEIPT_SECRET = 'nexusos-cp-receipt-verify-secret-min-32-chars-03!';
const TEST_ISSUER = 'https://auth.nexusos.internal';
const TEST_AUDIENCE = 'nexusos-control-plane';

function signTestJwt(
  payloadOverrides: Record<string, unknown>,
  secret: string = TEST_IDENTITY_SECRET,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: TEST_ISSUER,
      aud: TEST_AUDIENCE,
      sub: USER_A,
      tenant_id: TENANT_A,
      principal_type: PrincipalType.USER,
      roles: ['operator'],
      iat: nowSec - 10,
      exp: nowSec + 3600,
      ...payloadOverrides,
    }),
  );
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest(),
  );
  return `${header}.${payload}.${sig}`;
}

function createTestEnv(
  dbPath: string,
  extra?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    LOG_LEVEL: 'error',
    TASKS_DB_PATH: dbPath,
    IDENTITY_ISSUER: TEST_ISSUER,
    IDENTITY_AUDIENCE: TEST_AUDIENCE,
    IDENTITY_SECRET_KEY: TEST_IDENTITY_SECRET,
    LEASE_SIGNING_SECRET: TEST_LEASE_SECRET,
    RECEIPT_VERIFICATION_SECRET: TEST_RECEIPT_SECRET,
    POLICY_RULES_JSON: JSON.stringify([
      {
        ruleId: 'allow-operator-task-exec',
        actionName: 'task:execute',
        resourceType: 'task',
        requiredRole: 'operator',
        effect: 'ALLOW',
      },
      {
        ruleId: 'allow-device-read-lease',
        actionName: 'lease:execute',
        resourceType: 'agent-execution-plane',
        requiredScope: 'device:read',
        effect: 'ALLOW',
      },
    ]),
    ...extra,
  };
}

describe('Control-Plane Bootstrap, Persistence, Dashboard Serving & Security', () => {
  let tempDir: string;
  let dbPath: string;
  const runtimesToCleanup: ControlPlaneRuntime[] = [];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusos-cp-test-'));
    dbPath = path.join(tempDir, 'control-plane-tasks.db');
  });

  afterEach(async () => {
    while (runtimesToCleanup.length > 0) {
      const rt = runtimesToCleanup.pop();
      if (rt) {
        await rt.stop().catch(() => {});
      }
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup errors
    }
  });

  // ------------------------------------------------------------
  // 1. Composition & Configuration Security
  // ------------------------------------------------------------
  describe('Composition & Configuration', () => {
    it('composes real TaskController, persistent SqliteTaskRepository, shared event bus, and approval host', async () => {
      const config = loadControlPlaneConfig(createTestEnv(dbPath));
      const runtime = createControlPlaneRuntime(config);
      runtimesToCleanup.push(runtime);

      assert.ok(runtime.taskController, 'TaskController must be composed');
      assert.ok(
        runtime.taskRepository instanceof SqliteTaskRepository,
        'TaskRepository must be SqliteTaskRepository when TASKS_DB_PATH is provided',
      );
      assert.strictEqual(
        runtime.taskController.getTaskRepository(),
        runtime.taskRepository,
        'TaskController must receive the exact shared TaskRepository instance',
      );
      assert.strictEqual(
        runtime.taskController.getStreamEventBus(),
        runtime.streamEventBus,
        'TaskController must share TenantStreamEventBus',
      );
      assert.strictEqual(
        runtime.agentDirectory.getStreamEventBus(),
        runtime.streamEventBus,
        'AgentDirectoryService must share TenantStreamEventBus',
      );
      assert.strictEqual(
        runtime.delegationCoordinator.getStreamEventBus(),
        runtime.streamEventBus,
        'DelegationCoordinator must share TenantStreamEventBus',
      );
      assert.ok(runtime.approvalHost, 'NativeApprovalHost must be composed');
      assert.ok(runtime.leaseBoundary, 'ExecutionLeaseBoundary must be composed');

      // Verify approval host uses the same lease validation secret
      const lease = runtime.leaseIssuer.issueLease({
        taskId: crypto.randomUUID(),
        agentId: AGENT_A,
        tenantId: TENANT_A,
        scopes: ['device:read'],
        policyHash: runtime.policyEvaluator.getSnapshot().policyHash,
      });
      const validation = await runtime.leaseBoundary.validateLease(lease);
      assert.equal(validation.valid, true);

      // Tampering with lease fails validation
      const tamperedValidation = await runtime.leaseBoundary.validateLease({
        ...lease,
        scopes: ['admin:all'],
      });
      assert.equal(tamperedValidation.valid, false);
    });

    it('production startup rejects missing, default, placeholder, or short secrets and :memory: DB', () => {
      const baseProdEnv: Record<string, string> = {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '0',
        TASKS_DB_PATH: dbPath,
        IDENTITY_ISSUER: TEST_ISSUER,
        IDENTITY_AUDIENCE: TEST_AUDIENCE,
        IDENTITY_SECRET_KEY: TEST_IDENTITY_SECRET,
        LEASE_SIGNING_SECRET: TEST_LEASE_SECRET,
        RECEIPT_VERIFICATION_SECRET: TEST_RECEIPT_SECRET,
      };

      // Valid production config succeeds
      const validProd = loadControlPlaneConfig(baseProdEnv);
      assert.equal(validProd.backend.nodeEnv, 'production');

      // Missing IDENTITY_SECRET_KEY
      assert.throws(
        () => loadControlPlaneConfig({ ...baseProdEnv, IDENTITY_SECRET_KEY: undefined }),
        /IDENTITY_SECRET_KEY/,
      );

      // Default sample identity secret
      assert.throws(
        () =>
          loadControlPlaneConfig({
            ...baseProdEnv,
            IDENTITY_SECRET_KEY: INSECURE_DEFAULT_IDENTITY_SECRET,
          }),
        /IDENTITY_SECRET_KEY/,
      );

      // Placeholder secret
      assert.throws(
        () =>
          loadControlPlaneConfig({
            ...baseProdEnv,
            LEASE_SIGNING_SECRET: 'REPLACE_WITH_GENERATED_32_BYTE_LEASE_SECRET',
          }),
        /LEASE_SIGNING_SECRET/,
      );

      // Missing RECEIPT_VERIFICATION_SECRET
      assert.throws(
        () => loadControlPlaneConfig({ ...baseProdEnv, RECEIPT_VERIFICATION_SECRET: undefined }),
        /RECEIPT_VERIFICATION_SECRET/,
      );

      // Short secret
      assert.throws(
        () => loadControlPlaneConfig({ ...baseProdEnv, LEASE_SIGNING_SECRET: 'too-short' }),
        /LEASE_SIGNING_SECRET/,
      );

      // :memory: DB rejected in production
      assert.throws(
        () => loadControlPlaneConfig({ ...baseProdEnv, TASKS_DB_PATH: ':memory:' }),
        /:memory:/,
      );
    });

    it('rejects malformed POLICY_RULES_JSON', () => {
      assert.throws(() => parsePolicyRulesJson('{not valid json'), /POLICY_RULES_JSON/);
      assert.throws(
        () => parsePolicyRulesJson(JSON.stringify([{ ruleId: 'bad', effect: 'INVALID' }])),
        /POLICY_RULES_JSON schema/,
      );
      assert.deepEqual(parsePolicyRulesJson(undefined), []);
    });
  });

  // ------------------------------------------------------------
  // 2. Durable SQLite Persistence Across Restart
  // ------------------------------------------------------------
  describe('Persistence and Restart', () => {
    it('creates task via HTTP, persists in SQLite across restart, and enforces tenant isolation', async () => {
      // Instance 1
      const config1 = loadControlPlaneConfig(createTestEnv(dbPath));
      const runtime1 = createControlPlaneRuntime(config1);
      runtimesToCleanup.push(runtime1);
      const port1 = await runtime1.start();
      const baseUrl1 = `http://127.0.0.1:${port1}`;

      const tokenA = signTestJwt({ tenant_id: TENANT_A, sub: USER_A });
      const createRes = await fetch(`${baseUrl1}/v1/tasks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          title: 'Persistent SQLite Task',
          targetAgentId: AGENT_A,
          capabilityId: 'device.queryInfo',
          runtimeCategory: 'DEVICE',
          parameters: { detail: 'full' },
          requestedScope: 'device:read',
        }),
      });
      assert.equal(createRes.status, 201);
      const createdBody = (await createRes.json()) as {
        task: { taskId: string; state: string; tenantId: string };
        policyAllowed: boolean;
      };
      assert.equal(createdBody.policyAllowed, true);
      assert.equal(createdBody.task.state, TaskLifecycleState.LEASED);

      const taskId = createdBody.task.taskId;

      // Stop runtime 1 cleanly -> SQLite repository closed
      await runtime1.stop();
      assert.equal(runtime1.taskRepository.isOpen(), false);

      // Instance 2 pointing to same SQLite DB
      const config2 = loadControlPlaneConfig(createTestEnv(dbPath));
      const runtime2 = createControlPlaneRuntime(config2);
      runtimesToCleanup.push(runtime2);
      const port2 = await runtime2.start();
      const baseUrl2 = `http://127.0.0.1:${port2}`;

      // Task remains available after restart for Tenant A
      const getResA = await fetch(`${baseUrl2}/v1/tasks/${taskId}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(getResA.status, 200);
      const fetchedTask = (await getResA.json()) as {
        taskId: string;
        title: string;
        state: string;
      };
      assert.equal(fetchedTask.taskId, taskId);
      assert.equal(fetchedTask.title, 'Persistent SQLite Task');
      assert.equal(fetchedTask.state, TaskLifecycleState.LEASED);

      // Tenant B cannot access Tenant A's task (404 non-disclosing)
      const tokenB = signTestJwt({
        tenant_id: TENANT_B,
        sub: '55555555-5555-4555-8555-555555555555',
      });
      const getResB = await fetch(`${baseUrl2}/v1/tasks/${taskId}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(getResB.status, 404);
    });
  });

  // ------------------------------------------------------------
  // 3. HTTP, Health, Readiness & Static Dashboard Serving
  // ------------------------------------------------------------
  describe('HTTP, Readiness & Static Dashboard Serving', () => {
    it('serves built dashboard HTML/assets safely, preserves API 404s, and blocks path traversal', async () => {
      const dashDistDir = path.resolve(process.cwd(), 'apps/web-dashboard/dist');
      const hasBuiltDash = fs.existsSync(path.join(dashDistDir, 'index.html'));
      const staticDir = hasBuiltDash ? dashDistDir : path.join(tempDir, 'dash-dist');

      if (!hasBuiltDash) {
        fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
        fs.writeFileSync(
          path.join(staticDir, 'index.html'),
          '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body><script type="module" src="/assets/app.js"></script></body></html>',
        );
        fs.writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log("nexusos");');
        fs.writeFileSync(path.join(staticDir, 'assets', 'app.css'), 'body { color: #fff; }');
      }

      // Put a forbidden dotfile & db file inside temp static test check if temp
      const config = loadControlPlaneConfig(
        createTestEnv(dbPath, { DASHBOARD_DIST_DIR: staticDir }),
      );
      const runtime = createControlPlaneRuntime(config);
      runtimesToCleanup.push(runtime);
      const port = await runtime.start();
      const baseUrl = `http://127.0.0.1:${port}`;

      // Liveness & Readiness
      const liveRes = await fetch(`${baseUrl}/health/liveness`);
      assert.equal(liveRes.status, 200);
      const readyRes = await fetch(`${baseUrl}/health/readiness`);
      assert.equal(readyRes.status, 200);

      // Root serves index.html without raw ./src/main.ts
      const indexRes = await fetch(`${baseUrl}/`);
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get('content-type') ?? '', /text\/html/);
      assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
      const html = await indexRes.text();
      assert.ok(
        !html.includes('./src/main.ts'),
        'Built dashboard must not reference raw src/main.ts',
      );

      // HEAD / works
      const headRes = await fetch(`${baseUrl}/`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.ok(Number(headRes.headers.get('content-length')) > 0);
      assert.equal(await headRes.text(), '');

      // Referenced JS/CSS assets served with proper content types
      const jsMatch = html.match(/\/assets\/[^"']+\.js/);
      if (jsMatch) {
        const jsRes = await fetch(`${baseUrl}${jsMatch[0]}`);
        assert.equal(jsRes.status, 200);
        assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);
      }
      const cssMatch = html.match(/\/assets\/[^"']+\.css/);
      if (cssMatch) {
        const cssRes = await fetch(`${baseUrl}${cssMatch[0]}`);
        assert.equal(cssRes.status, 200);
        assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/);
      }

      // Missing static asset returns 404
      const missingAsset = await fetch(`${baseUrl}/assets/does-not-exist.js`);
      assert.equal(missingAsset.status, 404);

      // Path traversal & encoded traversal rejected
      const traversal1 = await fetch(`${baseUrl}/../package.json`);
      assert.equal(traversal1.status, 404);
      const traversal2 = await fetch(`${baseUrl}/%2e%2e/package.json`);
      assert.equal(traversal2.status, 404);
      const dotfile = await fetch(`${baseUrl}/.env`);
      assert.equal(dotfile.status, 404);
      const dbReq = await fetch(`${baseUrl}/control-plane-tasks.db`);
      assert.equal(dbReq.status, 404);

      // /v1/unknown-endpoint stays API JSON 404, not HTML
      const api404 = await fetch(`${baseUrl}/v1/unknown-endpoint`);
      assert.equal(api404.status, 404);
      assert.match(api404.headers.get('content-type') ?? '', /application\/json/);
      const api404Json = (await api404.json()) as { error: { code: string } };
      assert.equal(api404Json.error.code, 'NOT_FOUND');

      // Closing task repository causes /health/readiness to return 503 UNREADY
      runtime.taskRepository.close();
      const unreadyRes = await fetch(`${baseUrl}/health/readiness`);
      assert.equal(unreadyRes.status, 503);
      const unreadyJson = (await unreadyRes.json()) as { status: string };
      assert.equal(unreadyJson.status, 'UNREADY');
    });
  });

  // ------------------------------------------------------------
  // 4. Lifecycle: Ephemeral Port, Startup Failure Cleanup, Idempotent Stop
  // ------------------------------------------------------------
  describe('Lifecycle', () => {
    it('starts on ephemeral port, cleans up resources on startup failure, and supports idempotent stop', async () => {
      const config1 = loadControlPlaneConfig(createTestEnv(dbPath));
      const runtime1 = createControlPlaneRuntime(config1);
      runtimesToCleanup.push(runtime1);

      const boundPort = await runtime1.start();
      assert.ok(boundPort > 0, 'Ephemeral port must be > 0');

      // Second runtime attempting to bind the same port must fail and clean up its repository
      const dbPath2 = path.join(tempDir, 'second.db');
      const config2 = loadControlPlaneConfig(createTestEnv(dbPath2, { PORT: String(boundPort) }));
      const runtime2 = createControlPlaneRuntime(config2);
      await assert.rejects(async () => runtime2.start());
      assert.equal(runtime2.taskRepository.isOpen(), false);

      // Repeated stop() calls are safe and idempotent
      await runtime1.stop();
      await runtime1.stop();
      assert.equal(runtime1.taskRepository.isOpen(), false);
    });
  });

  // ------------------------------------------------------------
  // 5. Policy & Authentication Enforcement
  // ------------------------------------------------------------
  describe('Policy & Authentication', () => {
    it('rejects missing/invalid/expired JWTs and enforces fail-closed policy when no rule matches', async () => {
      const config = loadControlPlaneConfig(
        createTestEnv(dbPath, {
          POLICY_RULES_JSON: '[]', // Fail-closed: no rules
        }),
      );
      const runtime = createControlPlaneRuntime(config);
      runtimesToCleanup.push(runtime);
      const port = await runtime.start();
      const baseUrl = `http://127.0.0.1:${port}`;

      // Missing bearer credentials -> 401
      const noAuthRes = await fetch(`${baseUrl}/v1/tasks`);
      assert.equal(noAuthRes.status, 401);

      // Invalid JWT signature -> 401
      const badJwt = signTestJwt({}, 'wrong-secret-key-at-least-32-chars!!');
      const badJwtRes = await fetch(`${baseUrl}/v1/tasks`, {
        headers: { Authorization: `Bearer ${badJwt}` },
      });
      assert.equal(badJwtRes.status, 401);

      // Expired JWT -> 401
      const expiredJwt = signTestJwt({
        exp: Math.floor(Date.now() / 1000) - 600,
        iat: Math.floor(Date.now() / 1000) - 1200,
      });
      const expiredRes = await fetch(`${baseUrl}/v1/tasks`, {
        headers: { Authorization: `Bearer ${expiredJwt}` },
      });
      assert.equal(expiredRes.status, 401);

      // Valid JWT with empty policy rules -> task creation fails closed (POLICY_DENIED)
      const validJwt = signTestJwt({});
      const deniedRes = await fetch(`${baseUrl}/v1/tasks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${validJwt}`,
        },
        body: JSON.stringify({
          title: 'Fail-closed task',
          targetAgentId: AGENT_A,
          capabilityId: 'device.queryInfo',
          runtimeCategory: 'DEVICE',
          parameters: {},
          requestedScope: 'device:read',
        }),
      });
      assert.equal(deniedRes.status, 201);
      const deniedBody = (await deniedRes.json()) as {
        policyAllowed: boolean;
        task: { state: string; error?: { code: string } };
      };
      assert.equal(deniedBody.policyAllowed, false);
      assert.equal(deniedBody.task.state, TaskLifecycleState.FAILED);
      assert.equal(deniedBody.task.error?.code, 'POLICY_DENIED');
    });
  });
});
