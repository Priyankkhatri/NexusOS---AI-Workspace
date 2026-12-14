# `@nexusos/control-plane` — NexusOS Control-Plane Composition Root

This package is the runnable composition root for NexusOS. It wires `@nexusos/backend`, `@nexusos/identity`, `@nexusos/policy`, `@nexusos/desktop-agent` (`ExecutionLeaseBoundary` and `NativeApprovalHost`), and the built `@nexusos/web-dashboard` into a single cohesive server process without introducing circular workspace dependencies.

## Runtime Dependency Graph

```
@nexusos/control-plane
  ├── @nexusos/identity      (OIDCAuthenticationProvider, createAuthenticationMiddleware)
  ├── @nexusos/policy        (ReferencePolicyEvaluator, PolicyAuditLogger)
  ├── @nexusos/desktop-agent (ExecutionLeaseBoundary, NativeApprovalHost)
  ├── @nexusos/backend       (BackendApp, TaskController, SqliteTaskRepository, TenantStreamEventBus, AgentDirectoryService, DelegationCoordinator)
  └── @nexusos/contracts     (Zod schemas & lifecycle types)
```

## Configuration & Secret Generation

Copy `.env.example` from the repository root and configure required values.

Generate independent 32-byte secrets for production:

```bash
openssl rand -hex 32
```

- `IDENTITY_SECRET_KEY`: JWT verification secret (production rejects missing, default dev, placeholder, or `< 32`-char secrets).
- `LEASE_SIGNING_SECRET`: HMAC secret shared by `LeaseIssuer` and `ExecutionLeaseBoundary`.
- `RECEIPT_VERIFICATION_SECRET`: HMAC secret used by `ReceiptVerifier`.
- `POLICY_RULES_JSON`: JSON array of `PolicyRule` objects. Defaults to `[]` (fail-closed). Example least-privilege rule for operators:

```json
[
  {
    "ruleId": "allow-operator-tasks",
    "actionName": "task:execute",
    "resourceType": "task",
    "requiredRole": "operator",
    "effect": "ALLOW"
  }
]
```

## SQLite Task Persistence & Health

- `development` / `production`: uses disk-backed `SqliteTaskRepository` via `createTaskRepository({ config, logger })` (defaulting to `<NEXUSOS_DATA_DIR>/nexusos-tasks.db` or `./data/nexusos-tasks.db`). `:memory:` is rejected in `production`.
- `/health/liveness` reports `200 HEALTHY` while running.
- `/health/readiness` reports `200 READY` only when `LifecycleManager.isReady()` and `taskRepository.isOpen()` are both true; otherwise returns `503 UNREADY`.
- Graceful shutdown on `SIGINT`/`SIGTERM` stops accepting connections, closes the HTTP server, shuts down `NativeApprovalHost`, and closes `SqliteTaskRepository` once.

## Known Limitations

- `TaskRecord` persistence is durable in SQLite across restarts, whereas `NativeApprovalHost` pending prompts, `AgentDirectoryService` registrations, `DelegationCoordinator` sessions, `InMemoryEventPublisherBoundary`, and `TenantStreamEventBus` replay buffers remain in-memory.
- `DatabaseBoundary` in `@nexusos/backend` remains a simulated external database connectivity stub and is distinct from `SqliteTaskRepository`.
