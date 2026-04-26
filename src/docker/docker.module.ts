import { Module } from '@nestjs/common';
import { DockerService } from './docker.service';
import { PortManagerService } from './port-manager.service';
import { DockerfileGeneratorService } from './dockerfile-generator.service';

@Module({
  providers: [DockerService, PortManagerService, DockerfileGeneratorService],
  exports: [DockerService, PortManagerService, DockerfileGeneratorService],
})
export class DockerModule {}
