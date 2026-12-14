import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium, type BrowserContext, type Page, type Route } from 'playwright';
import { type BrowserSession } from './types.js';
import { DomainSecurityService } from './domain-security.js';
import { AgentLogger } from '../../observability/agent-logger.js';

export interface BrowserEngineNavigateResult {
  finalUrl: string;
  title?: string;
}

export interface BrowserEngineExtractResult {
  content: string;
  bytesProcessed: number;
  truncated: boolean;
}

export interface BrowserEngineElementInspection {
  found: boolean;
  tagName?: string;
  inputType?: string;
  name?: string;
  id?: string;
  ariaLabel?: string;
  placeholder?: string;
  textContent?: string;
  hasForm?: boolean;
  isSubmitControl?: boolean;
  formAction?: string;
  formMethod?: string;
  effectiveFormAction?: string;
  effectiveFormMethod?: string;
}

export interface BrowserEngineInteractResult {
  performed: boolean;
  currentUrl?: string;
}

export interface BrowserEngineScreenshotResult {
  bytesWritten: number;
}

export interface BrowserEngineDownloadResult {
  finalUrl: string;
  bytesWritten: number;
}

export interface BrowserEngineUploadResult {
  bytesUploaded: number;
}

export interface BrowserEngine {
  navigate(
    session: BrowserSession,
    url: string,
    allowedDomains: string[] | undefined,
    timeoutMs: number,
  ): Promise<BrowserEngineNavigateResult>;

  extractContent(
    session: BrowserSession,
    selector: string | undefined,
    maxBytes: number,
  ): Promise<BrowserEngineExtractResult>;

  inspectElement(
    session: BrowserSession,
    selector: string,
  ): Promise<BrowserEngineElementInspection>;

  interactForm(
    session: BrowserSession,
    selector: string,
    actionType: 'click' | 'fill',
    value?: string,
  ): Promise<BrowserEngineInteractResult>;

  captureScreenshot(
    session: BrowserSession,
    destinationPath: string,
    format: 'png' | 'jpeg',
    fullPage: boolean,
    maxBytes: number,
  ): Promise<BrowserEngineScreenshotResult>;

  downloadFile(
    session: BrowserSession,
    downloadUrl: string,
    destinationPath: string,
    allowedDomains: string[] | undefined,
    maxBytes: number,
    timeoutMs: number,
  ): Promise<BrowserEngineDownloadResult>;

  uploadFile(
    session: BrowserSession,
    selector: string,
    sourceFilePath: string,
  ): Promise<BrowserEngineUploadResult>;

  closeSession(sessionId: string): Promise<void>;

  shutdown(): Promise<void>;
}

export class BrowserEngineSecurityError extends Error {
  constructor(
    public readonly errorCode: 'UNAUTHORIZED_DOMAIN' | 'UNAUTHORIZED_REDIRECT' | 'SSRF_BLOCKED',
    message: string,
  ) {
    super(message);
    this.name = 'BrowserEngineSecurityError';
  }
}

interface PlaywrightSessionHandle {
  context: BrowserContext;
  page: Page;
  allowedDomains?: string[];
  lastBlockedNetworkError?: BrowserEngineSecurityError;
}

/**
 * Real headless Chromium browser engine backed by Playwright persistent contexts.
 *
 * Security invariants:
 * - Launches Chromium lazily per session with its own isolated persistent context.
 * - Headless by default; never disables Chromium sandbox globally, never exposes
 *   remote debugging ports, never loads extensions, and never reuses user profiles.
 * - Disables service workers (`serviceWorkers: 'block'`).
 * - Intercepts all context requests (documents, frames, subresources, popups,
 *   WebSockets, and 3xx redirects) via `context.route` and validates destinations
 *   with `DomainSecurityService.validateUrlWithDns`.
 */
export class PlaywrightBrowserEngine implements BrowserEngine {
  private readonly handles = new Map<string, PlaywrightSessionHandle>();
  private readonly pendingLaunches = new Map<string, Promise<PlaywrightSessionHandle>>();

