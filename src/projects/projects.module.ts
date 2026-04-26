import { Module } from '@nestjs/common';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';
import { GitModule } from '../common/git/git.module';

@Module({
  controllers: [ProjectsController],
  providers: [ProjectsService],
  imports: [GitModule],
  exports: [ProjectsService],
})
export class ProjectsModule {}
