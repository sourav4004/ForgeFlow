import type { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { SanitizedHttpExceptionFilter } from './common/filters/http-exception.filter.js';
import type { ApiConfig } from './config/api-config.js';

/**
 * Applies uniform production/test HTTP middleware: `/api/v1` route prefix,
 * cookie parsing, non-wildcard credentialed CORS allowlist, and sanitized exception mapping.
 */
export function configureApiApp(app: INestApplication, config: ApiConfig): void {
  app.setGlobalPrefix('api/v1');
  app.use(cookieParser());
  app.enableCors({
    origin: [...config.trustedOrigins],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  });
  app.useGlobalFilters(new SanitizedHttpExceptionFilter());
}
