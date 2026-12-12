import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthenticatedActorDto } from '@flowforge/contracts';
import { AuthRepository } from '@flowforge/database';
import type { Request } from 'express';
import { AuthTokenService } from '../auth-token.service.js';

export interface AuthenticatedRequest extends Request {
  actor?: AuthenticatedActorDto;
}

/**
 * Reusable authentication guard verifying Bearer JWT access tokens and resolving a
 * trusted server-side `AuthenticatedActorDto` strictly from verified token claims
 * and the live User record in PostgreSQL.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    @Inject(AuthTokenService) private readonly tokenService: AuthTokenService,
    @Inject(AuthRepository) private readonly authRepository: AuthRepository,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractBearerToken(request.headers['authorization']);
    if (!token) {
      throw new UnauthorizedException('Authentication required.');
    }

    const claims = await this.tokenService.verifyAccessToken(token);
    const user = await this.authRepository.findUserById(claims.userId);
    if (!user) {
      throw new UnauthorizedException('Authentication required.');
    }

    request.actor = Object.freeze({
      actorUserId: user.id,
      email: user.email,
      name: user.name,
      tokenId: claims.tokenId,
    });

    return true;
  }
}

export function extractBearerToken(authorizationHeader: unknown): string | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}
