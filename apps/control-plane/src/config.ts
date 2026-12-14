import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { BackendConfig, loadBackendConfig } from '@nexusos/backend';
import { IdentityConfig, IdentityConfigSchema } from '@nexusos/identity';
import { PolicyConfig, PolicyRule, PolicyEffect, loadPolicyConfig } from '@nexusos/policy';

/**
 * Known insecure sample/default secret from @nexusos/identity — strictly forbidden in production.
 */
export const INSECURE_DEFAULT_IDENTITY_SECRET =
  'nexusos_sprint0_default_identity_secret_key_32bytes!';

const INSECURE_PLACEHOLDER_PATTERNS = [
  /changeme/i,
  /replace[-_]?with/i,
  /your[-_]?secret/i,
  /example[-_]?secret/i,
  /default[-_]?secret/i,
  /^dev[-_]/i,
  /^test[-_]/i,
  /^secret$/i,
];

export const PolicyRuleInputSchema = z.object({
  ruleId: z.string().min(1).max(128),
  actionName: z.string().min(1).max(128),
  resourceType: z.string().min(1).max(128),
  requiredRole: z.string().min(1).max(128).optional(),
  requiredScope: z.string().min(1).max(128).optional(),
  effect: z.enum(['ALLOW', 'DENY']),
});

export const PolicyRulesArraySchema = z.array(PolicyRuleInputSchema);

export interface ControlPlaneConfig {
  backend: BackendConfig;
  identity: IdentityConfig;
  policy: PolicyConfig;
  policyRules: PolicyRule[];
  leaseSigningSecret: string;
  receiptVerificationSecret: string;
  dashboardDirectory?: string;
}

function isPlaceholderOrWeakSecret(secret: string, minLength: number): boolean {
  if (!secret || secret.length < minLength) {
    return true;
  }
  if (secret === INSECURE_DEFAULT_IDENTITY_SECRET) {
    return true;
  }
  return INSECURE_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(secret));
}

/**
 * Parses and validates POLICY_RULES_JSON strictly.
 * Defaults to [] (fail-closed) when unset or empty.
 */
export function parsePolicyRulesJson(rawJson: string | undefined): PolicyRule[] {
  if (!rawJson || !rawJson.trim()) {
    return [];
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(rawJson);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`[ControlPlaneConfigError] Invalid POLICY_RULES_JSON: ${msg}`);
  }

  const result = PolicyRulesArraySchema.safeParse(parsedUnknown);
  if (!result.success) {
    const details = result.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
    throw new Error(`[ControlPlaneConfigError] Invalid POLICY_RULES_JSON schema: ${details}`);
  }

  return result.data.map((rule) => ({
    ...rule,
    effect: rule.effect === 'ALLOW' ? PolicyEffect.ALLOW : PolicyEffect.DENY,
  }));
}

function resolveDefaultDashboardDir(): string | undefined {
  const candidates = [
    path.resolve(process.cwd(), 'apps/web-dashboard/dist'),
    path.resolve(process.cwd(), '../web-dashboard/dist'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Loads and validates the complete Control-Plane runtime configuration.
 * - Production rejects missing, default, or placeholder secrets (< 32 chars).
 * - Production rejects :memory: for TASKS_DB_PATH.
 * - Policy defaults to [] (fail-closed).
 */
export function loadControlPlaneConfig(
  env: Record<string, string | undefined> = process.env,
): ControlPlaneConfig {
  const backend = loadBackendConfig(env);
  const isProd = backend.nodeEnv === 'production';

  if (isProd && backend.tasksDbPath === ':memory:') {
    throw new Error(
      '[ControlPlaneConfigError] Production mode cannot use :memory: for TASKS_DB_PATH.',
    );
  }

  // Identity configuration: never allow sample/default secret in production
  const rawIdentitySecret = env.IDENTITY_SECRET_KEY;
  if (isProd) {
    if (!rawIdentitySecret || isPlaceholderOrWeakSecret(rawIdentitySecret, 32)) {
      throw new Error(
        '[ControlPlaneConfigError] IDENTITY_SECRET_KEY must be explicitly configured with at least 32 non-placeholder characters in production.',
      );
    }
  }

  const identityResult = IdentityConfigSchema.safeParse({
    issuer: env.IDENTITY_ISSUER,
    audience: env.IDENTITY_AUDIENCE,
    secretKey:
      rawIdentitySecret ??
      (isProd
        ? undefined
        : crypto.createHash('sha256').update('nexusos-dev-identity').digest('hex')),
    tokenClockToleranceSeconds: env.IDENTITY_TOKEN_CLOCK_TOLERANCE,
  });

  if (!identityResult.success) {
    const details = identityResult.error.errors
      .map((e) => `${e.path.join('.')}: ${e.message}`)
      .join('; ');
    throw new Error(`[ControlPlaneConfigError] Invalid identity configuration: ${details}`);
  }

  // Cryptographic signing secrets (lease & receipt verification)
  const rawLeaseSecret = env.LEASE_SIGNING_SECRET;
  const rawReceiptSecret = env.RECEIPT_VERIFICATION_SECRET;

  if (isProd) {
    if (!rawLeaseSecret || isPlaceholderOrWeakSecret(rawLeaseSecret, 32)) {
      throw new Error(
        '[ControlPlaneConfigError] LEASE_SIGNING_SECRET must be explicitly configured with at least 32 non-placeholder characters in production.',
      );
    }
    if (!rawReceiptSecret || isPlaceholderOrWeakSecret(rawReceiptSecret, 32)) {
      throw new Error(
        '[ControlPlaneConfigError] RECEIPT_VERIFICATION_SECRET must be explicitly configured with at least 32 non-placeholder characters in production.',
      );
    }
  } else {
    if (rawLeaseSecret !== undefined && rawLeaseSecret.length < 16) {
      throw new Error(
        '[ControlPlaneConfigError] LEASE_SIGNING_SECRET must be at least 16 characters.',
      );
    }
    if (rawReceiptSecret !== undefined && rawReceiptSecret.length < 16) {
      throw new Error(
        '[ControlPlaneConfigError] RECEIPT_VERIFICATION_SECRET must be at least 16 characters.',
      );
    }
  }

  const leaseSigningSecret =
    rawLeaseSecret ?? crypto.createHash('sha256').update('nexusos-dev-lease-secret').digest('hex');
  const receiptVerificationSecret =
    rawReceiptSecret ??
    crypto.createHash('sha256').update('nexusos-dev-receipt-secret').digest('hex');

  const policy = loadPolicyConfig(env);
  const policyRules = parsePolicyRulesJson(env.POLICY_RULES_JSON);

  const dashboardDirectory =
    env.DASHBOARD_DIST_DIR !== undefined
      ? env.DASHBOARD_DIST_DIR.trim() || undefined
      : (backend.dashboardDirectory ?? resolveDefaultDashboardDir());

  return {
    backend: {
      ...backend,
      dashboardDirectory,
    },
    identity: identityResult.data,
    policy,
    policyRules,
    leaseSigningSecret,
    receiptVerificationSecret,
    dashboardDirectory,
  };
}
