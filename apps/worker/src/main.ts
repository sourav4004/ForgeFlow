import { pathToFileURL } from 'node:url';
import { loadAndValidateWorkerConfig } from './config/worker-config.js';
import { createStructuredWorkerLogger, FlowForgeWorkerService } from './worker-service.js';

export async function bootstrapWorker(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const logger = createStructuredWorkerLogger();
  const config = loadAndValidateWorkerConfig(env);
  const service = new FlowForgeWorkerService(config, logger);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info(`Received ${signal}; draining FlowForge worker gracefully`);
    try {
      await service.stop();
      process.exit(0);
    } catch (err) {
      logger.error('Error during graceful worker shutdown', {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await service.start();
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  bootstrapWorker().catch((err: unknown) => {
    console.error(
      JSON.stringify({
        level: 'error',
        timestamp: new Date().toISOString(),
        message: 'FlowForge worker startup failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    process.exit(1);
  });
}
