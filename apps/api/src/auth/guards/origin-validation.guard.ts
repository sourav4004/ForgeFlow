import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiConfigService } from '../../config/api-config.js';
import { extractRefreshTokenFromRequest } from '../auth-cookie.utils.js';

/**
 * Validates `Origin` (or fallback `Referer` origin) against configured `AUTH_TRUSTED_ORIGINS`
 * for cookie-authenticated state-changing endpoints (`POST /auth/refresh`, `POST /auth/logout`).
 */
@Injectable()
export class OriginValidationGuard implements CanActivate {
  constructor(@Inject(ApiConfigService) private readonly configService: ApiConfigService) {}

  public canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const trustedOrigins = this.configService.values.trustedOrigins;

    const rawOrigin = request.headers['origin'];
    if (rawOrigin !== undefined) {
      if (
        typeof rawOrigin !== 'string' ||
        rawOrigin === 'null' ||
        !trustedOrigins.includes(rawOrigin)
      ) {
        throw new ForbiddenException('Untrusted request origin.');
      }
      return true;
    }

    const rawReferer = request.headers['referer'];
    if (rawReferer !== undefined) {
      if (typeof rawReferer !== 'string') {
        throw new ForbiddenException('Untrusted request origin.');
      }
      let refererOrigin: string;
      try {
        refererOrigin = new URL(rawReferer).origin;
      } catch {
        throw new ForbiddenException('Untrusted request origin.');
      }
      if (!trustedOrigins.includes(refererOrigin)) {
        throw new ForbiddenException('Untrusted request origin.');
      }
      return true;
    }

    if (
      this.configService.values.requireOriginForCookiePost &&
      extractRefreshTokenFromRequest(request) !== null
    ) {
      throw new ForbiddenException('Origin header is required for credentialed requests.');
    }

    return true;
  }
}
