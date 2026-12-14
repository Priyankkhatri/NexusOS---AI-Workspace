import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  createEventEnvelope,
  EventEnvelope,
  createNexusOSError,
  ErrorCategory,
  BrowserOperationName,
  BrowserOperationRequestContext,
  BrowserOperationResult,
  BrowserActionReceipt,
  computeBrowserEvidenceChecksum,
  DEFAULT_BROWSER_RESOURCE_LIMITS,
  NavigateRequest,
  ExtractRequest,
  InteractRequest,
  ScreenshotRequest,
  DownloadRequest,
  UploadRequest,
  ClearSessionRequest,
} from '@nexusos/contracts';
import { ExecutionLeaseBoundary } from '../../permissions/lease-boundary.js';
import { RuntimeCategory, ToolRuntimeDescriptor } from '../../registry/runtime-registry.js';
import { AgentLogger } from '../../observability/agent-logger.js';
import { PathSecurityService } from '../filesystem/path-security.js';
import { DomainSecurityService } from './domain-security.js';
import { BrowserSessionManager } from './session-manager.js';
import { BrowserEngine, BrowserEngineSecurityError, PlaywrightBrowserEngine } from './engine.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function ensureUuid(val?: string): string {
  if (val && UUID_REGEX.test(val)) return val;
  return crypto.randomUUID();
}

export class BrowserRuntime {
  public static readonly RUNTIME_ID = 'rt:browser-v1';

  constructor(
    private readonly leaseBoundary: ExecutionLeaseBoundary,
    private readonly domainSecurity: DomainSecurityService = new DomainSecurityService(),
    public readonly sessionManager: BrowserSessionManager = new BrowserSessionManager(),
    private readonly pathSecurity: PathSecurityService = new PathSecurityService(),
    private readonly logger?: AgentLogger,
    private readonly engine: BrowserEngine = new PlaywrightBrowserEngine(domainSecurity, logger),
  ) {}

  public getDescriptor(): ToolRuntimeDescriptor {
    return Object.freeze({
      runtimeId: BrowserRuntime.RUNTIME_ID,
      category: RuntimeCategory.BROWSER,
      version: '0.1.0-sprint0',
      isExecutable: true,
      supportedActions: [
        BrowserOperationName.NAVIGATE,
        BrowserOperationName.EXTRACT,
        BrowserOperationName.INTERACT,
        BrowserOperationName.SCREENSHOT,
        BrowserOperationName.DOWNLOAD,
        BrowserOperationName.UPLOAD,
        BrowserOperationName.CLEAR_SESSION,
      ],
    });
  }

  /**
   * Navigates to a target URL within policy domain allowlists and SSRF boundaries.
   */
  public async navigate(
    request: NavigateRequest,
    context: BrowserOperationRequestContext,
  ): Promise<{ result: BrowserOperationResult<string>; event: EventEnvelope }> {
    const sec = this.domainSecurity.validateUrl(request.url, request.allowedDomains);
    if (!sec.valid) {
      return this.buildDeniedResult(
        BrowserOperationName.NAVIGATE,
        request.sessionId,
        context,
        sec.error?.code || 'UNAUTHORIZED_DOMAIN',
        sec.error?.message || 'Domain security check failed',
      );
    }

    return this.executeProtectedOperation(
      BrowserOperationName.NAVIGATE,
      request.sessionId,
      context,
      async (session) => {
        const limits = { ...DEFAULT_BROWSER_RESOURCE_LIMITS, ...context.limits };
        const allowedDomains =
          request.allowedDomains ?? this.sessionManager.getSessionAllowedDomains(session.sessionId);

        let navResult;
        try {
          navResult = await this.engine.navigate(
            session,
            sec.normalizedUrl,
            allowedDomains,
            limits.navigationTimeoutMs,
          );
        } catch (err: unknown) {
          if (err instanceof BrowserEngineSecurityError) {
            throw createNexusOSError(err.errorCode, ErrorCategory.AUTHORIZATION, err.message);
          }
          throw createNexusOSError(
            'NAVIGATION_FAILED',
            ErrorCategory.SYSTEM,
            err instanceof Error ? err.message : String(err),
          );
        }

        this.sessionManager.setSessionAllowedDomains(session.sessionId, allowedDomains);
        this.sessionManager.updateSessionUrl(request.sessionId, navResult.finalUrl);

        return {
          activeUrl: navResult.finalUrl,
          data: navResult.finalUrl,
          meta: { domain: sec.domain, title: navResult.title },
        };
      },
      sec.normalizedUrl,
    );
  }

