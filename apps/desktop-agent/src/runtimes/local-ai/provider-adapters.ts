import {
  ExecutionBackend,
  InferenceExecutionPlan,
  NativeEngineDescriptor,
} from '@nexusos/contracts';
import {
  ILocalModelProvider,
  InferenceRequest,
  InferenceStreamChunk,
  ModelArtifact,
  ProviderHealth,
  ProviderType,
} from './types.js';
import { NodeLlamaCppBackend } from './native-llama-engine.js';

export interface INativeEngineBackend {
  loadModel?(model: ModelArtifact, plan?: InferenceExecutionPlan | null): Promise<unknown>;
  unloadModel?(modelId: string): Promise<void>;
  shutdown?(): Promise<void>;
  execute(
    request: InferenceRequest,
    model: ModelArtifact | null,
    plan: InferenceExecutionPlan | null,
    signal?: AbortSignal,
  ): AsyncIterable<InferenceStreamChunk>;
}

export class ProviderAdapterError extends Error {
  constructor(
    message: string,
    public readonly providerType: ProviderType,
    public readonly code:
      | 'ENDPOINT_DISALLOWED'
      | 'PROVIDER_OFFLINE'
      | 'GENERATION_FAILED'
      | 'NATIVE_ENGINE_UNAVAILABLE',
  ) {
    super(message);
    this.name = 'ProviderAdapterError';
  }
}

/**
 * Validates that provider endpoints are constrained to loopback (127.0.0.1 / localhost / ::1)
 * with http(s) scheme and no embedded credentials.
 * Prevents SSRF / arbitrary remote URL injection attacks.
 */
export function validateLoopbackEndpoint(endpointUrl: string): string {
  let urlObj: URL;
  try {
    urlObj = new URL(endpointUrl);
  } catch {
    throw new ProviderAdapterError(
      `Invalid provider endpoint URL format: '${endpointUrl}'`,
      'cpu_fallback',
      'ENDPOINT_DISALLOWED',
    );
  }

  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    throw new ProviderAdapterError(
      `SSRF Security Violation: provider endpoint '${endpointUrl}' must use http or https.`,
      'cpu_fallback',
      'ENDPOINT_DISALLOWED',
    );
  }

  if (urlObj.username || urlObj.password) {
    throw new ProviderAdapterError(
      `SSRF Security Violation: provider endpoint '${endpointUrl}' must not contain embedded credentials.`,
      'cpu_fallback',
      'ENDPOINT_DISALLOWED',
    );
  }

  const hostname = urlObj.hostname.toLowerCase();
  const isLoopback =
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]';

  if (!isLoopback) {
    throw new ProviderAdapterError(
      `SSRF Security Violation: provider endpoint '${endpointUrl}' must be constrained to loopback (127.0.0.1 / localhost).`,
      'cpu_fallback',
      'ENDPOINT_DISALLOWED',
    );
  }

  return urlObj.toString();
}

function validateSha256Hex(sha256: string | undefined, provider: ProviderType): void {
  if (!sha256 || sha256.length !== 64 || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new ProviderAdapterError(
      `${provider}: model integrity verification failed (invalid or corrupted SHA-256 digest).`,
      provider,
      'GENERATION_FAILED',
    );
  }
}

// ============================================================
// Ollama Provider Adapter (Real Loopback HTTP API)
// ============================================================

export class OllamaAdapter implements ILocalModelProvider {
  public readonly providerType: ProviderType = 'ollama';
  private readonly endpoint: string;
  private readonly activeModels = new Set<string>();

  constructor(endpoint = 'http://127.0.0.1:11434') {
    this.endpoint = validateLoopbackEndpoint(endpoint);
  }

  public async isAvailable(): Promise<boolean> {
    try {
      const res = await fetch(`${this.endpoint}api/version`, { method: 'GET' });
      return res.ok;
    } catch {
      return false;
    }
  }

  public async loadModel(model: ModelArtifact): Promise<void> {
    this.activeModels.add(model.modelId);
  }

