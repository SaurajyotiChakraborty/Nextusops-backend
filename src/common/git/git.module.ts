import { Module } from '@nestjs/common';
import { GitService } from './git.service';
import { GithubService } from './github.service';
import { BitbucketService } from './bitbucket.service';

@Module({
  providers: [GitService, GithubService, BitbucketService],
  exports: [GitService, GithubService, BitbucketService],
})
export class GitModule {}