  /**
   * Extracts structured page content bounded by size and resource limits.
   */
  public async extractContent(
    request: ExtractRequest,
    context: BrowserOperationRequestContext,
  ): Promise<{ result: BrowserOperationResult<string>; event: EventEnvelope }> {
    return this.executeProtectedOperation(
      BrowserOperationName.EXTRACT,
      request.sessionId,
      context,
      async (session) => {
        const limits = { ...DEFAULT_BROWSER_RESOURCE_LIMITS, ...context.limits };
        const maxBytes = request.maxSizeBytes ?? limits.maxExtractionSizeBytes;

        const extracted = await this.engine.extractContent(session, request.selector, maxBytes);

        return {
          activeUrl: session.activeUrl,
          bytesProcessed: extracted.bytesProcessed,
          data: extracted.content,
          meta: { truncated: extracted.truncated },
        };
      },
    );
  }

  /**
   * Interacts with page elements (clicks/fills/submits), automatically pausing for sensitive forms/auth.
   */
  public async interactForm(
    request: InteractRequest,
    context: BrowserOperationRequestContext,
  ): Promise<{ result: BrowserOperationResult<boolean>; event: EventEnvelope }> {
    return this.executeProtectedOperation(
      BrowserOperationName.INTERACT,
      request.sessionId,
      context,
      async (session) => {
        const sensitiveRegex =
          /password|passwd|login|auth|mfa|totp|2fa|otp|captcha|paywall|credit[_-]?card|ssn|card|cvv|pin|checkout|pay|purchase|transfer|confirm|delete|account|security|submit|approve|withdraw/i;
        const lowerSelector = request.selector.toLowerCase();
        let isSensitive =
          request.isSensitiveForm ||
          request.actionType === 'submit' ||
          sensitiveRegex.test(lowerSelector);

        if (!isSensitive) {
          const inspected = await this.engine.inspectElement(session, request.selector);
          if (inspected.found) {
            const isNativeSubmitClick =
              request.actionType === 'click' &&
              (inspected.isSubmitControl === true ||
                (inspected.tagName === 'input' &&
                  (inspected.inputType === 'submit' || inspected.inputType === 'image')) ||
                (inspected.tagName === 'button' && inspected.inputType === 'submit'));

            const inspectedText = [
              inspected.inputType,
              inspected.name,
              inspected.id,
              inspected.ariaLabel,
              inspected.placeholder,
              inspected.textContent,
              inspected.effectiveFormAction ?? inspected.formAction,
              inspected.effectiveFormMethod ?? inspected.formMethod,
            ]
              .filter(Boolean)
              .join(' ');
            if (
              isNativeSubmitClick ||
              inspected.inputType === 'password' ||
              sensitiveRegex.test(inspectedText)
            ) {
              isSensitive = true;
            }
          }
        }

        if (isSensitive) {
          return {
            activeUrl: session.activeUrl,
            data: false,
            humanInterventionRequired: true,
            interventionReason: `Sensitive form interaction ('${request.selector}', action: '${request.actionType}') requires explicit user authorization per PRD BRW-002/BRW-004.`,
          };
        }

        const interactResult = await this.engine.interactForm(
          session,
          request.selector,
          request.actionType === 'click' ? 'click' : 'fill',
          request.value,
        );

        return {
          activeUrl: interactResult.currentUrl ?? session.activeUrl,
          data: interactResult.performed,
        };
      },
    );
  }

