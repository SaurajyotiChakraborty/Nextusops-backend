import { Module } from '@nestjs/common';
import { DeploymentsController } from './deployments.controller';
import { DeploymentsService } from './deployments.service';
import { DeploymentWorkerService } from './deployment-worker.service';
import { RealDeploymentWorkerService } from './real-deployment-worker.service';
import { GitModule } from '../common/git/git.module';
import { DockerModule } from '../docker/docker.module';

@Module({
  imports: [GitModule, DockerModule],
  controllers: [DeploymentsController],
  providers: [
    DeploymentsService,
    DeploymentWorkerService,
    RealDeploymentWorkerService,
  ],
  exports: [DeploymentsService, RealDeploymentWorkerService],
})
export class DeploymentsModule {}
