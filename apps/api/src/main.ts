import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { configureApiApp } from './app.bootstrap.js';
import { AppModule } from './app.module.js';
import { loadAndValidateApiConfig } from './config/api-config.js';

async function bootstrap(): Promise<void> {
  const config = loadAndValidateApiConfig(process.env);
  const app = await NestFactory.create(AppModule);
  configureApiApp(app, config);
  app.enableShutdownHooks();

  await app.listen(config.port);
  process.stdout.write(`FlowForge API is running on: http://localhost:${config.port}/api/v1\n`);
}

bootstrap().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : 'Unknown API startup failure.';
  process.stderr.write(`Failed to start FlowForge API: ${message}\n`);
  process.exit(1);
});