  /**
   * Captures page screenshot and writes to an authorized filesystem location.
   */
  public async captureScreenshot(
    request: ScreenshotRequest,
    context: BrowserOperationRequestContext,
  ): Promise<{ result: BrowserOperationResult<string>; event: EventEnvelope }> {
    return this.executeProtectedOperation(
      BrowserOperationName.SCREENSHOT,
      request.sessionId,
      context,
      async (session) => {
        // Validate destination path against allowedRoots using PathSecurityService
        const pathSec = this.pathSecurity.validatePath(
          request.destinationPath,
          context.allowedRoots,
        );
        if (!pathSec.valid) {
          throw createNexusOSError(
            pathSec.error?.code || 'PATH_OUTSIDE_SCOPE',
            ErrorCategory.AUTHORIZATION,
            `Screenshot destination path outside authorized scope: ${pathSec.error?.message}`,
          );
        }

        const limits = { ...DEFAULT_BROWSER_RESOURCE_LIMITS, ...context.limits };
        const format = request.format === 'jpeg' ? 'jpeg' : 'png';
        const fullPage = false;

        const shotResult = await this.engine.captureScreenshot(
          session,
          pathSec.canonicalPath,
          format,
          fullPage,
          limits.maxScreenshotSizeBytes,
        );

        return {
          activeUrl: session.activeUrl,
          bytesProcessed: shotResult.bytesWritten,
          data: pathSec.canonicalPath,
        };
      },
    );
  }

  /**
   * Downloads a file from an allowed domain and writes it to an authorized filesystem scope.
   */
  public async downloadFile(
    request: DownloadRequest,
    context: BrowserOperationRequestContext,
  ): Promise<{ result: BrowserOperationResult<string>; event: EventEnvelope }> {
    return this.executeProtectedOperation(
      BrowserOperationName.DOWNLOAD,
      request.sessionId,
      context,
      async (session) => {
        // 1. Validate download URL domain security
        const domainSec = this.domainSecurity.validateUrl(
          request.downloadUrl,
          request.allowedDomains,
        );
        if (!domainSec.valid) {
          throw createNexusOSError(
            domainSec.error?.code || 'UNAUTHORIZED_DOMAIN',
            ErrorCategory.AUTHORIZATION,
            domainSec.error?.message || 'Download URL domain security check failed',
          );
        }

        // 1b. Validate redirect destination if download URL redirects
        if (request.redirectUrl) {
          const redirectSec = this.domainSecurity.validateRedirect(
            request.downloadUrl,
            request.redirectUrl,
            request.allowedDomains,
          );
          if (!redirectSec.valid) {
            throw createNexusOSError(
              redirectSec.error?.code || 'UNAUTHORIZED_REDIRECT',
              ErrorCategory.AUTHORIZATION,
              redirectSec.error?.message || 'Download redirect security check failed',
            );
          }
        }

        // 2. Validate destination file path using PathSecurityService
        const pathSec = this.pathSecurity.validatePath(
          request.destinationPath,
          context.allowedRoots,
        );
        if (!pathSec.valid) {
          throw createNexusOSError(
            pathSec.error?.code || 'PATH_OUTSIDE_SCOPE',
            ErrorCategory.AUTHORIZATION,
            `Download destination path outside authorized scope: ${pathSec.error?.message}`,
          );
        }

        const limits = { ...DEFAULT_BROWSER_RESOURCE_LIMITS, ...context.limits };
        const allowedDomains =
          request.allowedDomains ?? this.sessionManager.getSessionAllowedDomains(session.sessionId);

        let downloadResult;
        try {
          downloadResult = await this.engine.downloadFile(
            session,
            domainSec.normalizedUrl,
            pathSec.canonicalPath,
            allowedDomains,
            limits.maxDownloadSizeBytes,
            limits.navigationTimeoutMs,
          );
        } catch (err: unknown) {
          if (err instanceof BrowserEngineSecurityError) {
            throw createNexusOSError(err.errorCode, ErrorCategory.AUTHORIZATION, err.message);
          }
          throw createNexusOSError(
            'DOWNLOAD_FAILED',
            ErrorCategory.SYSTEM,
            err instanceof Error ? err.message : String(err),
          );
        }

        return {
          activeUrl: downloadResult.finalUrl || session.activeUrl,
          bytesProcessed: downloadResult.bytesWritten,
          data: pathSec.canonicalPath,
        };
      },
      request.downloadUrl,
    );
  }