  constructor(
    private readonly domainSecurity: DomainSecurityService,
    private readonly logger?: AgentLogger,
  ) {}

  private async ensureHandle(
    session: BrowserSession,
    allowedDomains?: string[],
  ): Promise<PlaywrightSessionHandle> {
    const existing = this.handles.get(session.sessionId);
    if (existing) {
      if (allowedDomains !== undefined) {
        existing.allowedDomains = [...allowedDomains];
      }
      return existing;
    }

    const pending = this.pendingLaunches.get(session.sessionId);
    if (pending) {
      const handle = await pending;
      if (allowedDomains !== undefined) {
        handle.allowedDomains = [...allowedDomains];
      }
      return handle;
    }

    const launchPromise = this.launchSessionHandle(session, allowedDomains);
    this.pendingLaunches.set(session.sessionId, launchPromise);
    try {
      const handle = await launchPromise;
      this.handles.set(session.sessionId, handle);
      return handle;
    } finally {
      this.pendingLaunches.delete(session.sessionId);
    }
  }

  private async launchSessionHandle(
    session: BrowserSession,
    allowedDomains?: string[],
  ): Promise<PlaywrightSessionHandle> {
    if (!fs.existsSync(session.profilePath)) {
      fs.mkdirSync(session.profilePath, { recursive: true });
    }

    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(session.profilePath, {
        headless: true,
        acceptDownloads: true,
        serviceWorkers: 'block',
        args: ['--disable-dev-shm-usage', '--disable-background-networking'],
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to launch headless Chromium for session '${session.sessionId}': ${msg}`,
      );
    }

    const existingPages = context.pages();
    const page = existingPages.length > 0 ? existingPages[0] : await context.newPage();

    const handle: PlaywrightSessionHandle = {
      context,
      page,
      allowedDomains: allowedDomains ? [...allowedDomains] : undefined,
    };

    // Enforce request-level network & redirect security across all frames and popups.
    await context.route('**/*', async (route: Route) => {
      await this.handleRoute(handle, route);
    });

    context.on('page', (popup: Page) => {
      void this.guardPopupPage(handle, popup);
    });

    this.logger?.info('Launched isolated Playwright Chromium context', {
      sessionId: session.sessionId,
      taskId: session.taskId,
    });

    return handle;
  }

  private async guardPopupPage(handle: PlaywrightSessionHandle, popup: Page): Promise<void> {
    if (popup === handle.page) {
      return;
    }
    try {
      const popupUrl = popup.url();
      if (popupUrl && popupUrl !== 'about:blank') {
        const validation = await this.domainSecurity.validateUrlWithDns(
          popupUrl,
          handle.allowedDomains,
        );
        if (!validation.valid) {
          handle.lastBlockedNetworkError = new BrowserEngineSecurityError(
            validation.error?.code === 'SSRF_BLOCKED' ? 'SSRF_BLOCKED' : 'UNAUTHORIZED_DOMAIN',
            validation.error?.message ?? 'Popup navigation blocked by domain policy',
          );
          await popup.close();
          return;
        }
      }
    } catch {
      try {
        await popup.close();
      } catch {
        // Ignore close error
      }
    }
  }

  private async handleRoute(handle: PlaywrightSessionHandle, route: Route): Promise<void> {
    const request = route.request();
    const url = request.url();
    const resourceType = request.resourceType();

    // Block WebSockets by default.
    if (resourceType === 'websocket' || url.startsWith('ws://') || url.startsWith('wss://')) {
      handle.lastBlockedNetworkError = new BrowserEngineSecurityError(
        'UNAUTHORIZED_DOMAIN',
        `WebSocket connections are blocked by browser network policy: '${url}'.`,
      );
      await route.abort('blockedbyclient');
      return;
    }

    if (url === 'about:blank') {
      await route.continue();
      return;
    }

    if (url.startsWith('data:') || url.startsWith('blob:')) {
      // Allow inline data/blob subresources only if they are not top-level navigations.
      if (request.isNavigationRequest()) {
        handle.lastBlockedNetworkError = new BrowserEngineSecurityError(
          'UNAUTHORIZED_DOMAIN',
          `Navigation to '${url.split(':')[0]}:' URL is prohibited.`,
        );
        await route.abort('blockedbyclient');
        return;
      }
      await route.continue();
      return;
    }

    const validation = await this.domainSecurity.validateUrlWithDns(
      url,
      handle.allowedDomains ?? [],
    );
    if (!validation.valid) {
      const code =
        validation.error?.code === 'SSRF_BLOCKED'
          ? 'SSRF_BLOCKED'
          : request.redirectedFrom()
            ? 'UNAUTHORIZED_REDIRECT'
            : 'UNAUTHORIZED_DOMAIN';
      handle.lastBlockedNetworkError = new BrowserEngineSecurityError(
        code,
        validation.error?.message ?? `Blocked request to '${url}'.`,
      );
      await route.abort('blockedbyclient');
      return;
    }

    // For HTTP(S) requests, fetch without auto-following redirects so we can
    // inspect and validate every redirect Location before Chromium connects.
    if (url.startsWith('http://') || url.startsWith('https://')) {
      try {
        const response = await route.fetch({ maxRedirects: 0 });
        const status = response.status();
        if (status >= 300 && status < 400) {
          const location = response.headers()['location'];
          if (location) {
            let resolvedLocation: string;
            try {
              resolvedLocation = new URL(location, url).toString();
            } catch {
              handle.lastBlockedNetworkError = new BrowserEngineSecurityError(
                'UNAUTHORIZED_REDIRECT',
                `Invalid redirect location '${location}'.`,
              );
              await route.abort('blockedbyclient');
              return;
            }

            const redirectValidation = await this.domainSecurity.validateUrlWithDns(
              resolvedLocation,
              handle.allowedDomains ?? [],
            );
            if (!redirectValidation.valid) {
              const code =
                redirectValidation.error?.code === 'SSRF_BLOCKED'
                  ? 'SSRF_BLOCKED'
                  : 'UNAUTHORIZED_REDIRECT';
              handle.lastBlockedNetworkError = new BrowserEngineSecurityError(
                code,
                redirectValidation.error?.message ??
                  `Blocked redirect to '${resolvedLocation}' by domain security policy.`,
              );
              await route.abort('blockedbyclient');
              return;
            }
          }
        }
        await route.fulfill({ response });
      } catch (err: unknown) {
        // Fallback abort if fetch failed or route already handled
        try {
          await route.abort('failed');
        } catch {
          // Ignore if already settled
        }
        this.logger?.warn('Route fetch failed', {
          url,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    await route.abort('blockedbyclient');
  }

  public async navigate(
    session: BrowserSession,
    url: string,
    allowedDomains: string[] | undefined,
    timeoutMs: number,
  ): Promise<BrowserEngineNavigateResult> {
    const initialValidation = await this.domainSecurity.validateUrlWithDns(
      url,
      allowedDomains ?? [],
    );
    if (!initialValidation.valid) {
      throw new BrowserEngineSecurityError(
        initialValidation.error?.code === 'SSRF_BLOCKED' ? 'SSRF_BLOCKED' : 'UNAUTHORIZED_DOMAIN',
        initialValidation.error?.message ?? `Navigation to '${url}' blocked.`,
      );
    }

    const handle = await this.ensureHandle(session, allowedDomains);
    handle.lastBlockedNetworkError = undefined;

    try {
      await handle.page.goto(initialValidation.normalizedUrl ?? url, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
      });
    } catch (err: unknown) {
      if (handle.lastBlockedNetworkError) {
        throw handle.lastBlockedNetworkError;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Navigation failed: ${msg}`);
    }

    if (handle.lastBlockedNetworkError) {
      throw handle.lastBlockedNetworkError;
    }

    const finalUrl = handle.page.url();
    const finalValidation = await this.domainSecurity.validateUrlWithDns(
      finalUrl,
      allowedDomains ?? [],
    );
    if (!finalValidation.valid) {
      throw new BrowserEngineSecurityError(
        finalValidation.error?.code === 'SSRF_BLOCKED' ? 'SSRF_BLOCKED' : 'UNAUTHORIZED_REDIRECT',
        finalValidation.error?.message ?? `Final URL '${finalUrl}' violated domain policy.`,
      );
    }

    let title: string | undefined;
    try {
      title = await handle.page.title();
    } catch {
      title = undefined;
    }

    return { finalUrl, title };
  }

