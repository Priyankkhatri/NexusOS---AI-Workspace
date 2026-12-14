import crypto from 'node:crypto';
import fs from 'node:fs';
import { ExecutionLeaseBoundary } from '../../permissions/lease-boundary.js';
import { RedactionFilter } from '../../telemetry/redaction-filter.js';
import { InferenceExecutionPlan } from '@nexusos/contracts';
import { HardwareDetector } from './hardware-detector.js';
import { ModelCacheManager } from './model-cache-manager.js';
import { ProviderAdapterFactory } from './provider-adapters.js';
import { ResourceGovernor } from './resource-governor.js';
import { PromptTemplateIsolationService } from './prompt-isolation.js';
import { inspectGgufMetadata } from './native-llama-engine.js';
import {
  HardwareProfile,
  INFERENCE_TIMEOUT_MS,
  InferenceRequest,
  InferenceRequestSchema,
  InferenceState,
  InferenceStreamChunk,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_TOKENS,
  ModelArtifact,
  ModelLifecycleState,
  ProviderType,
  ResourceReservation,
} from './types.js';

export class ModelRuntimeError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'INVALID_TRANSITION'
      | 'LEASE_DENIED'
      | 'ADMISSION_DENIED'
      | 'MODEL_NOT_FOUND'
      | 'INFERENCE_FAILED'
      | 'ALREADY_SHUTDOWN'
      | 'VRAM_BUDGET_EXCEEDED'
      | 'PROMPT_INJECTION_DETECTED',
  ) {
    super(message);
    this.name = 'ModelRuntimeError';
  }
}

export class ModelRuntimeManager {
  public readonly hardwareDetector: HardwareDetector;
  public readonly resourceGovernor: ResourceGovernor;
  public readonly modelCacheManager: ModelCacheManager;
  public readonly adapterFactory: ProviderAdapterFactory;
  public readonly redactionFilter: RedactionFilter;
  public readonly promptIsolationService: PromptTemplateIsolationService;
  private isShutdown = false;

  private readonly loadedModelStates = new Map<string, ModelLifecycleState>();
  private readonly activeInferenceStates = new Map<string, InferenceState>();
  private readonly inferenceTimeoutMs: number;

  constructor(
    private readonly leaseBoundary: ExecutionLeaseBoundary,
    baseDir: string,
    customHardwareDetector?: HardwareDetector,
    customResourceGovernor?: ResourceGovernor,
    customCacheManager?: ModelCacheManager,
    customAdapterFactory?: ProviderAdapterFactory,
    customRedactionFilter?: RedactionFilter,
    customPromptIsolation?: PromptTemplateIsolationService,
    inferenceTimeoutMs = INFERENCE_TIMEOUT_MS,
  ) {
    this.hardwareDetector = customHardwareDetector ?? new HardwareDetector();
    this.resourceGovernor = customResourceGovernor ?? new ResourceGovernor();
    this.modelCacheManager = customCacheManager ?? new ModelCacheManager(baseDir);
    this.adapterFactory = customAdapterFactory ?? new ProviderAdapterFactory();
    this.redactionFilter = customRedactionFilter ?? new RedactionFilter();
    this.promptIsolationService = customPromptIsolation ?? new PromptTemplateIsolationService();
    this.inferenceTimeoutMs = inferenceTimeoutMs;
  }

  public async initialize(): Promise<void> {
    if (this.isShutdown) {
      throw new ModelRuntimeError(
        'Cannot initialize a shutdown ModelRuntimeManager.',
        'ALREADY_SHUTDOWN',
      );
    }
    await this.modelCacheManager.initialize();
  }

  /**
   * Validates state transitions for model lifecycle.
   */
  public transitionModelState(modelId: string, targetState: ModelLifecycleState): void {
    const currentState = this.loadedModelStates.get(modelId) || 'Inactive';

    // Terminal/Quarantined protection
    if (currentState === 'Quarantined' && targetState !== 'Deleted') {
      throw new ModelRuntimeError(
        `Invalid model lifecycle transition: model '${modelId}' is Quarantined and cannot transition to '${targetState}'.`,
        'INVALID_TRANSITION',
      );
    }

    this.loadedModelStates.set(modelId, targetState);
  }

