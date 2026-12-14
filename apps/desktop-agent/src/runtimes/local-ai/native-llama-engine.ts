import fs from 'node:fs';
import {
  getLlama,
  LlamaChatSession,
  readGgufFileInfo,
  type Llama,
  type LlamaModel,
} from 'node-llama-cpp';
import { ExecutionBackend, InferenceExecutionPlan, ModelFormat } from '@nexusos/contracts';
import {
  INFERENCE_TIMEOUT_MS,
  InferenceRequest,
  InferenceStreamChunk,
  MAX_OUTPUT_TOKENS,
  ModelArtifact,
} from './types.js';
import { INativeEngineBackend, ProviderAdapterError } from './provider-adapters.js';

export interface GgufMetadataSummary {
  architecture?: string;
  totalLayers?: number;
  contextLength?: number;
}

export interface LoadedNativeModelEntry {
  modelId: string;
  modelFormat: ModelFormat;
  engine: 'llamacpp';
  backend: ExecutionBackend;
  storagePath: string;
  sha256: string;
  gpuLayers: number;
  totalLayers?: number;
  planId?: string;
  activeRefs: number;
  state: 'Loaded' | 'Unloading';
  model: LlamaModel;
}

/**
 * Reads GGUF file header metadata without loading model weights into memory.
 * Returns architecture, real layer count (`<arch>.block_count`), and context length.
 */
export async function inspectGgufMetadata(filePath: string): Promise<GgufMetadataSummary> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < 24) {
      return {};
    }
    const fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(8);
    try {
      fs.readSync(fd, header, 0, 8, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (header.subarray(0, 4).toString('ascii') !== 'GGUF') {
      return {};
    }
    const ggufVersion = header.readUInt32LE(4);
    if (ggufVersion !== 2 && ggufVersion !== 3) {
      return {};
    }

    const info = await readGgufFileInfo(filePath, {
      readTensorInfo: false,
      sourceType: 'filesystem',
    });
    const metadata = info.metadata as Record<string, unknown> | undefined;
    if (!metadata) {
      return {};
    }
    const generalBlock = metadata['general'] as Record<string, unknown> | undefined;
    const arch =
      typeof generalBlock?.['architecture'] === 'string'
        ? generalBlock['architecture']
        : typeof metadata['general.architecture'] === 'string'
          ? metadata['general.architecture']
          : undefined;

    let totalLayers: number | undefined;
    let contextLength: number | undefined;

    if (arch) {
      const archBlock = metadata[arch] as Record<string, unknown> | undefined;
      if (archBlock && typeof archBlock === 'object') {
        if (typeof archBlock['block_count'] === 'number' && archBlock['block_count'] > 0) {
          totalLayers = Math.floor(archBlock['block_count']);
        }
        if (typeof archBlock['context_length'] === 'number' && archBlock['context_length'] > 0) {
          contextLength = Math.floor(archBlock['context_length']);
        }
      }
      if (totalLayers === undefined) {
        const flatLayers = metadata[`${arch}.block_count`];
        if (typeof flatLayers === 'number' && flatLayers > 0) {
          totalLayers = Math.floor(flatLayers);
        }
      }
      if (contextLength === undefined) {
        const flatCtx = metadata[`${arch}.context_length`];
        if (typeof flatCtx === 'number' && flatCtx > 0) {
          contextLength = Math.floor(flatCtx);
        }
      }
    }

    return { architecture: arch, totalLayers, contextLength };
  } catch {
    return {};
  }
}

export interface NodeLlamaCppBackendOptions {
  forceCpu?: boolean;
  inferenceTimeoutMs?: number;
}

/**
 * Production native GGUF inference engine powered by `node-llama-cpp`.
 *
 * Maintains an internal registry of loaded `LlamaModel` handles with
 * reference counting, applies `InferenceExecutionPlan.placement.gpuLayers`,
 * streams real tokens, and enforces AbortSignal + inference timeouts.
 */
export class NodeLlamaCppBackend implements INativeEngineBackend {
  private readonly forceCpu: boolean;
  private readonly inferenceTimeoutMs: number;
  private readonly registry = new Map<string, LoadedNativeModelEntry>();
  private readonly activeAbortControllers = new Set<AbortController>();
  private llamaGpuInstance: Llama | null = null;
  private llamaCpuInstance: Llama | null = null;

  constructor(options: NodeLlamaCppBackendOptions = {}) {
    this.forceCpu = options.forceCpu ?? false;
    this.inferenceTimeoutMs = options.inferenceTimeoutMs ?? INFERENCE_TIMEOUT_MS;
  }

