import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ApiConfigService } from '../config/api-config.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { AuthTokenService } from './auth-token.service.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { OriginValidationGuard } from './guards/origin-validation.guard.js';
import { PasswordHasherService } from './password-hasher.service.js';
import { AUTH_JWT_ALGORITHM } from './auth.constants.js';

@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [ApiConfigService],
      useFactory: (configService: ApiConfigService) => ({
        secret: configService.values.jwtSecret,
        signOptions: {
          algorithm: AUTH_JWT_ALGORITHM,
          issuer: configService.values.jwtIssuer,
          audience: configService.values.jwtAudience,
          expiresIn: configService.values.accessTokenTtlSeconds,
        },
        verifyOptions: {
          algorithms: [AUTH_JWT_ALGORITHM],
          issuer: configService.values.jwtIssuer,
          audience: configService.values.jwtAudience,
        },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    PasswordHasherService,
    AuthTokenService,
    AuthService,
    JwtAuthGuard,
    OriginValidationGuard,
  ],
  exports: [JwtAuthGuard, AuthTokenService, PasswordHasherService, OriginValidationGuard],
})
export class AuthModule {}
