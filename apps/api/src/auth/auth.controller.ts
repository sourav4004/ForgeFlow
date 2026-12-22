import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import {
  type AuthenticatedActorDto,
  type AuthLogoutResponse,
  type AuthTokenResponse,
  type AuthUserDto,
  type LoginRequestDto,
  LoginRequestSchema,
  type RegisterRequestDto,
  RegisterRequestSchema,
} from '@flowforge/contracts';
import type { Request, Response } from 'express';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { ApiConfigService } from '../config/api-config.js';
import { AUTH_REFRESH_COOKIE_NAME } from './auth.constants.js';
import {
  buildClearRefreshCookieOptions,
  buildRefreshCookieOptions,
  extractRefreshTokenFromRequest,
} from './auth-cookie.utils.js';
import { AuthService } from './auth.service.js';
import { CurrentActor } from './decorators/current-actor.decorator.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { OriginValidationGuard } from './guards/origin-validation.guard.js';

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(ApiConfigService) private readonly configService: ApiConfigService,
  ) {}

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(ThrottlerGuard, OriginValidationGuard)
  public async register(
    @Body(new ZodValidationPipe(RegisterRequestSchema)) body: RegisterRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthTokenResponse> {
    const result = await this.authService.register(body);
    response.cookie(
      AUTH_REFRESH_COOKIE_NAME,
      result.refreshToken,
      buildRefreshCookieOptions(this.configService.values),
    );
    return result.response;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard, OriginValidationGuard)
  public async login(
    @Body(new ZodValidationPipe(LoginRequestSchema)) body: LoginRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthTokenResponse> {
    const result = await this.authService.login(body);
    response.cookie(
      AUTH_REFRESH_COOKIE_NAME,
      result.refreshToken,
      buildRefreshCookieOptions(this.configService.values),
    );
    return result.response;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard, OriginValidationGuard)
  public async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthTokenResponse> {
    const rawRefreshToken = extractRefreshTokenFromRequest(request);
    try {
      const result = await this.authService.refreshSession(rawRefreshToken);
      response.cookie(
        AUTH_REFRESH_COOKIE_NAME,
        result.refreshToken,
        buildRefreshCookieOptions(this.configService.values),
      );
      return result.response;
    } catch (error) {
      response.clearCookie(
        AUTH_REFRESH_COOKIE_NAME,
        buildClearRefreshCookieOptions(this.configService.values),
      );
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(OriginValidationGuard)
  public async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthLogoutResponse> {
    const rawRefreshToken = extractRefreshTokenFromRequest(request);
    await this.authService.logout(rawRefreshToken);
    response.clearCookie(
      AUTH_REFRESH_COOKIE_NAME,
      buildClearRefreshCookieOptions(this.configService.values),
    );
    return { success: true };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  public async me(@CurrentActor() actor: AuthenticatedActorDto): Promise<AuthUserDto> {
    return this.authService.getAuthenticatedUser(actor.actorUserId);
  }
}
