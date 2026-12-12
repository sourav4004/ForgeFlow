import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiConfigService } from '../config/api-config.js';
import {
  AUTH_JWT_ALGORITHM,
  MAX_BEARER_TOKEN_LENGTH,
  MAX_OPAQUE_REFRESH_TOKEN_LENGTH,
  MIN_OPAQUE_REFRESH_TOKEN_LENGTH,
} from './auth.constants.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface VerifiedAccessTokenClaims {
  readonly userId: string;
  readonly tokenId: string;
}

export interface IssuedAccessToken {
  readonly accessToken: string;
  readonly expiresInSeconds: number;
  readonly tokenId: string;
}

interface RawJwtPayload {
  sub?: unknown;
  jti?: unknown;
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
}

@Injectable()
export class AuthTokenService {
  constructor(
    @Inject(JwtService) private readonly jwtService: JwtService,
    @Inject(ApiConfigService) private readonly configService: ApiConfigService,
  ) {}

  public async issueAccessToken(userId: string): Promise<IssuedAccessToken> {
    const tokenId = randomUUID();
    const { jwtSecret, jwtIssuer, jwtAudience, accessTokenTtlSeconds } = this.configService.values;

    const accessToken = await this.jwtService.signAsync(
      { sub: userId },
      {
        secret: jwtSecret,
        algorithm: AUTH_JWT_ALGORITHM,
        issuer: jwtIssuer,
        audience: jwtAudience,
        expiresIn: accessTokenTtlSeconds,
        jwtid: tokenId,
      },
    );

    return {
      accessToken,
      expiresInSeconds: accessTokenTtlSeconds,
      tokenId,
    };
  }

  public async verifyAccessToken(token: string): Promise<VerifiedAccessTokenClaims> {
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_BEARER_TOKEN_LENGTH) {
      throw new UnauthorizedException('Invalid or expired access token.');
    }

    const segments = token.split('.');
    if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
      throw new UnauthorizedException('Invalid or expired access token.');
    }

    let parsedHeader: Record<string, unknown>;
    try {
      const headerJson = Buffer.from(segments[0], 'base64url').toString('utf8');
      const headerValue: unknown = JSON.parse(headerJson);
      if (typeof headerValue !== 'object' || headerValue === null || Array.isArray(headerValue)) {
        throw new Error('Malformed JWT header.');
      }
      parsedHeader = headerValue as Record<string, unknown>;
    } catch {
      throw new UnauthorizedException('Invalid or expired access token.');
    }

    if (
      parsedHeader['alg'] !== AUTH_JWT_ALGORITHM ||
      (parsedHeader['typ'] !== undefined && parsedHeader['typ'] !== 'JWT')
    ) {
      throw new UnauthorizedException('Invalid or expired access token.');
    }

    const { jwtSecret, jwtIssuer, jwtAudience } = this.configService.values;

    let payload: RawJwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<RawJwtPayload>(token, {
        secret: jwtSecret,
        algorithms: [AUTH_JWT_ALGORITHM],
        issuer: jwtIssuer,
        audience: jwtAudience,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired access token.');
    }

    if (
      typeof payload.sub !== 'string' ||
      !UUID_PATTERN.test(payload.sub) ||
      typeof payload.jti !== 'string' ||
      !UUID_PATTERN.test(payload.jti)
    ) {
      throw new UnauthorizedException('Invalid or expired access token.');
    }

    return {
      userId: payload.sub,
      tokenId: payload.jti,
    };
  }

  public generateOpaqueRefreshToken(): string {
    return randomBytes(32).toString('base64url');
  }

  public hashRefreshToken(rawToken: string): string {
    if (
      typeof rawToken !== 'string' ||
      rawToken.length < MIN_OPAQUE_REFRESH_TOKEN_LENGTH ||
      rawToken.length > MAX_OPAQUE_REFRESH_TOKEN_LENGTH ||
      !/^[A-Za-z0-9_-]+$/.test(rawToken)
    ) {
      throw new UnauthorizedException('Invalid refresh session token.');
    }

    return createHash('sha256').update(rawToken, 'utf8').digest('hex');
  }
}
