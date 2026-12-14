import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ExecutionLeaseHeader, NativeInferenceEvidenceSchema } from '@nexusos/contracts';
import { computeLeaseSignature } from '@nexusos/backend';
import { ExecutionLeaseBoundary } from '../src/permissions/lease-boundary.js';
import { HardwareDetector } from '../src/runtimes/local-ai/hardware-detector.js';
import { ModelRuntimeManager } from '../src/runtimes/local-ai/model-runtime-manager.js';
import { NodeLlamaCppBackend } from '../src/runtimes/local-ai/native-llama-engine.js';
import {
  CpuFallbackAdapter,
  INativeEngineBackend,
  LlamaCppAdapter,
  LmStudioAdapter,
  ProviderAdapterFactory,
} from '../src/runtimes/local-ai/provider-adapters.js';
import { ResourceGovernor } from '../src/runtimes/local-ai/resource-governor.js';
import { LocalAiRuntime } from '../src/runtimes/local-ai/runtime.js';
import {
  HardwareProfile,
  InferenceRequest,
  ModelArtifact,
} from '../src/runtimes/local-ai/types.js';
import { VramOffloader } from '../src/runtimes/local-ai/vram-offloader.js';

const TEST_HMAC = 'local-ai-conformance-secret-key-32b!';

class AllowAllPolicy {
  async evaluate(req: any) {
    return {
      decisionId: crypto.randomUUID(),
      effect: 'ALLOW',
      allowed: true,
      policyVersion: '1.0.0',
      policyHash: 'conformance-hash',
      reason: 'Allowed',
      evaluatedAt: new Date().toISOString(),
      requestId: req.context?.requestId,
      correlationId: req.context?.correlationId,
    };
  }
  getSnapshot() {
    return {
      policyVersion: '1.0.0',
      policyHash: 'conformance-hash',
      createdAt: new Date().toISOString(),
      rules: [],
    };
  }
}

function makeSignedLease(overrides: Partial<ExecutionLeaseHeader> = {}): ExecutionLeaseHeader {
  const lease: ExecutionLeaseHeader = {
    lease_id: crypto.randomUUID(),
    task_id: crypto.randomUUID(),
    tenant_id: '11111111-1111-4111-8111-111111111111',
    agent_id: '22222222-2222-4222-8222-222222222222',
    issued_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    scopes: ['ai:inference', 'ai:write'],
    nonce: crypto.randomUUID(),
    signature: '',
    ...overrides,
  };
  lease.signature = computeLeaseSignature(lease, TEST_HMAC);
  return lease;
}

