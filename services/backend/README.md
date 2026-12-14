# `@nexusos/backend` — NexusOS Control-Plane Backend Service Foundation

This package provides the foundational HTTP application server, lifecycle management, configuration boundary, request context propagation, centralized error handling, and database/event boundaries for NexusOS control-plane services.

---

## 🏛️ Governance & Authority

This package is strictly governed by the authoritative specifications in [`docs/`](file:///c:/Users/priya/Desktop/Nexus%20AI/docs):

1. **NexusOS Backend Engineering Design Document (EDD)** (`docs/EDDs/NexusOS_Backend_Engineering_Design_Document_EDD.md`)
2. **NexusOS API Contract Specification** (`docs/Architecture_and_Specs/`)
3. **NexusOS Architecture Bible** (`docs/Architecture_and_Specs/`)

### 🛑 Architectural Boundaries & Invariants

- **MUST NOT** execute desktop tools, OS commands, browser actions, or local AI models.
- **MUST NOT** bypass policy, permission, secret vault, or audit controls.
- **MUST NOT** directly write another domain service's canonical datastore.
- **MUST NOT** hard-code secrets or log sensitive headers (`Authorization`, `Cookie`, `X-API-Key`).

---

## ⚙️ Configuration

Configuration is managed via typed Zod schemas in `src/config/`:

| Environment Variable | Type                                      | Default         | Purpose                                                                     |
| -------------------- | ----------------------------------------- | --------------- | --------------------------------------------------------------------------- |
| `PORT`               | number                                    | `3000`          | HTTP Server port                                                            |
| `HOST`               | string                                    | `'0.0.0.0'`     | HTTP Host binding                                                           |
| `NODE_ENV`           | `'development' \| 'test' \| 'production'` | `'development'` | Runtime environment tier                                                    |
| `LOG_LEVEL`          | `'debug' \| 'info' \| 'warn' \| 'error'`  | `'info'`        | Log verbosity level                                                         |
| `API_PREFIX`         | string                                    | `'/v1'`         | REST API endpoint prefix                                                    |
| `DATABASE_URL`       | string (optional)                         | `undefined`     | External database URL (`DatabaseBoundary` is a simulated connectivity stub) |
| `TASKS_DB_PATH`      | string (optional)                         | `undefined`     | SQLite task store path                                                      |
| `DASHBOARD_DIST_DIR` | string (optional)                         | `undefined`     | Built web-dashboard static directory served at `/`                          |

---

## 🗄️ Task Persistence & Readiness

The backend task execution engine uses a durable, ACID-compliant SQLite repository architecture:

- **`TaskRepository`**: Interface governing task operations, lifecycle queries, lease expirations, `isOpen()` readiness, and status counters.
- **`SqliteTaskRepository`**: Authoritative disk-backed persistent repository powered by Node 24 native `node:sqlite` (`DatabaseSync`). Configures WAL journaling mode, foreign key enforcement, parameterized SQL queries, versioned migrations, and graceful deserialization recovery for corrupted records.
- **`InMemoryTaskRepository`**: Isolated in-memory repository for lightweight unit test runs.

Production configuration resolves `TASKS_DB_PATH` (or defaults to `data/nexusos-tasks.db`), ensuring directory creation and rejecting volatile `:memory:` storage in production. `/health/readiness` returns `503 UNREADY` if the `TaskController` repository is closed. Note that `DatabaseBoundary` (`src/database/boundary.ts`) remains a simulated external database connectivity stub and is distinct from `SqliteTaskRepository`.

## 🌐 Static Dashboard Serving

When `DASHBOARD_DIST_DIR` (or `BackendAppOptions.dashboardDirectory`) is configured, `BackendApp` serves the built Vite bundle (`index.html`, `/assets/*.js`, `/assets/*.css`) over `GET` and `HEAD` with strict security guards:

- `/v1/*` and `/health/*` routes always take precedence and never fall back to static HTML.
- Path traversal (`..`, encoded `%2e%2e`, backslashes, null bytes), dotfiles (`.env`, `.git`), and `.db`/`.sqlite` files are rejected with `404`.

---

## ⚡ Usage Example

```typescript
import { BackendApp, loadBackendConfig } from '@nexusos/backend';

const config = loadBackendConfig(process.env);
const app = new BackendApp(config);

// Start HTTP server & database boundary
await app.start();

// Graceful shutdown on SIGTERM / SIGINT
process.on('SIGTERM', async () => {
  await app.stop();
  process.exit(0);
});
```

---

## 🧪 Testing

Run backend service foundation tests:

```bash
pnpm --filter @nexusos/backend test
```
