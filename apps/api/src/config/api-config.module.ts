import { Global, Module } from '@nestjs/common';
import { ApiConfigService } from './api-config.js';

@Global()
@Module({
  providers: [
    {
      provide: ApiConfigService,
      useFactory: () => new ApiConfigService(),
    },
  ],
  exports: [ApiConfigService],
})
export class ApiConfigModule {}
