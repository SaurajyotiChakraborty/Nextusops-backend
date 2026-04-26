import { Module } from '@nestjs/common';
import {
  DockerSwarmProvider,
  INFRASTRUCTURE_PROVIDER,
} from './infrastructure.provider';
import { InfrastructureController } from './infrastructure.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { AIOpsModule } from '../ai-ops/ai-ops.module';

@Module({
  imports: [PrismaModule, AIOpsModule],
  controllers: [InfrastructureController],
  providers: [
    {
      provide: INFRASTRUCTURE_PROVIDER,
      useClass: DockerSwarmProvider,
    },
  ],
  exports: [INFRASTRUCTURE_PROVIDER],
})
export class InfrastructureModule {}