  /**
   * Uploads a file from an authorized filesystem scope.
   */
  public async uploadFile(
    request: UploadRequest,
    context: BrowserOperationRequestContext,
  ): Promise<{ result: BrowserOperationResult<boolean>; event: EventEnvelope }> {
    return this.executeProtectedOperation(
      BrowserOperationName.UPLOAD,
      request.sessionId,
      context,
      async (session) => {
        // Validate source file path using PathSecurityService
        const pathSec = this.pathSecurity.validatePath(
          request.sourceFilePath,
          context.allowedRoots,
        );
        if (!pathSec.valid) {
          throw createNexusOSError(
            pathSec.error?.code || 'PATH_OUTSIDE_SCOPE',
            ErrorCategory.AUTHORIZATION,
            `Upload source file path outside authorized scope: ${pathSec.error?.message}`,
          );
        }

        if (!fs.existsSync(pathSec.canonicalPath)) {
          throw createNexusOSError(
            'NOT_FOUND',
            ErrorCategory.NOT_FOUND,
            `Upload source file '${pathSec.canonicalPath}' does not exist.`,
          );
        }

        const stat = fs.statSync(pathSec.canonicalPath);
        if (!stat.isFile()) {
          throw createNexusOSError(
            'INVALID_UPLOAD_SOURCE',
            ErrorCategory.VALIDATION,
            `Upload source path '${pathSec.canonicalPath}' is not a regular file.`,
          );
        }

        const limits = { ...DEFAULT_BROWSER_RESOURCE_LIMITS, ...context.limits };
        if (stat.size > limits.maxDownloadSizeBytes) {
          throw createNexusOSError(
            'UPLOAD_TOO_LARGE',
            ErrorCategory.VALIDATION,
            `Upload file size (${stat.size} bytes) exceeds limit (${limits.maxDownloadSizeBytes} bytes).`,
          );
        }

        const uploadResult = await this.engine.uploadFile(
          session,
          request.selector,
          pathSec.canonicalPath,
        );

        return {
          activeUrl: session.activeUrl,
          bytesProcessed: uploadResult.bytesUploaded,
          data: true,
        };
      },
    );
  }

  /**
   * Shuts down the browser runtime by closing all active browser contexts
   * and cleaning up all active browser sessions and their profile directories.
   * Safe to call multiple times.
   */
  public async shutdown(): Promise<void> {
    try {
      await this.engine.shutdown();
    } catch {
      // Suppress engine shutdown errors to not block agent stop
    }
    try {
      this.sessionManager.cleanupAbandonedSessions(0);
    } catch {
      // Suppress cleanup errors during shutdown to not block agent stop
    }
    this.logger?.info('BrowserRuntime shutdown: all sessions cleared.', {});
  }

  /**
   * Clears browser session state, closes its context, and deletes its profile.
   */
  public async clearSession(
    request: ClearSessionRequest,
    context: BrowserOperationRequestContext,
  ): Promise<{ result: BrowserOperationResult<boolean>; event: EventEnvelope }> {
    return this.executeProtectedOperation(
      BrowserOperationName.CLEAR_SESSION,
      request.sessionId,
      context,
      async () => {
        await this.engine.closeSession(request.sessionId);
        const cleared = this.sessionManager.clearSession(request.sessionId);
        return {
          data: cleared,
        };
      },
    );
  }

