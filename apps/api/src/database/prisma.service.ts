import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { createPrismaClient, type PrismaClient } from '@flowforge/database';
import { ApiConfigService } from '../config/api-config.js';

@Injectable()
export class PrismaService implements OnModuleDestroy {
  public readonly client: PrismaClient;

  constructor(@Inject(ApiConfigService) configService: ApiConfigService) {
    this.client = createPrismaClient({
      connectionString: configService.values.databaseUrl,
    });
  }

  public async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}
