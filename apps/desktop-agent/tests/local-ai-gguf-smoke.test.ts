import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionLeaseHeader, NativeInferenceEvidenceSchema } from '@nexusos/contracts';
import { computeLeaseSignature } from '@nexusos/backend';
import { ExecutionLeaseBoundary } from '../src/permissions/lease-boundary.js';
import { HardwareDetector } from '../src/runtimes/local-ai/hardware-detector.js';
import { ModelRuntimeManager } from '../src/runtimes/local-ai/model-runtime-manager.js';
import { inspectGgufMetadata } from '../src/runtimes/local-ai/native-llama-engine.js';
import { LocalAiRuntime } from '../src/runtimes/local-ai/runtime.js';

const TEST_HMAC = 'local-ai-smoke-secret-key-32bytes!';

class AllowAllPolicy {
  async evaluate(req: any) {
    return {
      decisionId: crypto.randomUUID(),
      effect: 'ALLOW',
      allowed: true,
      policyVersion: '1.0.0',
      policyHash: 'smoke-hash',
      reason: 'Allowed',
      evaluatedAt: new Date().toISOString(),
      requestId: req.context?.requestId,
      correlationId: req.context?.correlationId,
    };
  }
  getSnapshot() {
    return {
      policyVersion: '1.0.0',
      policyHash: 'smoke-hash',
      createdAt: new Date().toISOString(),
      rules: [],
    };
  }
}

describe('Task 061/Prompt 5 — Real Native GGUF Model Smoke Test', () => {
  const ggufPath = process.env.NEXUSOS_TEST_GGUF_PATH;

  it(
    'loads real GGUF weights via node-llama-cpp, executes CPU inference, produces validated NativeInferenceEvidence, and shuts down cleanly',
    { skip: !ggufPath || !fs.existsSync(ggufPath) ? 'NEXUSOS_TEST_GGUF_PATH not set' : false },
    async () => {
      assert.ok(ggufPath && fs.existsSync(ggufPath));
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-real-gguf-smoke-'));
      try {
        const modelsDir = path.join(tmpDir, 'models');
        fs.mkdirSync(modelsDir, { recursive: true });
        const stagedTarget = path.join(modelsDir, path.basename(ggufPath));
        fs.copyFileSync(ggufPath, stagedTarget);

        const fileStat = fs.statSync(stagedTarget);
        const sha256 = await new Promise<string>((resolve, reject) => {
          const hash = crypto.createHash('sha256');
          const stream = fs.createReadStream(stagedTarget);
          stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
          stream.on('end', () => resolve(hash.digest('hex')));
          stream.on('error', reject);
        });

        const ggufMeta = await inspectGgufMetadata(stagedTarget);
        assert.ok(ggufMeta.architecture, 'Expected GGUF architecture metadata');
        assert.ok(ggufMeta.totalLayers && ggufMeta.totalLayers > 0, 'Expected GGUF layer count');

        const leaseBoundary = new ExecutionLeaseBoundary(new AllowAllPolicy() as any, TEST_HMAC);
        const detector = new HardwareDetector();
        detector.getProfile = async () => ({
          cpuArch: os.arch(),
          cpuCores: os.cpus().length || 2,
          totalRamBytes: os.totalmem(),
          freeRamBytes: Math.max(os.freemem(), 2 * 1024 * 1024 * 1024),
          gpuAdapters: [], // Force CPU quantized execution path
          hasNpu: false,
          thermalState: 'normal',
          sampledAt: Date.now(),
        });

        const mrm = new ModelRuntimeManager(leaseBoundary, tmpDir, detector);
        const runtime = new LocalAiRuntime(leaseBoundary, mrm, tmpDir);
        await runtime.initialize();

        mrm.modelCacheManager['catalog'].set('smoke-gguf-model', {
          modelId: 'smoke-gguf-model',
          name: 'Smoke GGUF Model',
          provider: 'cpu_fallback',
          sha256,
          fileSizeBytes: fileStat.size,
          format: 'gguf',
          quantization: 'Q4_K_M',
          contextWindowTokens: Math.min(ggufMeta.contextLength ?? 2048, 2048),
          storagePath: stagedTarget,
          state: 'Installed',
        });

        const lease: ExecutionLeaseHeader = {
          lease_id: crypto.randomUUID(),
          task_id: crypto.randomUUID(),
          tenant_id: '11111111-1111-4111-8111-111111111111',
          agent_id: '22222222-2222-4222-8222-222222222222',
          issued_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 120_000).toISOString(),
          scopes: ['ai:inference', 'ai:write'],
          nonce: crypto.randomUUID(),
          signature: '',
        };
        lease.signature = computeLeaseSignature(lease, TEST_HMAC);

        const result = await runtime.execute({
          action: 'generate',
          modelId: 'smoke-gguf-model',
          provider: 'cpu_fallback',
          prompt: 'Reply with a single short greeting word.',
          maxTokens: 16,
          temperature: 0,
          leaseHeader: lease,
          taskId: lease.task_id,
          leaseId: lease.lease_id,
          tenantId: lease.tenant_id,
        } as any);

        assert.equal(result.success, true, `Smoke inference failed: ${result.error}`);
        assert.ok(typeof result.output === 'string' && result.output.trim().length > 0);
        assert.equal(result.metadata?.cpuFallback, true);
        assert.equal(result.metadata?.executionPlan?.placement.totalLayers, ggufMeta.totalLayers);
        assert.equal(result.metadata?.executionPlan?.placement.gpuLayers, 0);

        const parsedEvidence = NativeInferenceEvidenceSchema.parse(result.evidence?.nativeEvidence);
        assert.equal(parsedEvidence.modelId, 'smoke-gguf-model');
        assert.ok(parsedEvidence.tokensGenerated > 0);

        await runtime.shutdown();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
