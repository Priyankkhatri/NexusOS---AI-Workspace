import { loadControlPlaneConfig } from './config.js';
import { createControlPlaneRuntime } from './bootstrap.js';

async function main(): Promise<void> {
  const config = loadControlPlaneConfig(process.env);
  const runtime = createControlPlaneRuntime(config);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    runtime.logger.info(`Received ${signal}; shutting down control-plane gracefully...`);
    try {
      await runtime.stop();
      process.exitCode = 0;
    } catch (err) {
      runtime.logger.error('Error during graceful shutdown', {
        details: { error: err instanceof Error ? err.message : String(err) },
      });
      process.exitCode = 1;
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  const boundPort = await runtime.start();
  runtime.logger.info(`NexusOS Control-Plane listening on ${config.backend.host}:${boundPort}`, {
    details: {
      port: boundPort,
      nodeEnv: config.backend.nodeEnv,
      dashboardServed: Boolean(config.dashboardDirectory),
    },
  });
}

main().catch((err) => {
  console.error('[ControlPlaneFatal]', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
