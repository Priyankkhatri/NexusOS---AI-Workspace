import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const backendHost =
  process.env.HOST && process.env.HOST !== '0.0.0.0' ? process.env.HOST : '127.0.0.1';
const backendPort = process.env.PORT ?? '3000';
const backendOrigin = process.env.NEXUSOS_BACKEND_URL ?? `http://${backendHost}:${backendPort}`;
const devPort = Number(process.env.DASHBOARD_DEV_PORT ?? '5173');
const devHost = process.env.DASHBOARD_DEV_HOST ?? '127.0.0.1';

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: {
      'node:crypto': path.resolve(__dirname, 'src/browser-shims/node-crypto.ts'),
      '@nexusos/contracts': path.resolve(__dirname, '../../packages/contracts/src/index.ts'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
  },
  server: {
    host: devHost,
    port: devPort,
    strictPort: false,
    proxy: {
      '/health': {
        target: backendOrigin,
        changeOrigin: true,
      },
      '/v1': {
        target: backendOrigin,
        changeOrigin: true,
        timeout: 0,
        proxyTimeout: 0,
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            const contentType = proxyRes.headers['content-type'];
            if (typeof contentType === 'string' && contentType.includes('text/event-stream')) {
              proxyRes.headers['cache-control'] = 'no-cache, no-transform';
              proxyRes.headers['x-accel-buffering'] = 'no';
            }
          });
        },
      },
    },
  },
});