  private async getLlamaInstance(useCpuOnly: boolean): Promise<Llama> {
    if (useCpuOnly || this.forceCpu) {
      if (!this.llamaCpuInstance) {
        this.llamaCpuInstance = await getLlama({ gpu: false });
      }
      return this.llamaCpuInstance;
    }

    if (!this.llamaGpuInstance) {
      this.llamaGpuInstance = await getLlama({ gpu: 'auto' });
    }
    return this.llamaGpuInstance;
  }

  private resolveExecutionBackend(llama: Llama, gpuLayers: number): ExecutionBackend {
    if (gpuLayers === 0 || !llama.gpu) {
      return 'cpu';
    }
    if (llama.gpu === 'cuda' || llama.gpu === 'vulkan' || llama.gpu === 'metal') {
      return llama.gpu;
    }
    return 'cpu';
  }

  public getLoadedModels(): ReadonlyArray<Omit<LoadedNativeModelEntry, 'model'>> {
    return Array.from(this.registry.values()).map(({ model: _m, ...rest }) => ({ ...rest }));
  }

  public getActiveReferenceCount(modelId: string): number {
    return this.registry.get(modelId)?.activeRefs ?? 0;
  }

  public async loadModel(
    model: ModelArtifact,
    plan?: InferenceExecutionPlan | null,
  ): Promise<LoadedNativeModelEntry> {
    if (model.format !== 'gguf') {
      throw new ProviderAdapterError(
        `NodeLlamaCppBackend only supports 'gguf' models, received '${model.format}'.`,
        this.forceCpu ? 'cpu_fallback' : 'llamacpp',
        'GENERATION_FAILED',
      );
    }

    if (!model.storagePath || !fs.existsSync(model.storagePath)) {
      throw new ProviderAdapterError(
        `GGUF model file not found at '${model.storagePath}'.`,
        this.forceCpu ? 'cpu_fallback' : 'llamacpp',
        'GENERATION_FAILED',
      );
    }

    const useCpuOnly =
      this.forceCpu ||
      plan?.isCpuFallback === true ||
      plan?.placement.backend === 'cpu' ||
      plan?.placement.gpuLayers === 0;

    const requestedGpuLayers = useCpuOnly ? 0 : (plan?.placement.gpuLayers ?? 0);

    const existing = this.registry.get(model.modelId);
    if (existing) {
      if (
        existing.storagePath === model.storagePath &&
        existing.sha256 === model.sha256 &&
        existing.gpuLayers === requestedGpuLayers &&
        existing.state === 'Loaded'
      ) {
        return existing;
      }

      if (existing.activeRefs > 0) {
        return existing;
      }

      await this.unloadModel(model.modelId);
    }

    const llama = await this.getLlamaInstance(useCpuOnly);
    const actualGpuLayers = llama.gpu && !useCpuOnly ? requestedGpuLayers : 0;
    const backend = this.resolveExecutionBackend(llama, actualGpuLayers);

    const loadedModel = await llama.loadModel({
      modelPath: model.storagePath,
      gpuLayers: actualGpuLayers,
    });

    const entry: LoadedNativeModelEntry = {
      modelId: model.modelId,
      modelFormat: 'gguf',
      engine: 'llamacpp',
      backend,
      storagePath: model.storagePath,
      sha256: model.sha256,
      gpuLayers: actualGpuLayers,
      totalLayers: plan?.placement.totalLayers,
      planId: plan?.planId,
      activeRefs: 0,
      state: 'Loaded',
      model: loadedModel,
    };

    this.registry.set(model.modelId, entry);
    return entry;
  }

  public async unloadModel(modelId: string): Promise<void> {
    const entry = this.registry.get(modelId);
    if (!entry) {
      return;
    }
    if (entry.activeRefs > 0) {
      throw new ProviderAdapterError(
        `Cannot unload model '${modelId}': ${entry.activeRefs} active inference(s) in progress.`,
        this.forceCpu ? 'cpu_fallback' : 'llamacpp',
        'GENERATION_FAILED',
      );
    }

    entry.state = 'Unloading';
    this.registry.delete(modelId);
    try {
      await entry.model.dispose();
    } catch {
      // Ensure registry cleanup even if native dispose throws
    }
  }