  public async extractContent(
    session: BrowserSession,
    selector: string | undefined,
    maxBytes: number,
  ): Promise<BrowserEngineExtractResult> {
    const handle = await this.ensureHandle(session);
    const currentUrl = handle.page.url();
    if (!currentUrl || currentUrl === 'about:blank') {
      throw new Error('No page is currently loaded in this browser session.');
    }

    let rawText: string;
    if (selector) {
      const locator = handle.page.locator(selector).first();
      const count = await locator.count();
      if (count === 0) {
        throw new Error(`Selector '${selector}' matched no elements on the page.`);
      }
      rawText = (await locator.innerText()) ?? '';
    } else {
      const bodyLocator = handle.page.locator('body').first();
      rawText = (await bodyLocator.count()) > 0 ? ((await bodyLocator.innerText()) ?? '') : '';
    }

    const buf = Buffer.from(rawText, 'utf8');
    if (buf.length > maxBytes) {
      const sliced = buf.subarray(0, maxBytes).toString('utf8');
      return {
        content: sliced,
        bytesProcessed: maxBytes,
        truncated: true,
      };
    }

    return {
      content: rawText,
      bytesProcessed: buf.length,
      truncated: false,
    };
  }

  public async inspectElement(
    session: BrowserSession,
    selector: string,
  ): Promise<BrowserEngineElementInspection> {
    const handle = await this.ensureHandle(session);
    const locator = handle.page.locator(selector).first();
    const count = await locator.count();
    if (count === 0) {
      return { found: false };
    }

    return locator.evaluate((el) => {
      interface DomElementLike {
        tagName: string;
        id?: string;
        type?: string;
        name?: string;
        placeholder?: string;
        textContent?: string | null;
        form?: DomElementLike | null;
        getAttribute(name: string): string | null;
        closest(selector: string): DomElementLike | null;
      }
      interface DomDocumentLike {
        getElementById(id: string): DomElementLike | null;
        querySelector(selector: string): DomElementLike | null;
      }
      const domEl = el as unknown as DomElementLike;
      const g = globalThis as unknown as {
        document?: DomDocumentLike;
        CSS?: { escape(ident: string): string };
      };
      const form = domEl.form ?? domEl.closest('form');
      const ariaLabelledBy = domEl.getAttribute('aria-labelledby');
      let labelText = domEl.getAttribute('aria-label') ?? '';
      if (!labelText && ariaLabelledBy && g.document) {
        const labelEl = g.document.getElementById(ariaLabelledBy);
        if (labelEl) labelText = labelEl.textContent ?? '';
      }
      if (!labelText && domEl.id && g.document) {
        const escapedId = g.CSS ? g.CSS.escape(domEl.id) : domEl.id.replace(/"/g, '\\"');
        const forLabel = g.document.querySelector(`label[for="${escapedId}"]`);
        if (forLabel) labelText = forLabel.textContent ?? '';
      }

      const tagName = domEl.tagName.toLowerCase();
      const rawTypeAttr = domEl.getAttribute('type')?.trim().toLowerCase();
      const inputType = domEl.type ? String(domEl.type).toLowerCase() : rawTypeAttr;
      const hasForm = Boolean(form || domEl.getAttribute('form'));
      const isSubmitControl =
        (tagName === 'input' && (inputType === 'submit' || inputType === 'image')) ||
        (tagName === 'button' &&
          (inputType === 'submit' || (hasForm && (!rawTypeAttr || rawTypeAttr === 'submit'))));
      const effectiveFormAction =
        domEl.getAttribute('formaction') ?? form?.getAttribute('action') ?? undefined;
      const effectiveFormMethod = (
        domEl.getAttribute('formmethod') ??
        form?.getAttribute('method') ??
        undefined
      )?.toLowerCase();

      return {
        found: true,
        tagName,
        inputType,
        name: domEl.name || domEl.getAttribute('name') || undefined,
        id: domEl.id || undefined,
        ariaLabel: labelText.trim() || undefined,
        placeholder: domEl.placeholder || domEl.getAttribute('placeholder') || undefined,
        textContent: (domEl.textContent ?? '').trim().slice(0, 200) || undefined,
        hasForm,
        isSubmitControl,
        formAction: form?.getAttribute('action') ?? undefined,
        formMethod: form?.getAttribute('method')?.toLowerCase() ?? undefined,
        effectiveFormAction,
        effectiveFormMethod,
      };
    });
  }

  public async interactForm(
    session: BrowserSession,
    selector: string,
    actionType: 'click' | 'fill',
    value?: string,
  ): Promise<BrowserEngineInteractResult> {
    const handle = await this.ensureHandle(session);
    const locator = handle.page.locator(selector).first();
    const count = await locator.count();
    if (count === 0) {
      throw new Error(`Selector '${selector}' matched no elements on the page.`);
    }

    if (actionType === 'click') {
      await locator.click();
    } else {
      await locator.fill(value ?? '');
    }

    return {
      performed: true,
      currentUrl: handle.page.url(),
    };
  }

  public async captureScreenshot(
    session: BrowserSession,
    destinationPath: string,
    format: 'png' | 'jpeg',
    fullPage: boolean,
    maxBytes: number,
  ): Promise<BrowserEngineScreenshotResult> {
    const handle = await this.ensureHandle(session);
    const buffer = await handle.page.screenshot({
      type: format,
      fullPage,
    });

    if (buffer.length > maxBytes) {
      throw new Error(
        `Screenshot size (${buffer.length} bytes) exceeds maxScreenshotSizeBytes (${maxBytes} bytes).`,
      );
    }

    const parentDir = path.dirname(destinationPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    fs.writeFileSync(destinationPath, buffer);
    return { bytesWritten: buffer.length };
  }

  public async downloadFile(
    session: BrowserSession,
    downloadUrl: string,
    destinationPath: string,
    allowedDomains: string[] | undefined,
    maxBytes: number,
    timeoutMs: number,
  ): Promise<BrowserEngineDownloadResult> {
    const initialValidation = await this.domainSecurity.validateUrlWithDns(
      downloadUrl,
      allowedDomains ?? [],
    );
    if (!initialValidation.valid) {
      throw new BrowserEngineSecurityError(
        initialValidation.error?.code === 'SSRF_BLOCKED' ? 'SSRF_BLOCKED' : 'UNAUTHORIZED_DOMAIN',
        initialValidation.error?.message ?? `Download URL '${downloadUrl}' blocked.`,
      );
    }

    const handle = await this.ensureHandle(session, allowedDomains);
    handle.lastBlockedNetworkError = undefined;

    const parentDir = path.dirname(destinationPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    const tmpPath = path.join(parentDir, `.nexus-download-${crypto.randomUUID()}.tmp`);

    try {
      const downloadPromise = handle.page.waitForEvent('download', { timeout: timeoutMs });
      // Trigger download from the isolated page so context.route enforces all redirects & headers.
      const triggerPromise = handle.page
        .evaluate((targetUrl) => {
          interface DomAnchorLike {
            href: string;
            download: string;
            click(): void;
            remove(): void;
          }
          const g = globalThis as unknown as {
            document?: {
              createElement(tag: string): DomAnchorLike;
              body?: { appendChild(node: DomAnchorLike): void };
            };
          };
          const doc = g.document;
          if (!doc || !doc.body) return;
          const a = doc.createElement('a');
          a.href = targetUrl;
          a.download = '';
          doc.body.appendChild(a);
          a.click();
          a.remove();
        }, initialValidation.normalizedUrl ?? downloadUrl)
        .catch(() => {
          // Navigation-induced download may interrupt evaluate; downloadPromise captures the result.
        });

      const [download] = await Promise.all([downloadPromise, triggerPromise]);

      if (handle.lastBlockedNetworkError) {
        await download.cancel().catch(() => {});
        throw handle.lastBlockedNetworkError;
      }

      const observedFinalUrl = download.url();
      const finalValidation = await this.domainSecurity.validateUrlWithDns(
        observedFinalUrl,
        allowedDomains ?? [],
      );
      if (!finalValidation.valid) {
        await download.cancel().catch(() => {});
        throw new BrowserEngineSecurityError(
          finalValidation.error?.code === 'SSRF_BLOCKED' ? 'SSRF_BLOCKED' : 'UNAUTHORIZED_REDIRECT',
          finalValidation.error?.message ??
            `Download final URL '${observedFinalUrl}' violated policy.`,
        );
      }

      const stream = await download.createReadStream();
      if (!stream) {
        const failure = await download.failure();
        throw new Error(`Download failed: ${failure ?? 'unable to open download stream'}`);
      }

      let bytesWritten = 0;
      const writeStream = fs.createWriteStream(tmpPath);

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          stream.destroy();
          writeStream.destroy();
          reject(err);
        };

        stream.on('data', (chunk: Buffer) => {
          bytesWritten += chunk.length;
          if (bytesWritten > maxBytes) {
            fail(new Error(`Download exceeded maxDownloadSizeBytes limit (${maxBytes} bytes).`));
            return;
          }
          writeStream.write(chunk);
        });

        stream.on('end', () => {
          writeStream.end(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          });
        });

        stream.on('error', (err: Error) => fail(err));
        writeStream.on('error', (err: Error) => fail(err));
      });

      fs.renameSync(tmpPath, destinationPath);
      return {
        finalUrl: observedFinalUrl,
        bytesWritten,
      };
    } catch (err: unknown) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup error
        }
      }
      if (handle.lastBlockedNetworkError) {
        throw handle.lastBlockedNetworkError;
      }
      throw err;
    }
  }

  public async uploadFile(
    session: BrowserSession,
    selector: string,
    sourceFilePath: string,
  ): Promise<BrowserEngineUploadResult> {
    const handle = await this.ensureHandle(session);
    const locator = handle.page.locator(selector).first();
    const count = await locator.count();
    if (count === 0) {
      throw new Error(`File input selector '${selector}' matched no elements on the page.`);
    }

    const stat = fs.statSync(sourceFilePath);
    await locator.setInputFiles(sourceFilePath);

    return {
      bytesUploaded: stat.size,
    };
  }

  public async closeSession(sessionId: string): Promise<void> {
    const pending = this.pendingLaunches.get(sessionId);
    if (pending) {
      try {
        await pending;
      } catch {
        // Ignore launch failure during close
      }
    }

    const handle = this.handles.get(sessionId);
    if (!handle) {
      return;
    }
    this.handles.delete(sessionId);
    try {
      await handle.context.close();
    } catch {
      // Ignore context close error so cleanup can proceed
    }
  }

  public async shutdown(): Promise<void> {
    const sessionIds = new Set<string>([...this.handles.keys(), ...this.pendingLaunches.keys()]);
    await Promise.all([...sessionIds].map((id) => this.closeSession(id)));
  }
}

