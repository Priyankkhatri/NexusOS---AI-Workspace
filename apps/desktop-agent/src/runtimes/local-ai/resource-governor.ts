import crypto from 'node:crypto';
import { InferenceExecutionPlan } from '@nexusos/contracts';
import { VramOffloader } from './vram-offloader.js';
import {
  HardwareProfile,
  InferenceRequest,
  ResourceReservation,
  MAX_CONCURRENT_INFERENCES,
  MAX_RAM_PERCENT,
  MAX_VRAM_PERCENT,
  ModelArtifact,
} from './types.js';

export class ResourceGovernorError extends Error {
  constructor(
    message: string,
    public readonly code: 'MODEL_ADMISSION_DENIED' | 'RESOURCE_EXHAUSTED' | 'INVALID_STATE',
  ) {
    super(message);
    this.name = 'ResourceGovernorError';
  }
}

export class ResourceGovernor {
  private activeReservations = new Map<string, ResourceReservation>();
  private activeConcurrentCount = 0;
  private reservedRamBytes = 0;
  private reservedVramBytes = 0;

  constructor(
    private readonly maxConcurrent = MAX_CONCURRENT_INFERENCES,
    private readonly maxRamPercent = MAX_RAM_PERCENT,
    private readonly maxVramPercent = MAX_VRAM_PERCENT,
  ) {}

