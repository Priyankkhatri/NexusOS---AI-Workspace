# `@nexusos/web-dashboard` — NexusOS Operator Dashboard

The NexusOS Web Dashboard is a vanilla TypeScript single-page application bundled with **Vite** for browser execution and served same-origin by `@nexusos/backend` in production.

## Build & Development

- **Development (`pnpm --filter @nexusos/web-dashboard run dev` or root `pnpm run dev`):**
  Starts the Vite dev server on `DASHBOARD_DEV_HOST:DASHBOARD_DEV_PORT` (default `127.0.0.1:5173`) and proxies `/health/*` and `/v1/*` (including `/v1/telemetry/stream` SSE without buffering) to the composed backend (`NEXUSOS_BACKEND_URL` or `http://${HOST}:${PORT}`).
- **Production Build (`pnpm --filter @nexusos/web-dashboard run build` or root `pnpm run build`):**
  Runs `tsc && vite build`, emitting TypeScript declarations and the bundled browser assets (`dist/index.html`, `dist/assets/*.js`, `dist/assets/*.css`) with `zod` and shared contracts bundled cleanly for the browser.
- **Same-Origin Production Serving:**
  `@nexusos/control-plane` configures `BackendApp` with `DASHBOARD_DIST_DIR` (defaulting to `apps/web-dashboard/dist` when present), serving the dashboard at `/` while preserving `/v1/*` and `/health/*` API precedence.

## Security Model

- Authentication bearer tokens remain strictly in-memory via closure (`getAuthToken`) and are never persisted to `localStorage`, `sessionStorage`, URLs, or insecure cookies.
