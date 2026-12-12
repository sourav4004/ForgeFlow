import { Global, Module } from '@nestjs/common';
import { AuthRepository } from '@flowforge/database';
import { PrismaService } from './prisma.service.js';

@Global()
@Module({
  providers: [
    PrismaService,
    {
      provide: AuthRepository,
      useFactory: (prismaService: PrismaService) => new AuthRepository(prismaService.client),
      inject: [PrismaService],
    },
  ],
  exports: [PrismaService, AuthRepository],
})
export class DatabaseModule {}