  /**
   * Evaluates hardware capacity and reserves resources for an inference request.
   * Throws ResourceGovernorError if capacity is insufficient or limits are exceeded.
   */
  public async reserve(
    request: InferenceRequest,
    hardware: HardwareProfile,
    model?: ModelArtifact,
  ): Promise<ResourceReservation> {
    // 1. Check max concurrent inference limit & hardware profile sanity
    if (this.activeConcurrentCount >= this.maxConcurrent) {
      throw new ResourceGovernorError(
        `Inference request '${request.requestId}' rejected: maximum concurrent inference limit of ${this.maxConcurrent} reached.`,
        'RESOURCE_EXHAUSTED',
      );
    }

    if (
      !hardware ||
      !Number.isFinite(hardware.totalRamBytes) ||
      hardware.totalRamBytes <= 0 ||
      !Number.isFinite(hardware.freeRamBytes) ||
      hardware.freeRamBytes < 0
    ) {
      throw new ResourceGovernorError(
        `Inference request '${request.requestId}' rejected: invalid hardware RAM measurements.`,
        'MODEL_ADMISSION_DENIED',
      );
    }

    // 2. Estimate required RAM and VRAM (respecting hardwareBudget overrides if provided)
    const budget = request.hardwareBudget;
    const requestedRam =
      budget?.maxRamBytes ??
      ((budget as any)?.maxRamMb ? (budget as any).maxRamMb * 1024 * 1024 : undefined);
    const requestedVram =
      budget?.maxVramBytes ??
      ((budget as any)?.maxVramMb ? (budget as any).maxVramMb * 1024 * 1024 : undefined);

    const requiredRam =
      requestedRam ?? (model?.fileSizeBytes ? Math.ceil(model.fileSizeBytes * 1.1) : 1073741824);
    const requiredVram =
      requestedVram ??
      (hardware.gpuAdapters.length > 0
        ? model?.fileSizeBytes
          ? Math.ceil(model.fileSizeBytes * 0.9)
          : 1073741824
        : 0);

    // 3. Validate against physical system limits AND actual available free memory
    const maxAllowedRam = Math.floor(hardware.totalRamBytes * this.maxRamPercent);
    const clampedFreeRam = Math.min(hardware.totalRamBytes, Math.floor(hardware.freeRamBytes));
    const effectiveRamCap = Math.min(maxAllowedRam, clampedFreeRam);
    if (this.reservedRamBytes + requiredRam > effectiveRamCap) {
      const reasonDetail =
        this.reservedRamBytes + requiredRam > maxAllowedRam
          ? `exceeds safety ceiling of ${maxAllowedRam} bytes (70% system RAM)`
          : `exceeds available free RAM headroom of ${clampedFreeRam} bytes`;
      throw new ResourceGovernorError(
        `Inference request '${request.requestId}' rejected: RAM requirement (${requiredRam} bytes) ${reasonDetail}. Currently reserved: ${this.reservedRamBytes} bytes.`,
        'MODEL_ADMISSION_DENIED',
      );
    }

    let isCpuFallback = false;
    let fallbackReason: string | undefined;
    let allocatedVram = requiredVram;

    if (hardware.gpuAdapters.length > 0) {
      const primaryGpu = hardware.gpuAdapters[0];
      if (
        !Number.isFinite(primaryGpu.vramBytes) ||
        primaryGpu.vramBytes < 0 ||
        !Number.isFinite(primaryGpu.freeVramBytes) ||
        primaryGpu.freeVramBytes < 0
      ) {
        throw new ResourceGovernorError(
          `Inference request '${request.requestId}' rejected: invalid GPU VRAM measurements.`,
          'MODEL_ADMISSION_DENIED',
        );
      }
      const maxAllowedVram = Math.floor(primaryGpu.vramBytes * this.maxVramPercent);
      const clampedFreeVram = Math.min(primaryGpu.vramBytes, Math.floor(primaryGpu.freeVramBytes));
      const effectiveVramCap = Math.min(maxAllowedVram, clampedFreeVram);
      if (this.reservedVramBytes + requiredVram > effectiveVramCap) {
        const allowFallback =
          request.allowCpuFallback !== false &&
          (request.allowCpuFallback === true ||
            request.hardwareBudget?.allowCpuFallback === true ||
            request.provider === 'cpu_fallback');

        if (allowFallback) {
          isCpuFallback = true;
          allocatedVram = 0;
          fallbackReason = `VRAM requirement (${requiredVram} bytes) exceeds safety ceiling (${effectiveVramCap} bytes; 80% GPU VRAM=${maxAllowedVram}, free=${primaryGpu.freeVramBytes}); falling back to CPU quantized execution.`;
          // Validate that RAM safety ceiling is still respected for CPU fallback
          if (this.reservedRamBytes + requiredRam > effectiveRamCap) {
            throw new ResourceGovernorError(
              `Inference request '${request.requestId}' rejected: CPU fallback RAM requirement (${requiredRam} bytes) exceeds available RAM headroom (${effectiveRamCap} bytes). Currently reserved: ${this.reservedRamBytes} bytes.`,
              'MODEL_ADMISSION_DENIED',
            );
          }
        } else {
          const vramDetail =
            this.reservedVramBytes + requiredVram > maxAllowedVram
              ? `exceeds safety ceiling of ${maxAllowedVram} bytes (80% GPU VRAM)`
              : `exceeds available free VRAM headroom of ${clampedFreeVram} bytes`;
          throw new ResourceGovernorError(
            `Inference request '${request.requestId}' rejected: VRAM requirement (${requiredVram} bytes) ${vramDetail}. Currently reserved: ${this.reservedVramBytes} bytes.`,
            'MODEL_ADMISSION_DENIED',
          );
        }
      }
    }

    // 4. Compute deterministic layer placement execution plan
    let executionPlan: InferenceExecutionPlan | undefined = request.executionPlan;
    if (!executionPlan && model) {
      const allowFallback =
        request.allowCpuFallback !== false &&
        (request.allowCpuFallback === true ||
          request.hardwareBudget?.allowCpuFallback === true ||
          request.provider === 'cpu_fallback');
      try {
        executionPlan = VramOffloader.planLayerOffload(
          hardware,
          {
            modelId: model.modelId,
            fileSizeBytes: model.fileSizeBytes,
            format: model.format,
            quantization: model.quantization,
            totalLayers: (model as ModelArtifact & { totalLayers?: number }).totalLayers,
            contextWindowTokens: model.contextWindowTokens,
          },
          {
            allowCpuFallback: allowFallback,
            activeReservedRamBytes: this.reservedRamBytes,
            activeReservedVramBytes: this.reservedVramBytes,
            maxVramPercent: this.maxVramPercent,
            maxRamPercent: this.maxRamPercent,
          },
        );
      } catch (offloadErr) {
        if (!allowFallback) {
          throw offloadErr;
        }
      }
    }

    if (executionPlan?.status === 'FAILED') {
      throw new ResourceGovernorError(
        executionPlan.fallbackReason ??
          `Inference request '${request.requestId}' rejected: execution plan status is FAILED.`,
        'MODEL_ADMISSION_DENIED',
      );
    }

    if (executionPlan?.isCpuFallback) {
      isCpuFallback = true;
      allocatedVram = 0;
      fallbackReason = fallbackReason ?? executionPlan.fallbackReason;
    } else if (hardware.gpuAdapters.length === 0) {
      isCpuFallback = true;
      allocatedVram = 0;
      fallbackReason = fallbackReason ?? 'No GPU detected; running on CPU.';
    }

    // 5. Create transactional reservation
    const reservationId = `res-${crypto.randomUUID()}`;
    const reservation: ResourceReservation = {
      reservationId,
      ramBytes: requiredRam,
      vramBytes: allocatedVram,
      cpuCores: 1,
      acquiredAt: Date.now(),
      isReleased: false,
      cpuFallback: isCpuFallback,
      fallbackReason,
      executionPlan,
    };

    // Update internal tracking
    this.activeReservations.set(reservationId, reservation);
    this.activeConcurrentCount++;
    this.reservedRamBytes += requiredRam;
    this.reservedVramBytes += allocatedVram;

    return { ...reservation };
  }