  /**
   * Centralized protected operation boundary.
   */
  private async executeProtectedOperation<T>(
    operation: BrowserOperationName,
    sessionId: string,
    context: BrowserOperationRequestContext,
    action: (session: ReturnType<BrowserSessionManager['getSession']> & {}) => Promise<{
      activeUrl?: string;
      bytesProcessed?: number;
      data: T;
      humanInterventionRequired?: boolean;
      interventionReason?: string;
      meta?: Record<string, unknown>;
    }>,
    targetUrl?: string,
  ): Promise<{ result: BrowserOperationResult<T>; event: EventEnvelope }> {
    const evidenceId = crypto.randomUUID();
    const receiptId = crypto.randomUUID();

    // 1. Lease & Policy Evaluation
    const leaseResult = await this.leaseBoundary.validateLease(context.lease, context.subject);
    if (!leaseResult.valid || !leaseResult.lease) {
      return this.buildDeniedResult(
        operation,
        sessionId,
        context,
        'LEASE_OR_POLICY_INVALID',
        leaseResult.reason || 'Lease validation failed',
      );
    }

    // 2. Capability Scope Check
    if (!context.lease.scopes.includes(operation)) {
      return this.buildDeniedResult(
        operation,
        sessionId,
        context,
        'MISSING_CAPABILITY_SCOPE',
        `Lease does not grant capability '${operation}'.`,
      );
    }

    // 3. Validate Session Access & Isolation
    const accessCheck = this.sessionManager.validateSessionAccess(sessionId, {
      taskId: context.lease.task_id,
      tenantId: context.lease.tenant_id,
      workspaceId: context.workspaceId,
    });

    if (!accessCheck.valid) {
      return this.buildDeniedResult(
        operation,
        sessionId,
        context,
        accessCheck.errorCode || 'INVALID_SESSION',
        accessCheck.reason || `Browser session '${sessionId}' access denied.`,
      );
    }

    const session = accessCheck.session!;

    // 4. Action Execution
    try {
      const outcome = await action(session);

      const status = outcome.humanInterventionRequired ? 'INTERVENTION_REQUIRED' : 'SUCCESS';
      const effectiveUrl = outcome.activeUrl || targetUrl || session.activeUrl;
      const sha256EvidenceChecksum = computeBrowserEvidenceChecksum({
        taskId: context.lease.task_id,
        leaseId: context.lease.lease_id,
        operation,
        sessionId,
        targetUrl: effectiveUrl,
        bytesProcessed: outcome.bytesProcessed,
        status,
      });

      const receipt: BrowserActionReceipt = Object.freeze({
        receiptId,
        taskId: context.lease.task_id,
        workspaceId: context.workspaceId || session.workspaceId,
        tenantId: context.lease.tenant_id || session.tenantId || 'default-tenant',
        sessionId,
        operation,
        targetUrl: effectiveUrl,
        status,
        timestamp: new Date().toISOString(),
        correlationId: ensureUuid(context.lease.nonce || context.lease.task_id),
        leaseId: context.lease.lease_id,
        evidenceId,
        sha256EvidenceChecksum,
        bytesProcessed: outcome.bytesProcessed,
        humanInterventionRequired: outcome.humanInterventionRequired,
        interventionReason: outcome.interventionReason,
      });

      const result: BrowserOperationResult<T> = {
        success: !outcome.humanInterventionRequired,
        operation,
        sessionId,
        activeUrl: outcome.activeUrl,
        bytesProcessed: outcome.bytesProcessed,
        data: outcome.data,
        humanInterventionRequired: outcome.humanInterventionRequired,
        interventionReason: outcome.interventionReason,
        evidenceId,
        receipt,
      };

      const schemaEvent = outcome.humanInterventionRequired
        ? 'intervention'
        : operation.replace('brw:', '');
      const eventPayload: Record<string, unknown> = {
        operation,
        sessionId,
        activeUrl: outcome.activeUrl,
        taskId: context.lease.task_id,
        leaseId: context.lease.lease_id,
        agentId: context.lease.agent_id,
        tenantId: context.lease.tenant_id,
        status,
        interventionReason: outcome.interventionReason,
        bytesProcessed: outcome.bytesProcessed,
        receiptId,
        sha256EvidenceChecksum,
        ...outcome.meta,
      };

      const event = createEventEnvelope(
        `nexusos.events.browser.${schemaEvent}.v1`,
        '1.0.0',
        context.lease.agent_id,
        ensureUuid(context.lease.nonce || context.lease.task_id),
        eventPayload,
      );

      this.logger?.info(`Browser operation completed: ${operation}`, {
        operation,
        sessionId,
        status,
      });

      return { result, event };
    } catch (err) {
      const errCategory = (err as { category?: ErrorCategory }).category || ErrorCategory.SYSTEM;
      const errCode = (err as { code?: string }).code || 'BROWSER_OPERATION_FAILED';
      const errMessage = err instanceof Error ? err.message : String(err);

      const sha256EvidenceChecksum = computeBrowserEvidenceChecksum({
        taskId: context.lease.task_id,
        leaseId: context.lease.lease_id,
        operation,
        sessionId,
        status: 'FAILED',
      });

      const receipt: BrowserActionReceipt = Object.freeze({
        receiptId,
        taskId: context.lease.task_id,
        workspaceId: context.workspaceId || session.workspaceId,
        tenantId: context.lease.tenant_id || session.tenantId || 'default-tenant',
        sessionId,
        operation,
        status: 'FAILED',
        timestamp: new Date().toISOString(),
        correlationId: ensureUuid(context.lease.nonce || context.lease.task_id),
        leaseId: context.lease.lease_id,
        evidenceId,
        sha256EvidenceChecksum,
        error: {
          code: errCode,
          category: String(errCategory),
          message: errMessage,
        },
      });

      const result: BrowserOperationResult<T> = {
        success: false,
        operation,
        sessionId,
        evidenceId,
        receipt,
        error: {
          code: errCode,
          category: errCategory,
          message: errMessage,
        },
      };

      const eventPayload: Record<string, unknown> = {
        operation,
        sessionId,
        taskId: context.lease.task_id,
        leaseId: context.lease.lease_id,
        agentId: context.lease.agent_id,
        tenantId: context.lease.tenant_id,
        status: 'FAILED',
        errorCode: errCode,
        errorMessage: errMessage,
        receiptId,
        sha256EvidenceChecksum,
      };

      const event = createEventEnvelope(
        'nexusos.events.browser.error.v1',
        '1.0.0',
        context.lease.agent_id,
        ensureUuid(context.lease.nonce || context.lease.task_id),
        eventPayload,
      );

      return { result, event };
    }
  }