  public async unloadModel(modelId: string): Promise<void> {
    this.activeModels.delete(modelId);
  }

  public async *generateStream(
    request: InferenceRequest,
    signal?: AbortSignal,
  ): AsyncIterable<InferenceStreamChunk> {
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

    let response: Response;
    try {
      response = await fetch(`${this.endpoint}api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: request.modelId,
          prompt: request.prompt,
          stream: true,
          options: {
            ...(request.maxTokens !== undefined ? { num_predict: request.maxTokens } : {}),
            ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          },
        }),
        signal,
      });
    } catch (err: unknown) {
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
      throw new ProviderAdapterError(
        `Ollama provider offline at '${this.endpoint}': ${err instanceof Error ? err.message : String(err)}`,
        this.providerType,
        'PROVIDER_OFFLINE',
      );
    }

    if (!response.ok || !response.body) {
      throw new ProviderAdapterError(
        `Ollama provider returned HTTP ${response.status} from '${this.endpoint}'.`,
        this.providerType,
        response.status >= 500 ? 'PROVIDER_OFFLINE' : 'GENERATION_FAILED',
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let chunkIndex = 0;

    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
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

        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const parsed = JSON.parse(trimmed) as {
            response?: string;
            done?: boolean;
            done_reason?: string;
          };
          if (parsed.response) {
            yield {
              requestId: request.requestId,
              chunkIndex: chunkIndex++,
              text: parsed.response,
              tokenCount: Math.max(1, Math.ceil(parsed.response.length / 4)),
              isFinal: false,
              redacted: false,
            };
          }
          if (parsed.done) {
            yield {
              requestId: request.requestId,
              chunkIndex: chunkIndex++,
              text: '',
              tokenCount: 0,
              isFinal: true,
              finishReason: parsed.done_reason === 'length' ? 'length' : 'stop',
              redacted: false,
            };
            return;
          }
        }
      }
    } catch (err: unknown) {
      if (signal?.aborted) {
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
      throw new ProviderAdapterError(
        `Ollama stream failed: ${err instanceof Error ? err.message : String(err)}`,
        this.providerType,
        'GENERATION_FAILED',
      );
    }

    yield {
      requestId: request.requestId,
      chunkIndex,
      text: '',
      tokenCount: 0,
      isFinal: true,
      finishReason: 'stop',
      redacted: false,
    };
  }

  public async getHealth(): Promise<ProviderHealth> {
    const ready = await this.isAvailable();
    return {
      ready,
      providerType: this.providerType,
      activeModels: Array.from(this.activeModels),
      endpoint: this.endpoint,
    };
  }
}

// ============================================================
// llama.cpp / GGUF Native Provider Adapter
// ============================================================

export class LlamaCppAdapter implements ILocalModelProvider {
  public readonly providerType: ProviderType = 'llamacpp';
  private readonly endpoint: string;
  private readonly activeModels = new Set<string>();
  private nativeBackend: INativeEngineBackend | null;
  private activeBackend: ExecutionBackend = 'cpu';
  private loadedModel: ModelArtifact | null = null;
  private activePlan: InferenceExecutionPlan | null = null;

  constructor(endpoint = 'http://127.0.0.1:8080', customBackend?: INativeEngineBackend | null) {
    this.endpoint = validateLoopbackEndpoint(endpoint);
    this.nativeBackend = customBackend === undefined ? new NodeLlamaCppBackend() : customBackend;
  }

  public get descriptor(): NativeEngineDescriptor {
    return {
      engine: 'llamacpp',
      modelFormat: 'gguf',
      backend: this.activeBackend,
      status: this.nativeBackend ? 'SUPPORTED' : 'UNAVAILABLE',
      supportsLayerOffloading: true,
      details: this.nativeBackend
        ? 'Native node-llama-cpp GGUF engine attached'
        : 'No native engine attached',
    };
  }

  public setNativeBackend(
    backend: INativeEngineBackend | null,
    backendName: ExecutionBackend = 'cuda',
  ): void {
    this.nativeBackend = backend;
    this.activeBackend = backend ? backendName : 'cpu';
  }

  public async getNativeCapability(): Promise<NativeEngineDescriptor> {
    return this.descriptor;
  }

  public async isAvailable(): Promise<boolean> {
    return this.nativeBackend !== null;
  }

  public async loadModel(model: ModelArtifact, plan?: InferenceExecutionPlan): Promise<void> {
    if (model.format !== 'gguf') {
      throw new ProviderAdapterError(
        `LlamaCppAdapter format mismatch: expected 'gguf' format, received '${model.format}'.`,
        this.providerType,
        'GENERATION_FAILED',
      );
    }

    validateSha256Hex(model.sha256, this.providerType);

    if (!this.nativeBackend) {
      throw new ProviderAdapterError(
        'LlamaCppAdapter: native engine is unavailable.',
        this.providerType,
        'NATIVE_ENGINE_UNAVAILABLE',
      );
    }

    if (this.nativeBackend.loadModel) {
      const loaded = (await this.nativeBackend.loadModel(model, plan)) as
        | { backend?: ExecutionBackend }
        | undefined;
      if (loaded?.backend) {
        this.activeBackend = loaded.backend;
      } else if (plan?.placement.backend) {
        this.activeBackend = plan.placement.backend;
      }
    } else if (plan?.placement.backend) {
      this.activeBackend = plan.placement.backend;
    }

    this.loadedModel = model;
    this.activePlan = plan ?? null;
    this.activeModels.add(model.modelId);
  }

  public async unloadModel(modelId: string): Promise<void> {
    if (this.nativeBackend?.unloadModel) {
      await this.nativeBackend.unloadModel(modelId);
    }
    this.activeModels.delete(modelId);
    if (this.loadedModel?.modelId === modelId) {
      this.loadedModel = null;
      this.activePlan = null;
    }
  }

  public async shutdown(): Promise<void> {
    if (this.nativeBackend?.shutdown) {
      await this.nativeBackend.shutdown();
    }
    this.activeModels.clear();
    this.loadedModel = null;
    this.activePlan = null;
  }

  public async *generateStream(
    request: InferenceRequest,
    signal?: AbortSignal,
  ): AsyncIterable<InferenceStreamChunk> {
    if (!this.nativeBackend) {
      throw new ProviderAdapterError(
        `Native llama.cpp execution engine is unavailable for request '${request.requestId}'.`,
        this.providerType,
        'NATIVE_ENGINE_UNAVAILABLE',
      );
    }

    yield* this.nativeBackend.execute(
      request,
      this.loadedModel,
      request.executionPlan ?? this.activePlan,
      signal,
    );
  }

  public async getHealth(): Promise<ProviderHealth> {
    return {
      ready: this.nativeBackend !== null,
      providerType: this.providerType,
      activeModels: Array.from(this.activeModels),
      endpoint: this.endpoint,
    };
  }
}

// ============================================================
// LM Studio Provider Adapter (Real Loopback OpenAI-compatible HTTP API)
// ============================================================

export class LmStudioAdapter implements ILocalModelProvider {
  public readonly providerType: ProviderType = 'lmstudio';
  private readonly endpoint: string;
  private readonly activeModels = new Set<string>();

  constructor(endpoint = 'http://127.0.0.1:1234') {
    this.endpoint = validateLoopbackEndpoint(endpoint);
  }

  public async isAvailable(): Promise<boolean> {
    try {
      const res = await fetch(`${this.endpoint}v1/models`, { method: 'GET' });
      return res.ok;
    } catch {
      return false;
    }
  }

  public async loadModel(model: ModelArtifact): Promise<void> {
    this.activeModels.add(model.modelId);
  }

  public async unloadModel(modelId: string): Promise<void> {
    this.activeModels.delete(modelId);
  }

  public async *generateStream(
    request: InferenceRequest,
    signal?: AbortSignal,
  ): AsyncIterable<InferenceStreamChunk> {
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

    let response: Response;
    try {
      response = await fetch(`${this.endpoint}v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: request.modelId,
          messages: [{ role: 'user', content: request.prompt }],
          stream: true,
          ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        }),
        signal,
      });
    } catch (err: unknown) {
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
      throw new ProviderAdapterError(
        `LM Studio provider offline at '${this.endpoint}': ${err instanceof Error ? err.message : String(err)}`,
        this.providerType,
        'PROVIDER_OFFLINE',
      );
    }

    if (!response.ok || !response.body) {
      throw new ProviderAdapterError(
        `LM Studio provider returned HTTP ${response.status} from '${this.endpoint}'.`,
        this.providerType,
        response.status >= 500 ? 'PROVIDER_OFFLINE' : 'GENERATION_FAILED',
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let chunkIndex = 0;

    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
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

        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') {
            yield {
              requestId: request.requestId,
              chunkIndex: chunkIndex++,
              text: '',
              tokenCount: 0,
              isFinal: true,
              finishReason: 'stop',
              redacted: false,
            };
            return;
          }
          const parsed = JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
          };
          const choice = parsed.choices?.[0];
          const deltaText = choice?.delta?.content;
          if (deltaText) {
            yield {
              requestId: request.requestId,
              chunkIndex: chunkIndex++,
              text: deltaText,
              tokenCount: Math.max(1, Math.ceil(deltaText.length / 4)),
              isFinal: false,
              redacted: false,
            };
          }
          if (choice?.finish_reason) {
            yield {
              requestId: request.requestId,
              chunkIndex: chunkIndex++,
              text: '',
              tokenCount: 0,
              isFinal: true,
              finishReason: choice.finish_reason === 'length' ? 'length' : 'stop',
              redacted: false,
            };
            return;
          }
        }
      }
    } catch (err: unknown) {
      if (signal?.aborted) {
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
      throw new ProviderAdapterError(
        `LM Studio stream failed: ${err instanceof Error ? err.message : String(err)}`,
        this.providerType,
        'GENERATION_FAILED',
      );
    }

    yield {
      requestId: request.requestId,
      chunkIndex,
      text: '',
      tokenCount: 0,
      isFinal: true,
      finishReason: 'stop',
      redacted: false,
    };
  }

  public async getHealth(): Promise<ProviderHealth> {
    const ready = await this.isAvailable();
    return {
      ready,
      providerType: this.providerType,
      activeModels: Array.from(this.activeModels),
      endpoint: this.endpoint,
    };
  }
}

