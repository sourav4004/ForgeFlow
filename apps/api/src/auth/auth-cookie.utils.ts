import type { CookieOptions, Request } from 'express';
import type { ApiConfig } from '../config/api-config.js';
import {
  AUTH_COOKIE_PATH,
  AUTH_REFRESH_COOKIE_NAME,
  MAX_OPAQUE_REFRESH_TOKEN_LENGTH,
  MIN_OPAQUE_REFRESH_TOKEN_LENGTH,
} from './auth.constants.js';

function isValidOpaqueRefreshTokenFormat(token: unknown): token is string {
  if (typeof token !== 'string') {
    return false;
  }
  const trimmed = token.trim();
  if (
    trimmed.length !== token.length ||
    trimmed.length < MIN_OPAQUE_REFRESH_TOKEN_LENGTH ||
    trimmed.length > MAX_OPAQUE_REFRESH_TOKEN_LENGTH
  ) {
    return false;
  }
  return /^[A-Za-z0-9_-]+$/.test(trimmed);
}

export function buildRefreshCookieOptions(config: ApiConfig): CookieOptions {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    path: AUTH_COOKIE_PATH,
    maxAge: config.refreshSessionTtlSeconds * 1000,
  };
}

export function buildClearRefreshCookieOptions(config: ApiConfig): CookieOptions {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    path: AUTH_COOKIE_PATH,
  };
}

export function extractRefreshTokenFromRequest(request: Request): string | null {
  const cookies = request.cookies as Record<string, unknown> | undefined;
  const candidate = cookies?.[AUTH_REFRESH_COOKIE_NAME];
  return isValidOpaqueRefreshTokenFormat(candidate) ? candidate : null;
}
