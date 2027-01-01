import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AgentController } from './agent.controller.js';

@Module({ imports: [AuthModule], controllers: [AgentController] })
export class AgentModule {}