// ============================================================
// ONNX Runtime Adapter (Fail-closed unless generative ONNX backend attached)
// ============================================================

export class OnnxAdapter implements ILocalModelProvider {
  public readonly providerType: ProviderType = 'onnx';
  private readonly activeModels = new Set<string>();
  private nativeBackend: INativeEngineBackend | null = null;
  private activeBackend: ExecutionBackend = 'cpu';
  private loadedModel: ModelArtifact | null = null;
  private activePlan: InferenceExecutionPlan | null = null;

  public get descriptor(): NativeEngineDescriptor {
    return {
      engine: 'onnx',
      modelFormat: 'onnx',
      backend: this.activeBackend,
      status: this.nativeBackend ? 'SUPPORTED' : 'UNAVAILABLE',
      supportsLayerOffloading: false,
      details: this.nativeBackend
        ? 'Native ONNX generative runtime engine attached'
        : 'ONNX autoregressive text generation runtime is not attached; use GGUF via llamacpp or attach an ONNX generative backend.',
    };
  }

  public setNativeBackend(
    backend: INativeEngineBackend | null,
    backendName: ExecutionBackend = 'directml',
  ): void {
    this.nativeBackend = backend;
    this.activeBackend = backend ? backendName : 'cpu';
  }

  public async getNativeCapability(): Promise<NativeEngineDescriptor> {
    return this.descriptor;
  }

