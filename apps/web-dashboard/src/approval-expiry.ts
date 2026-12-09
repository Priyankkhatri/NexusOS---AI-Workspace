import { z } from 'zod';

/**
 * Injectable clock for deterministic approval expiry evaluation and testing.
 * Defaults to Date.now() (epoch milliseconds).
 */
export type ApprovalClock = () => number;

let currentClock: ApprovalClock = () => Date.now();

export function getApprovalNow(): number {
  return currentClock();
}

export function setApprovalClock(clock: ApprovalClock): void {
  currentClock = clock;
}

export function resetApprovalClock(): void {
  currentClock = () => Date.now();
}

/**
 * Authoritative Zod schema for approval expiry timestamp:
 * Mandatory positive integer in epoch milliseconds.
 */
export const ApprovalExpiryTimestampSchema = z
  .number()
  .int('expiresAt must be an integer epoch millisecond timestamp')
  .positive('expiresAt must be a positive integer epoch millisecond timestamp')
  .refine((n) => Number.isSafeInteger(n), 'expiresAt must be a safe integer');

/**
 * Runtime type guard verifying that an expiry value is a valid positive safe integer (epoch ms).
 * Missing, zero, negative, non-integer, NaN, Infinity, or string values return false.
 */
export function isValidExpiryTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Returns true if the approval has expired or has an invalid/missing expiry timestamp.
 * Contract:
 * - Valid while now <= expiresAt
 * - Expired when now > expiresAt
 * - Missing or malformed expiresAt is never treated as non-expiring
 */
export function isApprovalExpired(
  item: { state: string; expiresAt: unknown },
  nowMs: number = getApprovalNow(),
): boolean {
  if (!isValidExpiryTimestamp(item.expiresAt)) {
    return true;
  }
  if (item.state === 'EXPIRED') {
    return true;
  }
  return nowMs > item.expiresAt;
}

/**
 * Returns true only when the approval is PENDING, has a valid positive integer expiresAt,
 * and now <= expiresAt.
 */
export function isApprovalActionable(
  item: { state: string; expiresAt: unknown },
  nowMs: number = getApprovalNow(),
): boolean {
  return (
    item.state === 'PENDING' && isValidExpiryTimestamp(item.expiresAt) && nowMs <= item.expiresAt
  );
}

/**
 * Computes remaining milliseconds before expiration (0 if expired or invalid).
 */
export function getRemainingExpiryMs(expiresAt: unknown, nowMs: number = getApprovalNow()): number {
  if (!isValidExpiryTimestamp(expiresAt)) {
    return 0;
  }
  return Math.max(0, expiresAt - nowMs);
}

/**
 * Formats remaining time in whole seconds (rounded up while > 0, 0 at deadline).
 */
export function formatRemainingExpirySeconds(
  expiresAt: unknown,
  nowMs: number = getApprovalNow(),
): number {
  const remainingMs = getRemainingExpiryMs(expiresAt, nowMs);
  return Math.ceil(remainingMs / 1000);
}

export interface ApprovalExpiryTrackable {
  promptId: string;
  taskId?: string;
  state: string;
  expiresAt: number;
}

export interface ApprovalExpiryCallbacks<T extends ApprovalExpiryTrackable> {
  getItems: () => T[];
  onTick: (item: T, remainingSec: number) => void;
  onExpire: (item: T) => void;
}

/**
 * Shared single-timer manager for live approval countdowns and automatic expiry transitions.
 * Avoids running timers when no actionable approvals exist and cleans up cleanly on stop().
 */
export class ApprovalExpiryManager<T extends ApprovalExpiryTrackable> {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly tickIntervalMs: number;
  private readonly callbacks: ApprovalExpiryCallbacks<T>;

  constructor(callbacks: ApprovalExpiryCallbacks<T>, tickIntervalMs: number = 1000) {
    this.callbacks = callbacks;
    this.tickIntervalMs = tickIntervalMs;
  }

  public isRunning(): boolean {
    return this.timer !== null;
  }

  /**
   * Starts the shared timer only if at least one actionable approval exists.
   * Stops automatically if none remain.
   */
  public sync(): void {
    const now = getApprovalNow();
    const hasActionable = this.callbacks.getItems().some((item) => isApprovalActionable(item, now));

    if (hasActionable) {
      if (!this.timer) {
        this.timer = setInterval(() => {
          this.tick();
        }, this.tickIntervalMs);
        if (typeof (this.timer as { unref?: () => void }).unref === 'function') {
          (this.timer as { unref: () => void }).unref();
        }
      }
    } else {
      this.stop();
    }
  }

  /**
   * Evaluates all tracked items against the current clock, triggers onExpire for newly expired items,
   * triggers onTick for still-actionable items, and stops the timer if no actionable items remain.
   */
  public tick(): void {
    const now = getApprovalNow();
    const items = this.callbacks.getItems();
    let actionableCount = 0;

    for (const item of items) {
      if (item.state === 'PENDING') {
        if (isApprovalExpired(item, now)) {
          item.state = 'EXPIRED';
          this.callbacks.onExpire(item);
        } else {
          actionableCount++;
          const remainingSec = formatRemainingExpirySeconds(item.expiresAt, now);
          this.callbacks.onTick(item, remainingSec);
        }
      }
    }

    if (actionableCount === 0) {
      this.stop();
    }
  }

  public stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