describe('Task 061/Prompt 5 — Native GGUF Conformance, Governance & Security Suite', () => {
  let tmpDir: string;
  let leaseBoundary: ExecutionLeaseBoundary;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-061-conf-'));
    leaseBoundary = new ExecutionLeaseBoundary(new AllowAllPolicy() as any, TEST_HMAC);
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('rejects missing ExecutionLeaseHeader on both executeInference and executeInferenceDirect (061-SEC-01)', async () => {
    const mrm = new ModelRuntimeManager(leaseBoundary, tmpDir);
    await mrm.initialize();

    const unauthReq: InferenceRequest = {
      requestId: crypto.randomUUID(),
      modelId: 'phi-3-mini',
      provider: 'llamacpp',
      prompt: 'unauthenticated attempt',
      tenantId: '11111111-1111-4111-8111-111111111111',
      deviceId: 'dev-1',
      callerId: 'caller-1',
      correlationId: crypto.randomUUID(),
    };

    await assert.rejects(async () => {
      for await (const _chunk of mrm.executeInference(unauthReq)) {
        // should fail closed
      }
    }, /missing required ExecutionLeaseHeader/i);

    await assert.rejects(
      () => mrm.executeInferenceDirect(unauthReq),
      /missing required ExecutionLeaseHeader/i,
    );

    await mrm.shutdown();
  });

  it('rejects inference when on-disk GGUF weights were tampered after registration (061-SEC-06)', async () => {
    const detector = new HardwareDetector();
    detector.getProfile = async () => ({
      cpuArch: 'x64',
      cpuCores: 8,
      totalRamBytes: 16 * 1024 * 1024 * 1024,
      freeRamBytes: 12 * 1024 * 1024 * 1024,
      gpuAdapters: [],
      hasNpu: false,
      thermalState: 'normal',
      sampledAt: Date.now(),
    });

    let nativeCalled = false;
    const mockBackend: INativeEngineBackend = {
      async *execute(req) {
        nativeCalled = true;
        yield {
          requestId: req.requestId,
          chunkIndex: 0,
          text: 'should-not-run',
          tokenCount: 1,
          isFinal: true,
          finishReason: 'stop',
          redacted: false,
        };
      },
    };

    const adapterFactory = new ProviderAdapterFactory();
    adapterFactory.registerCustomAdapter('cpu_fallback', new CpuFallbackAdapter(mockBackend));
    adapterFactory.registerCustomAdapter(
      'llamacpp',
      new LlamaCppAdapter('http://127.0.0.1:8080', mockBackend),
    );

    const mrm = new ModelRuntimeManager(
      leaseBoundary,
      tmpDir,
      detector,
      undefined,
      undefined,
      adapterFactory,
    );
    await mrm.initialize();

    const originalWeights = Buffer.from('VERIFIED_GGUF_WEIGHTS', 'utf8');
    const expectedSha = crypto.createHash('sha256').update(originalWeights).digest('hex');
    const modelPath = path.join(tmpDir, 'models', 'tamper-test.gguf');
    fs.writeFileSync(modelPath, originalWeights);

    mrm.modelCacheManager['catalog'].set('tamper-test', {
      modelId: 'tamper-test',
      name: 'Tamper Test',
      provider: 'llamacpp',
      sha256: expectedSha,
      fileSizeBytes: originalWeights.length,
      format: 'gguf',
      quantization: 'Q4_K_M',
      contextWindowTokens: 2048,
      storagePath: modelPath,
      state: 'Installed',
    });

    // Tamper weights on disk after catalog registration
    fs.writeFileSync(modelPath, Buffer.from('CORRUPTED_MALICIOUS_BYTES', 'utf8'));

    const lease = makeSignedLease();
    await assert.rejects(
      () =>
        mrm.executeInferenceDirect({
          requestId: crypto.randomUUID(),
          modelId: 'tamper-test',
          provider: 'cpu_fallback',
          prompt: 'hello',
          tenantId: lease.tenant_id,
          deviceId: 'dev-1',
          callerId: 'caller-1',
          correlationId: crypto.randomUUID(),
          leaseHeader: lease,
        }),
      /SHA-256 mismatch/i,
    );

    assert.equal(nativeCalled, false, 'Tampered weights must never reach the native loader');
    assert.equal(mrm.getModelState('tamper-test'), 'Quarantined');
    await mrm.shutdown();
  });

  it('enforces insufficient free memory headroom despite sufficient total capacity', async () => {
    const busyHardware: HardwareProfile = {
      cpuArch: 'x64',
      cpuCores: 8,
      totalRamBytes: 16 * 1024 * 1024 * 1024, // 16 GB total (70% = 11.2 GB)
      freeRamBytes: 256 * 1024 * 1024, // Only 256 MB actually free!
      gpuAdapters: [],
      hasNpu: false,
      thermalState: 'normal',
      sampledAt: Date.now(),
    };

    const plan = VramOffloader.planLayerOffload(
      busyHardware,
      { modelId: 'm1', fileSizeBytes: 512 * 1024 * 1024, format: 'gguf' },
      { allowCpuFallback: true },
    );
    assert.equal(plan.status, 'FAILED');

    const governor = new ResourceGovernor();
    const lease = makeSignedLease();
    await assert.rejects(
      () =>
        governor.reserve(
          {
            requestId: crypto.randomUUID(),
            modelId: 'm1',
            provider: 'cpu_fallback',
            prompt: 'test',
            tenantId: lease.tenant_id,
            deviceId: 'dev-1',
            callerId: 'caller-1',
            correlationId: crypto.randomUUID(),
            hardwareBudget: { maxRamBytes: 512 * 1024 * 1024, allowCpuFallback: true },
          },
          busyHardware,
        ),
      /available free RAM headroom/i,
    );
  });

  it('enforces inference timeout and releases resource reservations cleanly', async () => {
    const detector = new HardwareDetector();
    detector.getProfile = async () => ({
      cpuArch: 'x64',
      cpuCores: 8,
      totalRamBytes: 16 * 1024 * 1024 * 1024,
      freeRamBytes: 12 * 1024 * 1024 * 1024,
      gpuAdapters: [],
      hasNpu: false,
      thermalState: 'normal',
      sampledAt: Date.now(),
    });

    const slowBackend: INativeEngineBackend = {
      async *execute(req, _m, _p, signal) {
        yield {
          requestId: req.requestId,
          chunkIndex: 0,
          text: 'first ',
          tokenCount: 1,
          isFinal: false,
          redacted: false,
        };
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 5000);
          signal?.addEventListener('abort', () => {
            clearTimeout(t);
            resolve();
          });
        });
        yield {
          requestId: req.requestId,
          chunkIndex: 1,
          text: 'late',
          tokenCount: 1,
          isFinal: true,
          finishReason: 'stop',
          redacted: false,
        };
      },
    };

    const adapterFactory = new ProviderAdapterFactory();
    adapterFactory.registerCustomAdapter('cpu_fallback', new CpuFallbackAdapter(slowBackend));

    const governor = new ResourceGovernor();
    const mrm = new ModelRuntimeManager(
      leaseBoundary,
      tmpDir,
      detector,
      governor,
      undefined,
      adapterFactory,
      undefined,
      undefined,
      100, // 100ms timeout for deterministic test
    );
    await mrm.initialize();

    const w = Buffer.from('TIMEOUT_TEST_WEIGHTS', 'utf8');
    const sha = crypto.createHash('sha256').update(w).digest('hex');
    const modelPath = path.join(tmpDir, 'models', 'slow-model.gguf');
    fs.writeFileSync(modelPath, w);
    mrm.modelCacheManager['catalog'].set('slow-model', {
      modelId: 'slow-model',
      name: 'Slow Model',
      provider: 'cpu_fallback',
      sha256: sha,
      fileSizeBytes: w.length,
      format: 'gguf',
      quantization: 'Q4_K_M',
      contextWindowTokens: 2048,
      storagePath: modelPath,
      state: 'Installed',
    });

    const lease = makeSignedLease();
    await assert.rejects(
      () =>
        mrm.executeInferenceDirect({
          requestId: crypto.randomUUID(),
          modelId: 'slow-model',
          provider: 'cpu_fallback',
          prompt: 'timeout test',
          tenantId: lease.tenant_id,
          deviceId: 'dev-1',
          callerId: 'caller-1',
          correlationId: crypto.randomUUID(),
          leaseHeader: lease,
        }),
      /timed out/i,
    );

    // Reservation must be released after timeout
    assert.equal(governor.getStats().activeConcurrentCount, 0);
    await mrm.shutdown();
  });

  it('produces schema-valid NativeInferenceEvidence and passes gpuLayers from InferenceExecutionPlan', async () => {
    const detector = new HardwareDetector();
    detector.getProfile = async () => ({
      cpuArch: 'x64',
      cpuCores: 8,
      totalRamBytes: 16 * 1024 * 1024 * 1024,
      freeRamBytes: 12 * 1024 * 1024 * 1024,
      gpuAdapters: [
        {
          name: 'Mock RTX',
          vramBytes: 8 * 1024 * 1024 * 1024,
          freeVramBytes: 8 * 1024 * 1024 * 1024,
        },
      ],
      hasNpu: false,
      thermalState: 'normal',
      sampledAt: Date.now(),
    });

    let observedGpuLayers: number | undefined;
    const planCapturingBackend: INativeEngineBackend = {
      async loadModel(_model, plan) {
        observedGpuLayers = plan?.placement.gpuLayers;
        return { backend: 'cuda' };
      },
      async *execute(req) {
        yield {
          requestId: req.requestId,
          chunkIndex: 0,
          text: 'Verified native output',
          tokenCount: 3,
          isFinal: true,
          finishReason: 'stop',
          redacted: false,
        };
      },
    };

    const adapterFactory = new ProviderAdapterFactory();
    adapterFactory.registerCustomAdapter(
      'llamacpp',
      new LlamaCppAdapter('http://127.0.0.1:8080', planCapturingBackend),
    );
    const mrm = new ModelRuntimeManager(
      leaseBoundary,
      tmpDir,
      detector,
      undefined,
      undefined,
      adapterFactory,
    );
    const runtime = new LocalAiRuntime(leaseBoundary, mrm, tmpDir);
    await runtime.initialize();

    const w = Buffer.from('EVIDENCE_GGUF', 'utf8');
    const sha = crypto.createHash('sha256').update(w).digest('hex');
    const modelPath = path.join(tmpDir, 'models', 'evidence-model.gguf');
    fs.writeFileSync(modelPath, w);
    mrm.modelCacheManager['catalog'].set('evidence-model', {
      modelId: 'evidence-model',
      name: 'Evidence Model',
      provider: 'llamacpp',
      sha256: sha,
      fileSizeBytes: w.length,
      format: 'gguf',
      quantization: 'Q4_K_M',
      contextWindowTokens: 2048,
      storagePath: modelPath,
      state: 'Installed',
    });

    const lease = makeSignedLease();
    const res = await runtime.execute({
      action: 'generate',
      modelId: 'evidence-model',
      provider: 'llamacpp',
      prompt: 'Sensitive prompt should not appear in digest',
      leaseHeader: lease,
      taskId: lease.task_id,
      leaseId: lease.lease_id,
      tenantId: lease.tenant_id,
    } as any);

    assert.equal(res.success, true);
    assert.ok(typeof observedGpuLayers === 'number' && observedGpuLayers > 0);
    const parsedEvidence = NativeInferenceEvidenceSchema.parse(res.evidence?.nativeEvidence);
    assert.equal(parsedEvidence.modelId, 'evidence-model');
    assert.equal(parsedEvidence.engine, 'llamacpp');
    assert.equal(JSON.stringify(parsedEvidence).includes('Sensitive prompt'), false);

    await runtime.shutdown();
  });

  it('LmStudioAdapter streams loopback SSE completions and fails closed when offline', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'local-model' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'LM ' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Studio' }, finish_reason: null }] })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const adapter = new LmStudioAdapter(`http://127.0.0.1:${port}`);
      assert.equal(await adapter.isAvailable(), true);
      const chunks = [];
      for await (const chunk of adapter.generateStream({
        requestId: crypto.randomUUID(),
        modelId: 'local-model',
        provider: 'lmstudio',
        prompt: 'Hi',
        tenantId: '11111111-1111-4111-8111-111111111111',
        deviceId: 'dev-1',
        callerId: 'caller-1',
        correlationId: crypto.randomUUID(),
      })) {
        chunks.push(chunk);
      }
      assert.equal(chunks.map((c) => c.text).join(''), 'LM Studio');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const offline = new LmStudioAdapter(`http://127.0.0.1:${port}`);
    assert.equal(await offline.isAvailable(), false);
    await assert.rejects(async () => {
      for await (const _chunk of offline.generateStream({
        requestId: crypto.randomUUID(),
        modelId: 'local-model',
        provider: 'lmstudio',
        prompt: 'Hi',
        tenantId: '11111111-1111-4111-8111-111111111111',
        deviceId: 'dev-1',
        callerId: 'caller-1',
        correlationId: crypto.randomUUID(),
      })) {
        // should fail closed
      }
    }, /PROVIDER_OFFLINE|offline/i);
  });

  it('NodeLlamaCppBackend rejects non-GGUF formats and missing files honestly', async () => {
    const backend = new NodeLlamaCppBackend({ forceCpu: true });
    const badFormat: ModelArtifact = {
      modelId: 'bad-fmt',
      name: 'Bad',
      provider: 'llamacpp',
      sha256: 'a'.repeat(64),
      fileSizeBytes: 100,
      format: 'onnx',
      quantization: 'INT8',
      contextWindowTokens: 2048,
      storagePath: path.join(tmpDir, 'bad.onnx'),
      state: 'Installed',
    };
    await assert.rejects(() => backend.loadModel(badFormat), /only supports 'gguf'/i);

    const missingFile: ModelArtifact = {
      ...badFormat,
      modelId: 'missing-gguf',
      format: 'gguf',
      storagePath: path.join(tmpDir, 'missing.gguf'),
    };
    await assert.rejects(() => backend.loadModel(missingFile), /not found/i);
    await backend.shutdown();
  });
});