  public async *execute(
    request: InferenceRequest,
    model: ModelArtifact | null,
    plan: InferenceExecutionPlan | null,
    signal?: AbortSignal,
  ): AsyncIterable<InferenceStreamChunk> {
    if (!model) {
      throw new ProviderAdapterError(
        `Cannot execute native GGUF inference without a verified ModelArtifact for '${request.modelId}'.`,
        this.forceCpu ? 'cpu_fallback' : 'llamacpp',
        'GENERATION_FAILED',
      );
    }

    if (signal?.aborted) {
      yield {
        requestId: request.requestId,
        chunkIndex: 0,
        text: '',
        tokenCount: 0,
        isFinal: true,
        finishReason: 'cancel',
        redacted: false,
      };
      return;
    }

    const entry = await this.loadModel(model, plan);
    entry.activeRefs++;

    const combinedController = new AbortController();
    this.activeAbortControllers.add(combinedController);

    const onExternalAbort = () => combinedController.abort();
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      combinedController.abort();
    }, this.inferenceTimeoutMs);

    const contextSize = Math.max(256, Math.min(model.contextWindowTokens || 2048, 4096));
    let context: Awaited<ReturnType<LlamaModel['createContext']>> | null = null;
    let sequence: ReturnType<
      Awaited<ReturnType<LlamaModel['createContext']>>['getSequence']
    > | null = null;

    // Async queue bridging onTextChunk callback to AsyncIterable
    const chunkQueue: InferenceStreamChunk[] = [];
    let notifyWaiter: (() => void) | null = null;
    let generationDone = false;
    let generationError: Error | null = null;
    let chunkIndex = 0;

    const wake = () => {
      if (notifyWaiter) {
        const fn = notifyWaiter;
        notifyWaiter = null;
        fn();
      }
    };

    try {
      context = await entry.model.createContext({ contextSize });
      sequence = context.getSequence();
      const session = new LlamaChatSession({
        contextSequence: sequence,
      });

      const maxTokens = Math.max(
        1,
        Math.min(request.maxTokens ?? MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS),
      );

      const promptPromise = session
        .prompt(request.prompt, {
          signal: combinedController.signal,
          stopOnAbortSignal: false,
          maxTokens,
          temperature: request.temperature,
          onTextChunk: (textChunk: string) => {
            if (!textChunk) return;
            chunkQueue.push({
              requestId: request.requestId,
              chunkIndex: chunkIndex++,
              text: textChunk,
              tokenCount: Math.max(1, Math.ceil(textChunk.length / 4)),
              isFinal: false,
              redacted: false,
            });
            wake();
          },
        })
        .then(() => {
          generationDone = true;
          wake();
        })
        .catch((err: unknown) => {
          generationDone = true;
          if (!combinedController.signal.aborted) {
            generationError = err instanceof Error ? err : new Error(String(err));
          }
          wake();
        });

      while (!generationDone || chunkQueue.length > 0) {
        if (chunkQueue.length > 0) {
          const next = chunkQueue.shift()!;
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          notifyWaiter = resolve;
        });
      }

      await promptPromise;

      if (timedOut) {
        throw new ProviderAdapterError(
          `Native GGUF inference timed out after ${this.inferenceTimeoutMs}ms.`,
          this.forceCpu ? 'cpu_fallback' : 'llamacpp',
          'GENERATION_FAILED',
        );
      }

      if (signal?.aborted || combinedController.signal.aborted) {
        yield {
          requestId: request.requestId,
          chunkIndex: chunkIndex++,
          text: '',
          tokenCount: 0,
          isFinal: true,
          finishReason: 'cancel',
          redacted: false,
        };
        return;
      }

      if (generationError) {
        throw new ProviderAdapterError(
          `Native GGUF inference failed: ${(generationError as Error).message}`,
          this.forceCpu ? 'cpu_fallback' : 'llamacpp',
          'GENERATION_FAILED',
        );
      }

      yield {
        requestId: request.requestId,
        chunkIndex: chunkIndex++,
        text: '',
        tokenCount: 0,
        isFinal: true,
        finishReason: 'stop',
        redacted: false,
      };
    } finally {
      clearTimeout(timeoutHandle);
      this.activeAbortControllers.delete(combinedController);
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
      if (sequence) {
        try {
          sequence.dispose();
        } catch {
          // ignore dispose error
        }
      }
      if (context) {
        try {
          await context.dispose();
        } catch {
          // ignore dispose error
        }
      }
      entry.activeRefs = Math.max(0, entry.activeRefs - 1);
    }
  }

  public async shutdown(): Promise<void> {
    for (const ctrl of this.activeAbortControllers) {
      ctrl.abort();
    }
    this.activeAbortControllers.clear();

    // Give active inferences a brief window to unwind their finally blocks
    const deadline = Date.now() + 2000;
    while (
      Array.from(this.registry.values()).some((e) => e.activeRefs > 0) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    for (const [modelId, entry] of Array.from(this.registry.entries())) {
      this.registry.delete(modelId);
      try {
        await entry.model.dispose();
      } catch {
        // ignore dispose error on shutdown
      }
    }

    if (this.llamaGpuInstance) {
      try {
        await this.llamaGpuInstance.dispose();
      } catch {
        // ignore
      }
      this.llamaGpuInstance = null;
    }

    if (this.llamaCpuInstance) {
      try {
        await this.llamaCpuInstance.dispose();
      } catch {
        // ignore
      }
      this.llamaCpuInstance = null;
    }
  }
}
