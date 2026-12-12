import { createParamDecorator, type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import type { AuthenticatedActorDto } from '@flowforge/contracts';
import type { AuthenticatedRequest } from '../guards/jwt-auth.guard.js';

/**
 * Extracts the server-verified `AuthenticatedActorDto` attached by `JwtAuthGuard`.
 * Fails closed if invoked outside a guarded route context.
 */
export const CurrentActor = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedActorDto => {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.actor) {
      throw new UnauthorizedException('Authentication required.');
    }
    return request.actor;
  },
);