  private async validateRequestLease(validatedRequest: InferenceRequest): Promise<void> {
    if (!validatedRequest.leaseHeader) {
      this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
      throw new ModelRuntimeError(
        `Lease re-validation failed for request '${validatedRequest.requestId}': missing required ExecutionLeaseHeader.`,
        'LEASE_DENIED',
      );
    }

    if (!validatedRequest.tenantId || validatedRequest.tenantId === 'default-tenant') {
      this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
      throw new ModelRuntimeError(
        `Lease re-validation failed for request '${validatedRequest.requestId}': explicit tenantId is required.`,
        'LEASE_DENIED',
      );
    }

    try {
      const leaseDecision = await this.leaseBoundary.validateLease(
        validatedRequest.leaseHeader as never,
      );
      const isValid =
        typeof leaseDecision === 'boolean'
          ? leaseDecision
          : Boolean(leaseDecision && (leaseDecision as { valid?: boolean }).valid);

      if (!isValid) {
        this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
        const reason =
          typeof leaseDecision === 'object' && leaseDecision !== null && 'reason' in leaseDecision
            ? (leaseDecision as { reason?: string }).reason
            : 'Model dispatch rejected.';
        throw new ModelRuntimeError(
          `Lease re-validation failed for request '${validatedRequest.requestId}'. ${reason}`,
          'LEASE_DENIED',
        );
      }

      const leaseObj =
        typeof leaseDecision === 'object' && leaseDecision !== null && 'lease' in leaseDecision
          ? (
              leaseDecision as {
                lease?: {
                  tenant_id?: string;
                  tenantId?: string;
                  workspace_id?: string;
                  workspaceId?: string;
                  scopes?: string[];
                };
              }
            ).lease
          : (validatedRequest.leaseHeader as
              | {
                  tenant_id?: string;
                  tenantId?: string;
                  workspace_id?: string;
                  workspaceId?: string;
                  scopes?: string[];
                }
              | undefined);

      const leaseTenant = leaseObj?.tenant_id ?? leaseObj?.tenantId;
      if (leaseTenant && validatedRequest.tenantId !== leaseTenant) {
        this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
        throw new ModelRuntimeError(
          `Lease re-validation failed for request '${validatedRequest.requestId}': tenant mismatch (${validatedRequest.tenantId} !== ${leaseTenant})`,
          'LEASE_DENIED',
        );
      }

      const leaseWorkspace = leaseObj?.workspace_id ?? leaseObj?.workspaceId;
      if (
        validatedRequest.workspaceId &&
        leaseWorkspace &&
        validatedRequest.workspaceId !== leaseWorkspace
      ) {
        this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
        throw new ModelRuntimeError(
          `Lease re-validation failed for request '${validatedRequest.requestId}': workspace mismatch (${validatedRequest.workspaceId} !== ${leaseWorkspace})`,
          'LEASE_DENIED',
        );
      }

      const scopes = Array.isArray(leaseObj?.scopes) ? leaseObj.scopes : [];
      const hasScope =
        scopes.includes('*') ||
        scopes.includes('admin') ||
        scopes.includes('ai:write') ||
        scopes.includes('ai:inference') ||
        scopes.includes('local_ai:execute');
      if (!hasScope) {
        this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
        throw new ModelRuntimeError(
          `Lease re-validation failed for request '${validatedRequest.requestId}': missing required 'ai:inference' or 'ai:write' scope`,
          'LEASE_DENIED',
        );
      }
    } catch (err) {
      if (err instanceof ModelRuntimeError) {
        throw err;
      }
      this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
      throw new ModelRuntimeError(
        `Lease re-validation error: ${err instanceof Error ? err.message : String(err)}`,
        'LEASE_DENIED',
      );
    }
  }

