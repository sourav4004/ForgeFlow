import { Injectable } from '@nestjs/common';
import {
  readAgentMode,
  readAgentLimits,
  type AgentLimits,
  type AgentMode,
  DEFAULT_MAX_DOCUMENT_BYTES,
  DEFAULT_MAX_PDF_PAGES,
} from '@flowforge/contracts';
import { DocumentStorageError, validateStorageRootPath } from '@flowforge/database';
import { z } from 'zod';

const MIN_JWT_SECRET_LENGTH = 32;
const MIN_ACCESS_TTL_SECONDS = 60;
const MAX_ACCESS_TTL_SECONDS = 3600;
const DEFAULT_ACCESS_TTL_SECONDS = 900;
const MIN_REFRESH_TTL_SECONDS = 300;
const MAX_REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_RATE_LIMIT_TTL_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX = 20;

const WEAK_SECRET_LITERALS = new Set([
  'secret',
  'changeme',
  'default',
  'password',
  'dev-secret',
  'jwt-secret',
  'replace-with-at-least-32-character-high-entropy-secret',
  'supersecretkeysupersecretkey1234',
]);

export interface ApiConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly port: number;
  readonly databaseUrl: string;
  readonly jwtSecret: string;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  readonly accessTokenTtlSeconds: number;
  readonly refreshSessionTtlSeconds: number;
  readonly trustedOrigins: readonly string[];
  readonly cookieSecure: boolean;
  readonly requireOriginForCookiePost: boolean;
  readonly authRateLimitTtlMs: number;
  readonly authRateLimitMax: number;
  readonly storageRoot: string | null;
  readonly documentMaxBytes: number;
  readonly documentMaxPdfPages: number;
  readonly agent: { readonly limits: AgentLimits; readonly mode: AgentMode };
}

const NodeEnvSchema = z.enum(['development', 'test', 'production']).default('development');

function parseIntegerInRange(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
  envName: string,
  errors: string[],
): number {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    errors.push(`${envName} must be an integer between ${min} and ${max}.`);
    return defaultValue;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    errors.push(`${envName} must be between ${min} and ${max}.`);
    return defaultValue;
  }
  return parsed;
}

function parseBooleanSetting(
  raw: string | undefined,
  defaultValue: boolean,
  envName: string,
  errors: string[],
): boolean {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  errors.push(`${envName} must be 'true' or 'false' when specified.`);
  return defaultValue;
}

function parseTrustedOrigins(raw: string | undefined, errors: string[]): readonly string[] {
  if (raw === undefined || raw.trim() === '') {
    errors.push('AUTH_TRUSTED_ORIGINS is required and must list explicit trusted origins.');
    return [];
  }

  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (entries.length === 0) {
    errors.push('AUTH_TRUSTED_ORIGINS must contain at least one explicit origin.');
    return [];
  }

  const validated: string[] = [];
  for (const origin of entries) {
    if (origin === '*' || origin.includes('*')) {
      errors.push('AUTH_TRUSTED_ORIGINS must never contain wildcard entries (*).');
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      errors.push(`AUTH_TRUSTED_ORIGINS contains invalid origin '${origin}'.`);
      continue;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      errors.push(`AUTH_TRUSTED_ORIGINS origin '${origin}' must use http: or https:.`);
      continue;
    }

    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      errors.push(
        `AUTH_TRUSTED_ORIGINS entry '${origin}' must not include a path, query, or hash.`,
      );
      continue;
    }

    if (!validated.includes(parsed.origin)) {
      validated.push(parsed.origin);
    }
  }

  return validated;
}

/**
 * Parses and validates all API runtime configuration fail-closed without ever including secret values in errors.
 */