  private buildDeniedResult<T>(
    operation: BrowserOperationName,
    sessionId: string,
    context: BrowserOperationRequestContext,
    code: string,
    message: string,
  ): { result: BrowserOperationResult<T>; event: EventEnvelope } {
    const evidenceId = crypto.randomUUID();
    const receiptId = crypto.randomUUID();

    const sha256EvidenceChecksum = computeBrowserEvidenceChecksum({
      taskId: context.lease.task_id,
      leaseId: context.lease.lease_id,
      operation,
      sessionId,
      status: 'DENIED',
    });

    const receipt: BrowserActionReceipt = Object.freeze({
      receiptId,
      taskId: context.lease.task_id,
      workspaceId: context.workspaceId || 'unassigned',
      tenantId: context.lease.tenant_id || 'default-tenant',
      sessionId,
      operation,
      status: 'DENIED',
      timestamp: new Date().toISOString(),
      correlationId: ensureUuid(context.lease.nonce || context.lease.task_id),
      leaseId: context.lease.lease_id,
      evidenceId,
      sha256EvidenceChecksum,
      error: {
        code,
        category: String(ErrorCategory.AUTHORIZATION),
        message,
      },
    });

    const result: BrowserOperationResult<T> = {
      success: false,
      operation,
      sessionId,
      evidenceId,
      receipt,
      error: {
        code,
        category: ErrorCategory.AUTHORIZATION,
        message,
      },
    };

    const eventPayload: Record<string, unknown> = {
      operation,
      sessionId,
      taskId: context.lease.task_id,
      leaseId: context.lease.lease_id,
      agentId: context.lease.agent_id,
      tenantId: context.lease.tenant_id,
      status: 'DENIED',
      errorCode: code,
      errorMessage: message,
      receiptId,
      sha256EvidenceChecksum,
    };

    const event = createEventEnvelope(
      'nexusos.events.browser.denied.v1',
      '1.0.0',
      context.lease.agent_id,
      ensureUuid(context.lease.nonce || context.lease.task_id),
      eventPayload,
    );

    return { result, event };
  }
}