  public async isAvailable(): Promise<boolean> {
    return this.nativeBackend !== null;
  }

  public async loadModel(model: ModelArtifact, plan?: InferenceExecutionPlan): Promise<void> {
    if (model.format !== 'onnx') {
      throw new ProviderAdapterError(
        `OnnxAdapter format mismatch: expected 'onnx' format, received '${model.format}'.`,
        this.providerType,
        'GENERATION_FAILED',
      );
    }

    validateSha256Hex(model.sha256, this.providerType);

    if (!this.nativeBackend) {
      throw new ProviderAdapterError(
        'OnnxAdapter: autoregressive ONNX generative runtime is unavailable.',
        this.providerType,
        'NATIVE_ENGINE_UNAVAILABLE',
      );
    }

    if (this.nativeBackend.loadModel) {
      await this.nativeBackend.loadModel(model, plan);
    }

    this.loadedModel = model;
    this.activePlan = plan ?? null;
    this.activeModels.add(model.modelId);
  }

  public async unloadModel(modelId: string): Promise<void> {
    if (this.nativeBackend?.unloadModel) {
      await this.nativeBackend.unloadModel(modelId);
    }
    this.activeModels.delete(modelId);
    if (this.loadedModel?.modelId === modelId) {
      this.loadedModel = null;
      this.activePlan = null;
    }
  }