/**
 * Deterministic in-memory mock browser engine for isolated unit tests that
 * verify lease/scope/path/receipt/IPC invariants without launching Chromium.
 */
export class MockBrowserEngine implements BrowserEngine {
  private readonly pages = new Map<string, { url: string; content: string }>();

  constructor(
    private readonly domainSecurity: DomainSecurityService = new DomainSecurityService(),
  ) {}

  public async navigate(
    session: BrowserSession,
    url: string,
    allowedDomains: string[] | undefined,
    _timeoutMs: number,
  ): Promise<BrowserEngineNavigateResult> {
    const validation = this.domainSecurity.validateUrl(url, allowedDomains ?? []);
    if (!validation.valid) {
      throw new BrowserEngineSecurityError(
        validation.error?.code === 'SSRF_BLOCKED' ? 'SSRF_BLOCKED' : 'UNAUTHORIZED_DOMAIN',
        validation.error?.message ?? `Blocked navigation to '${url}'.`,
      );
    }
    const finalUrl = validation.normalizedUrl ?? url;
    this.pages.set(session.sessionId, {
      url: finalUrl,
      content: `Structured Content for session ${session.sessionId} at ${finalUrl}`,
    });
    return { finalUrl, title: 'Mock Page' };
  }

  public async extractContent(
    session: BrowserSession,
    selector: string | undefined,
    maxBytes: number,
  ): Promise<BrowserEngineExtractResult> {
    const state = this.pages.get(session.sessionId);
    const text = state?.content ?? `Mock extracted content${selector ? ` (${selector})` : ''}`;
    const buf = Buffer.from(text, 'utf8');
    if (buf.length > maxBytes) {
      return {
        content: buf.subarray(0, maxBytes).toString('utf8'),
        bytesProcessed: maxBytes,
        truncated: true,
      };
    }
    return {
      content: text,
      bytesProcessed: buf.length,
      truncated: false,
    };
  }