export function loadAndValidateApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const errors: string[] = [];

  const parsedEnv = NodeEnvSchema.safeParse(env['NODE_ENV']?.trim() || undefined);
  const nodeEnv = parsedEnv.success ? parsedEnv.data : 'development';
  if (!parsedEnv.success) {
    errors.push("NODE_ENV must be one of 'development', 'test', or 'production'.");
  }

  const port = parseIntegerInRange(env['PORT'], 4000, 1, 65535, 'PORT', errors);

  const databaseUrl = env['DATABASE_URL']?.trim() ?? '';
  if (databaseUrl.length === 0) {
    errors.push('DATABASE_URL is required.');
  } else {
    try {
      const parsedDb = new URL(databaseUrl);
      if (parsedDb.protocol !== 'postgresql:' && parsedDb.protocol !== 'postgres:') {
        errors.push('DATABASE_URL must use postgresql:// or postgres:// protocol.');
      }
    } catch {
      errors.push('DATABASE_URL must be a valid PostgreSQL connection URL.');
    }
  }

  const jwtSecret = env['AUTH_JWT_SECRET'] ?? '';
  const trimmedSecret = jwtSecret.trim();
  if (trimmedSecret.length < MIN_JWT_SECRET_LENGTH) {
    errors.push(
      `AUTH_JWT_SECRET is required and must be at least ${MIN_JWT_SECRET_LENGTH} characters.`,
    );
  } else if (WEAK_SECRET_LITERALS.has(trimmedSecret.toLowerCase())) {
    errors.push('AUTH_JWT_SECRET must not use a known weak or placeholder value.');
  } else if (new Set(trimmedSecret).size < 8) {
    errors.push('AUTH_JWT_SECRET must contain sufficient character entropy.');
  }

  const jwtIssuer = env['AUTH_JWT_ISSUER']?.trim() ?? '';
  if (jwtIssuer.length === 0) {
    errors.push('AUTH_JWT_ISSUER is required and cannot be empty.');
  }

  const jwtAudience = env['AUTH_JWT_AUDIENCE']?.trim() ?? '';
  if (jwtAudience.length === 0) {
    errors.push('AUTH_JWT_AUDIENCE is required and cannot be empty.');
  }

  const accessTokenTtlSeconds = parseIntegerInRange(
    env['AUTH_ACCESS_TOKEN_TTL_SECONDS'],
    DEFAULT_ACCESS_TTL_SECONDS,
    MIN_ACCESS_TTL_SECONDS,
    MAX_ACCESS_TTL_SECONDS,
    'AUTH_ACCESS_TOKEN_TTL_SECONDS',
    errors,
  );

  const refreshSessionTtlSeconds = parseIntegerInRange(
    env['AUTH_REFRESH_SESSION_TTL_SECONDS'],
    DEFAULT_REFRESH_TTL_SECONDS,
    MIN_REFRESH_TTL_SECONDS,
    MAX_REFRESH_TTL_SECONDS,
    'AUTH_REFRESH_SESSION_TTL_SECONDS',
    errors,
  );

  const trustedOrigins = parseTrustedOrigins(env['AUTH_TRUSTED_ORIGINS'], errors);

  const cookieSecure = parseBooleanSetting(
    env['AUTH_COOKIE_SECURE'],
    nodeEnv === 'production',
    'AUTH_COOKIE_SECURE',
    errors,
  );

  if (nodeEnv === 'production' && !cookieSecure) {
    errors.push('AUTH_COOKIE_SECURE cannot be false when NODE_ENV=production.');
  }

  const requireOriginForCookiePost = parseBooleanSetting(
    env['AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST'],
    nodeEnv === 'production',
    'AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST',
    errors,
  );

  if (nodeEnv === 'production' && !requireOriginForCookiePost) {
    errors.push('AUTH_REQUIRE_ORIGIN_FOR_COOKIE_POST cannot be false when NODE_ENV=production.');
  }

  const authRateLimitTtlMs = parseIntegerInRange(
    env['AUTH_RATE_LIMIT_TTL_MS'],
    DEFAULT_RATE_LIMIT_TTL_MS,
    1000,
    3_600_000,
    'AUTH_RATE_LIMIT_TTL_MS',
    errors,
  );

  const authRateLimitMax = parseIntegerInRange(
    env['AUTH_RATE_LIMIT_MAX'],
    DEFAULT_RATE_LIMIT_MAX,
    1,
    10_000,
    'AUTH_RATE_LIMIT_MAX',
    errors,
  );

  const rawStorageRoot = env['FLOWFORGE_STORAGE_ROOT']?.trim() ?? '';
  let storageRoot: string | null = null;
  if (rawStorageRoot.length > 0) {
    try {
      storageRoot = validateStorageRootPath(rawStorageRoot);
    } catch (error) {
      errors.push(
        error instanceof DocumentStorageError
          ? error.message
          : 'FLOWFORGE_STORAGE_ROOT is invalid.',
      );
    }
  }

  const documentMaxBytes = parseIntegerInRange(
    env['DOCUMENT_MAX_BYTES'],
    DEFAULT_MAX_DOCUMENT_BYTES,
    1_024,
    52_428_800,
    'DOCUMENT_MAX_BYTES',
    errors,
  );

  const documentMaxPdfPages = parseIntegerInRange(
    env['DOCUMENT_MAX_PDF_PAGES'],
    DEFAULT_MAX_PDF_PAGES,
    1,
    2_000,
    'DOCUMENT_MAX_PDF_PAGES',
    errors,
  );

  if (errors.length > 0) {
    throw new Error(`Invalid FlowForge API configuration:\n- ${errors.join('\n- ')}`);
  }

  return Object.freeze({
    nodeEnv,
    port,
    databaseUrl,
    jwtSecret,
    jwtIssuer,
    jwtAudience,
    accessTokenTtlSeconds,
    refreshSessionTtlSeconds,
    trustedOrigins: Object.freeze([...trustedOrigins]),
    cookieSecure,
    requireOriginForCookiePost,
    authRateLimitTtlMs,
    authRateLimitMax,
    storageRoot,
    documentMaxBytes,
    documentMaxPdfPages,
    agent: Object.freeze({
      mode: readAgentMode({ FLOWFORGE_AGENT_MODE: env.FLOWFORGE_AGENT_MODE, NODE_ENV: nodeEnv }),
      limits: Object.freeze(readAgentLimits(env)),
    }),
  });
}

@Injectable()
export class ApiConfigService {
  public readonly values: ApiConfig;

  constructor(config?: ApiConfig) {
    this.values = config ?? loadAndValidateApiConfig(process.env);
  }
}