  public async shutdown(): Promise<void> {
    if (this.nativeBackend?.shutdown) {
      await this.nativeBackend.shutdown();
    }
    this.activeModels.clear();
    this.loadedModel = null;
    this.activePlan = null;
  }

  public async *generateStream(
    request: InferenceRequest,
    signal?: AbortSignal,
  ): AsyncIterable<InferenceStreamChunk> {
    if (!this.nativeBackend) {
      throw new ProviderAdapterError(
        `Native ONNX autoregressive generation engine is unavailable for request '${request.requestId}'.`,
        this.providerType,
        'NATIVE_ENGINE_UNAVAILABLE',
      );
    }

    yield* this.nativeBackend.execute(
      request,
      this.loadedModel,
      request.executionPlan ?? this.activePlan,
      signal,
    );
  }

  public async getHealth(): Promise<ProviderHealth> {
    return {
      ready: this.nativeBackend !== null,
      providerType: this.providerType,
      activeModels: Array.from(this.activeModels),
    };
  }
}

// ============================================================
// CPU Fallback Adapter (Real CPU Native GGUF Execution, gpuLayers = 0)
// ============================================================

export class CpuFallbackAdapter implements ILocalModelProvider {
  public readonly providerType: ProviderType = 'cpu_fallback';
  private readonly activeModels = new Set<string>();
  private nativeBackend: INativeEngineBackend | null;
  private loadedModel: ModelArtifact | null = null;
  private activePlan: InferenceExecutionPlan | null = null;

  constructor(customBackend?: INativeEngineBackend | null) {
    this.nativeBackend =
      customBackend === undefined ? new NodeLlamaCppBackend({ forceCpu: true }) : customBackend;
  }

  public get descriptor(): NativeEngineDescriptor {
    return {
      engine: 'cpu_fallback',
      modelFormat: 'gguf',
      backend: 'cpu',
      status: this.nativeBackend ? 'FALLBACK' : 'UNAVAILABLE',
      supportsLayerOffloading: false,
      details: this.nativeBackend
        ? 'Real CPU native GGUF execution boundary (gpuLayers=0)'
        : 'CPU native GGUF execution engine unavailable',
    };
  }

  public setNativeBackend(backend: INativeEngineBackend | null): void {
    this.nativeBackend = backend;
  }

  public async getNativeCapability(): Promise<NativeEngineDescriptor> {
    return this.descriptor;
  }

  public async isAvailable(): Promise<boolean> {
    return this.nativeBackend !== null;
  }

