import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  CpuFallbackAdapter,
  INativeEngineBackend,
  LlamaCppAdapter,
  OllamaAdapter,
  OnnxAdapter,
  ProviderAdapterFactory,
  validateLoopbackEndpoint,
} from '../src/runtimes/local-ai/provider-adapters.js';
import { InferenceRequest, ModelArtifact } from '../src/runtimes/local-ai/types.js';

describe('Task 03T — Provider Adapters & SSRF Security Unit Tests', () => {
  it('PA-01: validateLoopbackEndpoint accepts 127.0.0.1 and localhost', () => {
    assert.doesNotThrow(() => validateLoopbackEndpoint('http://127.0.0.1:11434'));
    assert.doesNotThrow(() => validateLoopbackEndpoint('http://localhost:8080'));
  });

  it('PA-02: validateLoopbackEndpoint rejects non-loopback URLs and embedded credentials (SSRF security guard)', () => {
    assert.throws(
      () => validateLoopbackEndpoint('http://evil.com:11434'),
      /SSRF Security Violation/i,
    );
    assert.throws(
      () => validateLoopbackEndpoint('http://192.168.1.50:8080'),
      /SSRF Security Violation/i,
    );
    assert.throws(
      () => validateLoopbackEndpoint('http://user:pass@127.0.0.1:11434'),
      /SSRF Security Violation/i,
    );
  });

  it('PA-03: OllamaAdapter streams real loopback NDJSON chunks and fails closed when offline', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '0.5.0' }));
        return;
      }
      if (req.url === '/api/generate' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ response: 'Hello ', done: false }) + '\n');
        res.write(JSON.stringify({ response: 'world', done: false }) + '\n');
        res.end(JSON.stringify({ response: '', done: true, done_reason: 'stop' }) + '\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const adapter = new OllamaAdapter(`http://127.0.0.1:${port}`);
      assert.equal(await adapter.isAvailable(), true);

      const req: InferenceRequest = {
        requestId: 'req-ollama-1',
        modelId: 'llama3',
        provider: 'ollama',
        prompt: 'Hello Ollama',
        tenantId: 'tenant-1',
        deviceId: 'device-1',
        callerId: 'caller-1',
        correlationId: 'corr-1',
      };

      const chunks = [];
      for await (const chunk of adapter.generateStream(req)) {
        chunks.push(chunk);
      }

      assert.ok(chunks.length >= 2);
      assert.equal(chunks.map((c) => c.text).join(''), 'Hello world');
      assert.equal(chunks[chunks.length - 1]!.isFinal, true);
      assert.equal(chunks[chunks.length - 1]!.finishReason, 'stop');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // After server stops, OllamaAdapter must report offline and throw PROVIDER_OFFLINE
    const offlineAdapter = new OllamaAdapter(`http://127.0.0.1:${port}`);
    assert.equal(await offlineAdapter.isAvailable(), false);
    await assert.rejects(async () => {
      for await (const _chunk of offlineAdapter.generateStream({
        requestId: 'req-ollama-offline',
        modelId: 'llama3',
        provider: 'ollama',
        prompt: 'Hello',
        tenantId: 'tenant-1',
        deviceId: 'device-1',
        callerId: 'caller-1',
        correlationId: 'corr-1',
      })) {
        // should fail
      }
    }, /PROVIDER_OFFLINE|offline/i);
  });

  it('PA-04: CpuFallbackAdapter delegates to native CPU backend and fails closed when unavailable', async () => {
    const mockBackend: INativeEngineBackend = {
      async *execute(request) {
        yield {
          requestId: request.requestId,
          chunkIndex: 0,
          text: 'Real CPU token',
          tokenCount: 3,
          isFinal: false,
          redacted: false,
        };
        yield {
          requestId: request.requestId,
          chunkIndex: 1,
          text: '',
          tokenCount: 0,
          isFinal: true,
          finishReason: 'stop',
          redacted: false,
        };
      },
    };

    const adapter = new CpuFallbackAdapter(mockBackend);
    const model: ModelArtifact = {
      modelId: 'phi-3-mini',
      name: 'Phi-3 Mini',
      provider: 'cpu_fallback',
      sha256: crypto.createHash('sha256').update('test').digest('hex'),
      fileSizeBytes: 1024,
      format: 'gguf',
      quantization: 'Q4_K_M',
      contextWindowTokens: 2048,
      storagePath: '/tmp/phi-3-mini.gguf',
      state: 'Installed',
    };
    await adapter.loadModel(model);

    const req: InferenceRequest = {
      requestId: 'req-cpu-1',
      modelId: 'phi-3-mini',
      provider: 'cpu_fallback',
      prompt: 'Summarize context',
      tenantId: 'tenant-1',
      deviceId: 'device-1',
      callerId: 'caller-1',
      correlationId: 'corr-1',
    };

    const chunks = [];
    for await (const chunk of adapter.generateStream(req)) {
      chunks.push(chunk);
    }
    assert.equal(chunks.map((c) => c.text).join(''), 'Real CPU token');

    // Unavailable native backend must fail closed (no synthetic text)
    const unavailableCpu = new CpuFallbackAdapter(null);
    await assert.rejects(() => unavailableCpu.loadModel(model), /unavailable/i);

    const unavailableLlama = new LlamaCppAdapter('http://127.0.0.1:8080', null);
    assert.equal(await unavailableLlama.isAvailable(), false);

    const onnx = new OnnxAdapter();
    assert.equal(await onnx.isAvailable(), false);
    await assert.rejects(async () => {
      for await (const _chunk of onnx.generateStream({ ...req, provider: 'onnx' })) {
        // should fail closed
      }
    }, /unavailable/i);
  });

  it('PA-05: ProviderAdapterFactory retrieves adapter and throws for unknown provider', () => {
    const factory = new ProviderAdapterFactory();
    const adapter = factory.getAdapter('ollama');
    assert.equal(adapter.providerType, 'ollama');

    assert.throws(
      () => factory.getAdapter('unknown_provider' as never),
      /Unsupported model provider type/i,
    );
  });
});