  /**
   * Plans deterministic layer offloading using VramOffloader without acquiring a reservation.
   */
  public planExecution(
    request: InferenceRequest,
    hardware: HardwareProfile,
    model?: ModelArtifact,
  ): InferenceExecutionPlan {
    const fileSizeBytes =
      model?.fileSizeBytes ?? request.hardwareBudget?.maxVramBytes ?? 1073741824;

    return VramOffloader.planLayerOffload(
      hardware,
      {
        modelId: request.modelId,
        fileSizeBytes,
        format: model?.format ?? (request.provider === 'onnx' ? 'onnx' : 'gguf'),
        quantization: model?.quantization ?? 'Q4_K_M',
        totalLayers: (model as (ModelArtifact & { totalLayers?: number }) | undefined)?.totalLayers,
        contextWindowTokens: model?.contextWindowTokens ?? 2048,
      },
      {
        allowCpuFallback:
          request.allowCpuFallback !== false &&
          (request.allowCpuFallback === true ||
            request.hardwareBudget?.allowCpuFallback === true ||
            request.provider === 'cpu_fallback'),
        activeReservedRamBytes: this.reservedRamBytes,
        activeReservedVramBytes: this.reservedVramBytes,
        maxVramPercent: this.maxVramPercent,
        maxRamPercent: this.maxRamPercent,
      },
    );
  }

  /**
   * Releases a reservation. Exactly-once release semantics (idempotent).
   */
  public release(reservation: ResourceReservation | string): boolean {
    const reservationId =
      typeof reservation === 'string' ? reservation : reservation?.reservationId;

    if (!reservationId) {
      return false;
    }

    const existing = this.activeReservations.get(reservationId);
    if (!existing || existing.isReleased) {
      return false; // Idempotent: already released or non-existent
    }

    // Mark released
    existing.isReleased = true;
    this.activeReservations.delete(reservationId);

    // Safely decrement counters with zero-floor protection
    this.activeConcurrentCount = Math.max(0, this.activeConcurrentCount - 1);
    this.reservedRamBytes = Math.max(0, this.reservedRamBytes - existing.ramBytes);
    this.reservedVramBytes = Math.max(0, this.reservedVramBytes - existing.vramBytes);

    return true;
  }

  /**
   * Emergency reset for shutdown or diagnostic recovery.
   */
  public reset(): void {
    for (const res of this.activeReservations.values()) {
      res.isReleased = true;
    }
    this.activeReservations.clear();
    this.activeConcurrentCount = 0;
    this.reservedRamBytes = 0;
    this.reservedVramBytes = 0;
  }

  public getStats(): {
    activeConcurrentCount: number;
    reservedRamBytes: number;
    reservedVramBytes: number;
    activeReservationCount: number;
  } {
    return {
      activeConcurrentCount: this.activeConcurrentCount,
      reservedRamBytes: this.reservedRamBytes,
      reservedVramBytes: this.reservedVramBytes,
      activeReservationCount: this.activeReservations.size,
    };
  }
}