  public async loadModel(model: ModelArtifact, plan?: InferenceExecutionPlan): Promise<void> {
    if (model.format !== 'gguf') {
      throw new ProviderAdapterError(
        `CpuFallbackAdapter format mismatch: expected 'gguf' format, received '${model.format}'.`,
        this.providerType,
        'GENERATION_FAILED',
      );
    }

    validateSha256Hex(model.sha256, this.providerType);

    if (!this.nativeBackend) {
      throw new ProviderAdapterError(
        'CpuFallbackAdapter: native CPU GGUF engine is unavailable.',
        this.providerType,
        'NATIVE_ENGINE_UNAVAILABLE',
      );
    }

    if (this.nativeBackend.loadModel) {
      await this.nativeBackend.loadModel(model, plan);
    }

    this.loadedModel = model;
    this.activePlan = plan ?? null;
    this.activeModels.add(model.modelId);
  }

  public async unloadModel(modelId: string): Promise<void> {
    if (this.nativeBackend?.unloadModel) {
      await this.nativeBackend.unloadModel(modelId);
    }
    this.activeModels.delete(modelId);
    if (this.loadedModel?.modelId === modelId) {
      this.loadedModel = null;
      this.activePlan = null;
    }
  }

  public async shutdown(): Promise<void> {
    if (this.nativeBackend?.shutdown) {
      await this.nativeBackend.shutdown();
    }
    this.activeModels.clear();
    this.loadedModel = null;
    this.activePlan = null;
  }

  public async *generateStream(
    request: InferenceRequest,
    signal?: AbortSignal,
  ): AsyncIterable<InferenceStreamChunk> {
    if (!this.nativeBackend) {
      throw new ProviderAdapterError(
        `CPU native GGUF execution engine is unavailable for request '${request.requestId}'.`,
        this.providerType,
        'NATIVE_ENGINE_UNAVAILABLE',
      );
    }

    yield* this.nativeBackend.execute(
      request,
      this.loadedModel,
      request.executionPlan ?? this.activePlan,
      signal,
    );
  }

  public async getHealth(): Promise<ProviderHealth> {
    return {
      ready: this.nativeBackend !== null,
      providerType: this.providerType,
      activeModels: Array.from(this.activeModels),
    };
  }
}

// ============================================================
// Provider Adapter Factory
// ============================================================

export class ProviderAdapterFactory {
  private readonly adapters = new Map<ProviderType, ILocalModelProvider>();

  constructor() {
    this.adapters.set('ollama', new OllamaAdapter());
    this.adapters.set('llamacpp', new LlamaCppAdapter());
    this.adapters.set('lmstudio', new LmStudioAdapter());
    this.adapters.set('onnx', new OnnxAdapter());
    this.adapters.set('cpu_fallback', new CpuFallbackAdapter());
  }

  public getAdapter(providerType: ProviderType): ILocalModelProvider {
    const adapter = this.adapters.get(providerType);
    if (!adapter) {
      throw new ProviderAdapterError(
        `Unsupported model provider type '${providerType}'.`,
        providerType,
        'GENERATION_FAILED',
      );
    }
    return adapter;
  }

  public getNativeAdapter(
    providerType: 'llamacpp' | 'onnx' | 'cpu_fallback',
  ): LlamaCppAdapter | OnnxAdapter | CpuFallbackAdapter {
    const adapter = this.adapters.get(providerType);
    if (!adapter) {
      throw new ProviderAdapterError(
        `Unsupported native model provider type '${providerType}'.`,
        providerType,
        'GENERATION_FAILED',
      );
    }
    return adapter as LlamaCppAdapter | OnnxAdapter | CpuFallbackAdapter;
  }

  public registerCustomAdapter(providerType: ProviderType, adapter: ILocalModelProvider): void {
    this.adapters.set(providerType, adapter);
  }

  public async shutdown(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      const maybeShutdown = adapter as ILocalModelProvider & { shutdown?: () => Promise<void> };
      if (typeof maybeShutdown.shutdown === 'function') {
        await maybeShutdown.shutdown();
      }
    }
  }
}