  private async verifyModelBeforeNativeLoad(
    provider: ProviderType,
    modelId: string,
    cachedModel: ModelArtifact | undefined,
  ): Promise<void> {
    const isNativeLocalProvider =
      provider === 'llamacpp' || provider === 'cpu_fallback' || provider === 'onnx';
    if (!isNativeLocalProvider && !cachedModel) {
      return;
    }

    if (!cachedModel) {
      throw new ModelRuntimeError(
        `Model '${modelId}' is not registered in ModelCacheManager for native provider '${provider}'.`,
        'MODEL_NOT_FOUND',
      );
    }

    let safePath: string;
    try {
      safePath = this.modelCacheManager.resolveSafePath(cachedModel.storagePath);
    } catch (err) {
      throw new ModelRuntimeError(
        `Model path verification failed for '${modelId}': ${err instanceof Error ? err.message : String(err)}`,
        'ADMISSION_DENIED',
      );
    }

    if (!fs.existsSync(safePath)) {
      throw new ModelRuntimeError(
        `Verified model artifact '${modelId}' missing on disk at '${safePath}'.`,
        'MODEL_NOT_FOUND',
      );
    }

    const actualHash = await new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(safePath);
      stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', (err) => reject(err));
    });

    if (actualHash.toLowerCase() !== cachedModel.sha256.toLowerCase()) {
      this.transitionModelState(modelId, 'Quarantined');
      throw new ModelRuntimeError(
        `Model integrity verification failed for '${modelId}': SHA-256 mismatch (expected ${cachedModel.sha256}, got ${actualHash}).`,
        'ADMISSION_DENIED',
      );
    }
  }

  private createInferenceAbortScope(externalSignal?: AbortSignal): {
    signal: AbortSignal;
    wasTimedOut: () => boolean;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.inferenceTimeoutMs);

    return {
      signal: controller.signal,
      wasTimedOut: () => timedOut,
      cleanup: () => {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      },
    };
  }

  /**
   * Executes a local model inference request with streaming tokens.
   */
  public async *executeInference(
    request: InferenceRequest,
    signal?: AbortSignal,
  ): AsyncIterable<InferenceStreamChunk> {
    if (this.isShutdown) {
      throw new ModelRuntimeError(
        'Cannot execute inference: ModelRuntimeManager is shutdown.',
        'ALREADY_SHUTDOWN',
      );
    }

    // 1. Validate request schema
    const validatedRequest = InferenceRequestSchema.parse(request) as InferenceRequest;

    this.activeInferenceStates.set(validatedRequest.requestId, 'Admitting');

    // 2. Mandatory lease & tenant re-validation immediately before model dispatch
    await this.validateRequestLease(validatedRequest);

    // 3. Obtain Hardware Profile & reserve capacity in ResourceGovernor
    let hardware: HardwareProfile;
    try {
      hardware = await this.hardwareDetector.getProfile();
    } catch {
      this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
      throw new ModelRuntimeError(
        `Hardware detection failed for request '${validatedRequest.requestId}'.`,
        'ADMISSION_DENIED',
      );
    }

    // 4. Apply structural prompt template isolation before model dispatch
    const promptPackage = this.promptIsolationService.isolatePrompt(
      validatedRequest.prompt,
      validatedRequest.systemPrompt,
      validatedRequest.contextDocuments,
      validatedRequest.isolationPolicy,
    );
    const isolatedRequest: InferenceRequest = {
      ...validatedRequest,
      prompt: promptPackage.assembledPrompt,
    };

    const cachedModel = this.modelCacheManager.getModel(validatedRequest.modelId);
    if (cachedModel && cachedModel.format === 'gguf' && !isolatedRequest.executionPlan) {
      const ggufMeta = await inspectGgufMetadata(cachedModel.storagePath);
      if (ggufMeta.totalLayers && ggufMeta.totalLayers > 0) {
        (cachedModel as ModelArtifact & { totalLayers?: number }).totalLayers =
          ggufMeta.totalLayers;
      }
    }

    let reservation: ResourceReservation;
    try {
      reservation = await this.resourceGovernor.reserve(isolatedRequest, hardware, cachedModel);
    } catch (err) {
      this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
      throw new ModelRuntimeError(
        `Resource reservation failed: ${err instanceof Error ? err.message : String(err)}`,
        'ADMISSION_DENIED',
      );
    }

    // 5. Verify model integrity immediately before native loading & dispatch
    this.activeInferenceStates.set(validatedRequest.requestId, 'LoadingModel');
    const effectiveProvider: ProviderType = reservation.cpuFallback
      ? 'cpu_fallback'
      : validatedRequest.provider;
    const adapter = this.adapterFactory.getAdapter(effectiveProvider);
    const abortScope = this.createInferenceAbortScope(signal);

    try {
      await this.verifyModelBeforeNativeLoad(
        effectiveProvider,
        validatedRequest.modelId,
        cachedModel,
      );

      isolatedRequest.executionPlan = reservation.executionPlan;
      if (cachedModel) {
        this.modelCacheManager.markModelActive(cachedModel.modelId);
        this.transitionModelState(cachedModel.modelId, 'Ready');
        await adapter.loadModel(cachedModel, reservation.executionPlan);
      }

      this.activeInferenceStates.set(validatedRequest.requestId, 'Generating');

      let totalTokens = 0;
      let totalBytes = 0;

      for await (const chunk of adapter.generateStream(isolatedRequest, abortScope.signal)) {
        if (abortScope.wasTimedOut()) {
          this.activeInferenceStates.set(validatedRequest.requestId, 'Failed');
          throw new ModelRuntimeError(
            `Inference request '${validatedRequest.requestId}' timed out after ${this.inferenceTimeoutMs}ms.`,
            'INFERENCE_FAILED',
          );
        }

        if (signal?.aborted) {
          this.activeInferenceStates.set(validatedRequest.requestId, 'Canceled');
          yield {
            ...chunk,
            isFinal: true,
            finishReason: 'cancel',
          };
          return;
        }

        const rawText = chunk.text || '';
        const sanitizedText = this.redactionFilter.redactString(rawText);
        const wasRedacted = sanitizedText !== rawText || chunk.redacted;

        totalTokens += chunk.tokenCount;
        totalBytes += Buffer.byteLength(sanitizedText, 'utf8');

        // Enforce hard maximum token and byte limits
        if (totalTokens >= MAX_OUTPUT_TOKENS || totalBytes >= MAX_OUTPUT_BYTES) {
          yield {
            requestId: validatedRequest.requestId,
            chunkIndex: chunk.chunkIndex,
            text: sanitizedText,
            tokenCount: chunk.tokenCount,
            isFinal: true,
            finishReason: 'length',
            redacted: wasRedacted,
          };
          this.activeInferenceStates.set(validatedRequest.requestId, 'Completed');
          return;
        }

        yield {
          ...chunk,
          text: sanitizedText,
          redacted: wasRedacted,
        };

        if (chunk.isFinal) {
          this.activeInferenceStates.set(validatedRequest.requestId, 'Completed');
          return;
        }
      }
    } catch (err) {
      if (err instanceof ModelRuntimeError) {
        throw err;
      }
      this.activeInferenceStates.set(validatedRequest.requestId, 'Failed');
      throw new ModelRuntimeError(
        `Model generation error: ${err instanceof Error ? err.message : String(err)}`,
        'INFERENCE_FAILED',
      );
    } finally {
      abortScope.cleanup();
      this.resourceGovernor.release(reservation);
      if (cachedModel) {
        this.modelCacheManager.markModelInactive(cachedModel.modelId);
      }
    }
  }

  /**
   * Executes local model inference directly, collecting streamed output into a canonical single response structure.
   */
  public async executeInferenceDirect(
    request: InferenceRequest,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    finishReason: 'stop' | 'length' | 'cancel' | 'error';
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    hardwareProfileUsed: {
      gpuAccelerated: boolean;
      vramAllocatedBytes: number;
      ramAllocatedBytes: number;
      cpuFallback: boolean;
      fallbackReason?: string;
    };
    effectiveProvider: ProviderType;
    executionPlan?: InferenceExecutionPlan;
    redacted: boolean;
  }> {
    if (this.isShutdown) {
      throw new ModelRuntimeError(
        'Cannot execute inference: ModelRuntimeManager is shutdown.',
        'ALREADY_SHUTDOWN',
      );
    }

    const validatedRequest = InferenceRequestSchema.parse(request) as InferenceRequest;
    this.activeInferenceStates.set(validatedRequest.requestId, 'Admitting');

    await this.validateRequestLease(validatedRequest);

    let hardware: HardwareProfile;
    try {
      hardware = await this.hardwareDetector.getProfile();
    } catch {
      this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
      throw new ModelRuntimeError(
        `Hardware detection failed for request '${validatedRequest.requestId}'.`,
        'ADMISSION_DENIED',
      );
    }

    const promptPackage = this.promptIsolationService.isolatePrompt(
      validatedRequest.prompt,
      validatedRequest.systemPrompt,
      validatedRequest.contextDocuments,
      validatedRequest.isolationPolicy,
    );
    const isolatedRequest: InferenceRequest = {
      ...validatedRequest,
      prompt: promptPackage.assembledPrompt,
    };

    const cachedModel = this.modelCacheManager.getModel(validatedRequest.modelId);
    if (cachedModel && cachedModel.format === 'gguf' && !isolatedRequest.executionPlan) {
      const ggufMeta = await inspectGgufMetadata(cachedModel.storagePath);
      if (ggufMeta.totalLayers && ggufMeta.totalLayers > 0) {
        (cachedModel as ModelArtifact & { totalLayers?: number }).totalLayers =
          ggufMeta.totalLayers;
      }
    }

    let reservation: ResourceReservation;
    try {
      reservation = await this.resourceGovernor.reserve(isolatedRequest, hardware, cachedModel);
    } catch (err) {
      this.activeInferenceStates.set(validatedRequest.requestId, 'Denied');
      throw new ModelRuntimeError(
        `Resource reservation failed: ${err instanceof Error ? err.message : String(err)}`,
        'ADMISSION_DENIED',
      );
    }

    const effectiveProvider: ProviderType = reservation.cpuFallback
      ? 'cpu_fallback'
      : validatedRequest.provider;
    const adapter = this.adapterFactory.getAdapter(effectiveProvider);
    const abortScope = this.createInferenceAbortScope(signal);

    let fullContent = '';
    let totalTokens = 0;
    let totalBytes = 0;
    let finishReason: 'stop' | 'length' | 'cancel' | 'error' = 'stop';
    let wasRedacted = false;

    try {
      await this.verifyModelBeforeNativeLoad(
        effectiveProvider,
        validatedRequest.modelId,
        cachedModel,
      );

      isolatedRequest.executionPlan = reservation.executionPlan;
      if (cachedModel) {
        this.modelCacheManager.markModelActive(cachedModel.modelId);
        this.transitionModelState(cachedModel.modelId, 'Ready');
        await adapter.loadModel(cachedModel, reservation.executionPlan);
      }

      this.activeInferenceStates.set(validatedRequest.requestId, 'Generating');

      for await (const chunk of adapter.generateStream(isolatedRequest, abortScope.signal)) {
        if (abortScope.wasTimedOut()) {
          this.activeInferenceStates.set(validatedRequest.requestId, 'Failed');
          throw new ModelRuntimeError(
            `Inference request '${validatedRequest.requestId}' timed out after ${this.inferenceTimeoutMs}ms.`,
            'INFERENCE_FAILED',
          );
        }

        if (signal?.aborted) {
          this.activeInferenceStates.set(validatedRequest.requestId, 'Canceled');
          finishReason = 'cancel';
          break;
        }

        const rawText = chunk.text || '';
        const sanitizedText = this.redactionFilter.redactString(rawText);
        if (sanitizedText !== rawText || chunk.redacted) {
          wasRedacted = true;
        }

        fullContent += sanitizedText;
        totalTokens += chunk.tokenCount;
        totalBytes += Buffer.byteLength(sanitizedText, 'utf8');

        if (totalTokens >= MAX_OUTPUT_TOKENS || totalBytes >= MAX_OUTPUT_BYTES) {
          finishReason = 'length';
          this.activeInferenceStates.set(validatedRequest.requestId, 'Completed');
          break;
        }

        if (chunk.isFinal) {
          finishReason = chunk.finishReason || 'stop';
          this.activeInferenceStates.set(validatedRequest.requestId, 'Completed');
          break;
        }
      }
    } catch (err) {
      if (err instanceof ModelRuntimeError) {
        throw err;
      }
      this.activeInferenceStates.set(validatedRequest.requestId, 'Failed');
      throw new ModelRuntimeError(
        `Model generation error: ${err instanceof Error ? err.message : String(err)}`,
        'INFERENCE_FAILED',
      );
    } finally {
      abortScope.cleanup();
      this.resourceGovernor.release(reservation);
      if (cachedModel) {
        this.modelCacheManager.markModelInactive(cachedModel.modelId);
      }
    }

    const promptTokens = Math.max(1, Math.ceil(isolatedRequest.prompt.length / 4));

    return {
      content: fullContent,
      finishReason,
      promptTokens,
      completionTokens: totalTokens,
      totalTokens: promptTokens + totalTokens,
      hardwareProfileUsed: {
        gpuAccelerated: hardware.gpuAdapters.length > 0 && !reservation.cpuFallback,
        vramAllocatedBytes: reservation.vramBytes,
        ramAllocatedBytes: reservation.ramBytes,
        cpuFallback: reservation.cpuFallback ?? false,
        fallbackReason: reservation.fallbackReason,
      },
      effectiveProvider,
      executionPlan: reservation.executionPlan,
      redacted: wasRedacted,
    };
  }

  public async unloadModel(modelId: string): Promise<void> {
    const cached = this.modelCacheManager.getModel(modelId);
    if (cached) {
      const adapter = this.adapterFactory.getAdapter(cached.provider);
      await adapter.unloadModel(modelId);
      this.transitionModelState(modelId, 'Inactive');
    }
  }

  public async shutdown(): Promise<void> {
    if (this.isShutdown) {
      return; // Idempotent shutdown
    }
    this.isShutdown = true;

    // Unload all active models & reset resource governor
    for (const [modelId] of this.loadedModelStates.entries()) {
      try {
        await this.unloadModel(modelId);
      } catch {
        // ignore
      }
    }

    await this.adapterFactory.shutdown?.();
    this.resourceGovernor.reset();
    this.loadedModelStates.clear();
    this.activeInferenceStates.clear();
  }

  public getModelState(modelId: string): ModelLifecycleState {
    return this.loadedModelStates.get(modelId) || 'Inactive';
  }

  public getInferenceState(requestId: string): InferenceState | undefined {
    return this.activeInferenceStates.get(requestId);
  }
}