  public async inspectElement(
    _session: BrowserSession,
    _selector: string,
  ): Promise<BrowserEngineElementInspection> {
    return { found: true, tagName: 'input' };
  }

  public async interactForm(
    session: BrowserSession,
    _selector: string,
    _actionType: 'click' | 'fill',
    _value?: string,
  ): Promise<BrowserEngineInteractResult> {
    return {
      performed: true,
      currentUrl: this.pages.get(session.sessionId)?.url ?? session.activeUrl,
    };
  }

  public async captureScreenshot(
    _session: BrowserSession,
    destinationPath: string,
    _format: 'png' | 'jpeg',
    _fullPage: boolean,
    maxBytes: number,
  ): Promise<BrowserEngineScreenshotResult> {
    // Minimal valid 1x1 PNG header bytes for unit test file assertions.
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    if (pngBytes.length > maxBytes) {
      throw new Error('Screenshot exceeds maxBytes');
    }
    const parentDir = path.dirname(destinationPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    fs.writeFileSync(destinationPath, pngBytes);
    return { bytesWritten: pngBytes.length };
  }

  public async downloadFile(
    _session: BrowserSession,
    downloadUrl: string,
    destinationPath: string,
    allowedDomains: string[] | undefined,
    maxBytes: number,
    _timeoutMs: number,
  ): Promise<BrowserEngineDownloadResult> {
    const validation = this.domainSecurity.validateUrl(downloadUrl, allowedDomains ?? []);
    if (!validation.valid) {
      throw new BrowserEngineSecurityError(
        validation.error?.code === 'SSRF_BLOCKED' ? 'SSRF_BLOCKED' : 'UNAUTHORIZED_DOMAIN',
        validation.error?.message ?? `Download URL '${downloadUrl}' blocked.`,
      );
    }
    const data = Buffer.from(`Mock downloaded content from ${downloadUrl}`, 'utf8');
    if (data.length > maxBytes) {
      throw new Error('Download exceeds maxBytes');
    }
    const parentDir = path.dirname(destinationPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    fs.writeFileSync(destinationPath, data);
    return { finalUrl: downloadUrl, bytesWritten: data.length };
  }

  public async uploadFile(
    _session: BrowserSession,
    _selector: string,
    sourceFilePath: string,
  ): Promise<BrowserEngineUploadResult> {
    const stat = fs.statSync(sourceFilePath);
    return { bytesUploaded: stat.size };
  }

  public async closeSession(sessionId: string): Promise<void> {
    this.pages.delete(sessionId);
  }

  public async shutdown(): Promise<void> {
    this.pages.clear();
  }
}
