import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiConfigService } from '../../config/api-config.js';

function parseStrictHttpOrigin(rawValue: string): string | null {
  if (rawValue.length === 0 || rawValue === 'null' || rawValue.trim() !== rawValue) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawValue);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.origin !== rawValue) {
    return null;
  }
  return parsed.origin;
}

function parseStrictRefererOrigin(rawValue: string): string | null {
  if (rawValue.length === 0 || rawValue.trim() !== rawValue) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawValue);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  return parsed.origin === 'null' ? null : parsed.origin;
}

/**
 * Validates `Origin` (or fallback `Referer` origin when `Origin` is absent) against explicit
 * `AUTH_TRUSTED_ORIGINS` for ALL cookie-setting and cookie-authenticated auth POST endpoints:
 * - `POST /auth/register`
 * - `POST /auth/login`
 * - `POST /auth/refresh`
 * - `POST /auth/logout`
 *
 * SECURITY INVARIANTS:
 * - Explicitly supplied untrusted, `null`, duplicated, or malformed `Origin` headers always fail
 *   closed and are never overridden by a trusted `Referer`.
 * - When `requireOriginForCookiePost` is true (always enforced when `NODE_ENV=production`),
 *   missing `Origin` and `Referer` fails closed regardless of whether a refresh cookie is present.
 */
@Injectable()
export class OriginValidationGuard implements CanActivate {
  constructor(@Inject(ApiConfigService) private readonly configService: ApiConfigService) {}

  public canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const trustedOrigins = this.configService.values.trustedOrigins;

    const rawOrigin = request.headers['origin'];
    if (rawOrigin !== undefined) {
      if (typeof rawOrigin !== 'string') {
        throw new ForbiddenException('Untrusted request origin.');
      }
      const normalizedOrigin = parseStrictHttpOrigin(rawOrigin);
      if (normalizedOrigin === null || !trustedOrigins.includes(normalizedOrigin)) {
        throw new ForbiddenException('Untrusted request origin.');
      }
      return true;
    }

    const rawReferer = request.headers['referer'];
    if (rawReferer !== undefined) {
      if (typeof rawReferer !== 'string') {
        throw new ForbiddenException('Untrusted request origin.');
      }
      const refererOrigin = parseStrictRefererOrigin(rawReferer);
      if (refererOrigin === null || !trustedOrigins.includes(refererOrigin)) {
        throw new ForbiddenException('Untrusted request origin.');
      }
      return true;
    }

    if (this.configService.values.requireOriginForCookiePost) {
      throw new ForbiddenException('Origin header is required for credentialed requests.');
    }

    return true;
  }
}
