import { IncomingMessage, ServerResponse } from 'node:http';
import {
  BackendApp,
  Logger,
  TaskController,
  TaskRepository,
  createTaskRepository,
  LeaseIssuer,
  ReceiptVerifier,
  InMemoryEventPublisherBoundary,
  TenantStreamEventBus,
  AgentDirectoryService,
  DelegationCoordinator,
  AuthenticatedContextLike,
} from '@nexusos/backend';
import {
  OIDCAuthenticationProvider,
  createAuthenticationMiddleware,
  AuthenticatedIncomingMessage as IdentityAuthenticatedIncomingMessage,
} from '@nexusos/identity';
import { ReferencePolicyEvaluator, PolicyAuditLogger } from '@nexusos/policy';
import { ExecutionLeaseBoundary, NativeApprovalHost } from '@nexusos/desktop-agent';
import { ControlPlaneConfig } from './config.js';

export interface ControlPlaneRuntime {
  config: ControlPlaneConfig;
  logger: Logger;
  identityProvider: OIDCAuthenticationProvider;
  policyEvaluator: ReferencePolicyEvaluator;
  policyAuditLogger: PolicyAuditLogger;
  leaseIssuer: LeaseIssuer;
  receiptVerifier: ReceiptVerifier;
  leaseBoundary: ExecutionLeaseBoundary;
  approvalHost: NativeApprovalHost;
  streamEventBus: TenantStreamEventBus;
  agentDirectory: AgentDirectoryService;
  delegationCoordinator: DelegationCoordinator;
  taskRepository: TaskRepository;
  taskController: TaskController;
  app: BackendApp;
  start(): Promise<number>;
  stop(): Promise<void>;
}

/**
 * Composes the complete runnable NexusOS Control-Plane runtime using real
 * workspace domain services and a single shared SQLite TaskRepository.
 */
export function createControlPlaneRuntime(config: ControlPlaneConfig): ControlPlaneRuntime {
  const logger = new Logger(config.backend.logLevel);

  // 1. Identity & Authentication
  const identityProvider = new OIDCAuthenticationProvider(config.identity);
  const authMiddleware = createAuthenticationMiddleware(identityProvider, config.identity);

  const authenticator = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const ok = await authMiddleware(req as IdentityAuthenticatedIncomingMessage, res);
    if (!ok) return false;

    const idContext = (req as IdentityAuthenticatedIncomingMessage).authenticatedContext;
    if (idContext) {
      // Bridge @nexusos/identity AuthenticatedContext to BackendApp AuthenticatedContextLike
      (req as { authenticatedContext?: AuthenticatedContextLike }).authenticatedContext =
        idContext as unknown as AuthenticatedContextLike;
    }
    return true;
  };

  // 2. Policy Evaluation & Audit Logging (fail-closed with configured rules)
  const policyEvaluator = new ReferencePolicyEvaluator(config.policy, config.policyRules);
  const policyAuditLogger = new PolicyAuditLogger(logger);

  // 3. Cryptographic Lease & Receipt Authorities
  const leaseIssuer = new LeaseIssuer({ leaseSecret: config.leaseSigningSecret });
  const receiptVerifier = new ReceiptVerifier({ agentSecret: config.receiptVerificationSecret });

  // 4. Shared Lease Boundary & Approval Host (same policy evaluator & lease secret)
  const leaseBoundary = new ExecutionLeaseBoundary(policyEvaluator, config.leaseSigningSecret);
  const approvalHost = new NativeApprovalHost(leaseBoundary);

  // 5. Shared Event Bus & Agent Coordination
  const streamEventBus = new TenantStreamEventBus();
  const eventPublisher = new InMemoryEventPublisherBoundary();
  const agentDirectory = new AgentDirectoryService({ streamEventBus });
  const delegationCoordinator = new DelegationCoordinator({
    agentDirectory,
    leaseIssuer,
    streamEventBus,
  });

  // 6. Durable SQLite Task Repository (single instance injected into TaskController)
  let taskRepository: TaskRepository;
  try {
    taskRepository = createTaskRepository({
      config: config.backend,
      logger,
    });
  } catch (err) {
    logger.error('Failed to initialize TaskRepository', {
      details: { error: err instanceof Error ? err.message : String(err) },
    });
    throw err;
  }

  // 7. TaskController & BackendApp
  const taskController = new TaskController({
    leaseIssuer,
    receiptVerifier,
    policyEvaluator,
    policyAuditLogger,
    eventPublisher,
    approvalHost,
    streamEventBus,
    taskRepository,
  });

  const app = new BackendApp(config.backend, {
    taskController,
    authenticator,
    streamEventBus,
    agentDirectory,
    delegationCoordinator,
    dashboardDirectory: config.dashboardDirectory,
  });

  let stopPromise: Promise<void> | null = null;

  const stop = async (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try {
        approvalHost.shutdown?.();
      } catch {
        // Best-effort approval host cleanup
      }
      await app.stop();
    })();
    return stopPromise;
  };

  const start = async (): Promise<number> => {
    stopPromise = null;
    try {
      await app.start();
      const boundPort = app.getBoundPort() ?? config.backend.port;
      return boundPort;
    } catch (err) {
      await stop();
      throw err;
    }
  };

  return {
    config,
    logger,
    identityProvider,
    policyEvaluator,
    policyAuditLogger,
    leaseIssuer,
    receiptVerifier,
    leaseBoundary,
    approvalHost,
    streamEventBus,
    agentDirectory,
    delegationCoordinator,
    taskRepository,
    taskController,
    app,
    start,
    stop,
  };
}
