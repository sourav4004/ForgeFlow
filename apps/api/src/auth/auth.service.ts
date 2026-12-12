import { randomUUID } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type {
  AuthTokenResponse,
  AuthUserDto,
  LoginRequestDto,
  RegisterRequestDto,
} from '@flowforge/contracts';
import { AuthRepository, type AuthUserRecord } from '@flowforge/database';
import { ApiConfigService } from '../config/api-config.js';
import { AuthTokenService } from './auth-token.service.js';
import { PasswordHasherService } from './password-hasher.service.js';

export interface AuthSessionIssuanceResult {
  readonly response: AuthTokenResponse;
  readonly refreshToken: string;
}

function toAuthUserDto(user: AuthUserRecord): AuthUserDto {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    createdAt: user.createdAt.toISOString(),
  };
}

/**
 * Coordinates user registration, constant-work login verification, short-lived JWT access tokens,
 * and atomic opaque refresh-token session lifecycle without leaking hashes or raw tokens.
 */
@Injectable()
export class AuthService {
  constructor(
    @Inject(AuthRepository) private readonly authRepository: AuthRepository,
    @Inject(PasswordHasherService) private readonly passwordHasher: PasswordHasherService,
    @Inject(AuthTokenService) private readonly tokenService: AuthTokenService,
    @Inject(ApiConfigService) private readonly configService: ApiConfigService,
  ) {}

  public async register(input: RegisterRequestDto): Promise<AuthSessionIssuanceResult> {
    const passwordHash = await this.passwordHasher.hashPassword(input.password);
    const refreshToken = this.tokenService.generateOpaqueRefreshToken();
    const tokenHash = this.tokenService.hashRefreshToken(refreshToken);
    const sessionId = randomUUID();
    const familyId = randomUUID();
    const expiresInMs = this.configService.values.refreshSessionTtlSeconds * 1000;

    const created = await this.authRepository.registerUserWithSession({
      email: input.email,
      name: input.name ?? null,
      passwordHash,
      sessionId,
      familyId,
      tokenHash,
      expiresInMs,
    });

    const issuedJwt = await this.tokenService.issueAccessToken(created.user.id);

    return {
      refreshToken,
      response: {
        accessToken: issuedJwt.accessToken,
        tokenType: 'Bearer',
        expiresInSeconds: issuedJwt.expiresInSeconds,
        user: toAuthUserDto(created.user),
      },
    };
  }

  public async login(input: LoginRequestDto): Promise<AuthSessionIssuanceResult> {
    const userWithCredentials = await this.authRepository.findCredentialsByEmail(input.email);
    const storedHash = userWithCredentials?.passwordHash ?? null;
    const isPasswordValid = await this.passwordHasher.verifyPassword(storedHash, input.password);

    if (!userWithCredentials || !isPasswordValid) {
      throw new UnauthorizedException('Invalid email or password.');
    }

    const refreshToken = this.tokenService.generateOpaqueRefreshToken();
    const tokenHash = this.tokenService.hashRefreshToken(refreshToken);
    const sessionId = randomUUID();
    const familyId = randomUUID();
    const expiresInMs = this.configService.values.refreshSessionTtlSeconds * 1000;

    await this.authRepository.createSessionForUser({
      userId: userWithCredentials.id,
      sessionId,
      familyId,
      tokenHash,
      expiresInMs,
    });

    const issuedJwt = await this.tokenService.issueAccessToken(userWithCredentials.id);

    return {
      refreshToken,
      response: {
        accessToken: issuedJwt.accessToken,
        tokenType: 'Bearer',
        expiresInSeconds: issuedJwt.expiresInSeconds,
        user: toAuthUserDto({
          id: userWithCredentials.id,
          email: userWithCredentials.email,
          name: userWithCredentials.name,
          createdAt: userWithCredentials.createdAt,
        }),
      },
    };
  }

  public async refreshSession(rawRefreshToken: string | null): Promise<AuthSessionIssuanceResult> {
    if (!rawRefreshToken) {
      throw new UnauthorizedException('Refresh session is missing or invalid.');
    }

    const currentTokenHash = this.tokenService.hashRefreshToken(rawRefreshToken);
    const nextRefreshToken = this.tokenService.generateOpaqueRefreshToken();
    const nextTokenHash = this.tokenService.hashRefreshToken(nextRefreshToken);
    const nextSessionId = randomUUID();
    const expiresInMs = this.configService.values.refreshSessionTtlSeconds * 1000;

    const rotation = await this.authRepository.rotateRefreshSession({
      currentTokenHash,
      newSessionId: nextSessionId,
      newTokenHash: nextTokenHash,
      expiresInMs,
    });

    if (rotation.status !== 'rotated') {
      throw new UnauthorizedException('Refresh session is invalid or expired.');
    }

    const issuedJwt = await this.tokenService.issueAccessToken(rotation.user.id);

    return {
      refreshToken: nextRefreshToken,
      response: {
        accessToken: issuedJwt.accessToken,
        tokenType: 'Bearer',
        expiresInSeconds: issuedJwt.expiresInSeconds,
        user: toAuthUserDto(rotation.user),
      },
    };
  }

  public async logout(rawRefreshToken: string | null): Promise<void> {
    if (!rawRefreshToken) {
      return;
    }

    let tokenHash: string;
    try {
      tokenHash = this.tokenService.hashRefreshToken(rawRefreshToken);
    } catch {
      return;
    }

    await this.authRepository.revokeSessionByTokenHash(tokenHash);
  }

  public async getAuthenticatedUser(userId: string): Promise<AuthUserDto> {
    const user = await this.authRepository.findUserById(userId);
    if (!user) {
      throw new UnauthorizedException('Authentication required.');
    }
    return toAuthUserDto(user);
  }
}
