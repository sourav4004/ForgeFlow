import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { AgentModule } from './agent/agent.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ApiConfigService } from './config/api-config.js';
import { ApiConfigModule } from './config/api-config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { ExecutionsModule } from './executions/executions.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { WorkflowsModule } from './workflows/workflows.module.js';
import { WorkspacesModule } from './workspaces/workspaces.module.js';

@Module({
  imports: [
    ApiConfigModule,
    DatabaseModule,
    ThrottlerModule.forRootAsync({
      inject: [ApiConfigService],
      useFactory: (configService: ApiConfigService) => ({
        throttlers: [
          {
            name: 'default',
            ttl: configService.values.authRateLimitTtlMs,
            limit: configService.values.authRateLimitMax,
          },
        ],
      }),
    }),
    HealthModule,
    AuthModule,
    WorkspacesModule,
    WorkflowsModule,
    ExecutionsModule,
    DocumentsModule,
    AgentModule,
  ],
})
export class AppModule {}
