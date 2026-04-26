import { Injectable, Logger } from '@nestjs/common';
import simpleGit from 'simple-git';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { rimraf } from 'rimraf';

export interface CommitInfo {
  sha: string;
  message: string;
  author: string;
  date: string;
  branch: string;
}

@Injectable()
export class GitService {
  private readonly logger = new Logger(GitService.name);

  async getLatestCommit(repoUrl: string, branch = 'main'): Promise<CommitInfo> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusops-git-'));

    try {
      this.logger.log(
        `Fetching latest commit for ${repoUrl} (${branch}) in ${tempDir}`,
      );
      const git = simpleGit(tempDir);

      // Initialize and fetch shallow
      await git.init();
      await git.addRemote('origin', repoUrl);
      await git.fetch('origin', branch, { '--depth': 1 });

      // Get log
      const log = await git.log(['origin/' + branch, '-n', '1']);

      if (!log.latest) {
        throw new Error('No commits found');
      }

      return {
        sha: log.latest.hash,
        message: log.latest.message,
        author: log.latest.author_name,
        date: log.latest.date,
        branch: branch,
      };
    } catch (error) {
      this.logger.error(`Failed to fetch commit: ${error.message}`);
      throw error;
    } finally {
      // Cleanup
      try {
        await rimraf(tempDir);
      } catch (cleanupError) {
        this.logger.warn(
          `Failed to verify cleanup of temp dir: ${cleanupError}`,
        );
      }
    }
  }

  /**
   * Clone repository to a specific directory
   */
  async cloneRepository(
    repoUrl: string,
    targetDir: string,
    branch = 'main',
  ): Promise<void> {
    this.logger.log(`Cloning ${repoUrl} (${branch}) to ${targetDir}`);

    try {
      const git = simpleGit();
      await git.clone(repoUrl, targetDir, [
        '--branch',
        branch,
        '--single-branch',
        '--depth',
        '1',
      ]);
      this.logger.log(`Successfully cloned repository to ${targetDir}`);
    } catch (error) {
      this.logger.error(`Failed to clone repository: ${error.message}`);
      throw error;
    }
  }

  /**
   * Detect default branch (main or master)
   */
  async getDefaultBranch(repoUrl: string): Promise<string> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusops-branch-'));

    try {
      this.logger.log(`Detecting default branch for ${repoUrl}`);
      const git = simpleGit(tempDir);

      // Initialize and get remote info
      await git.init();
      await git.addRemote('origin', repoUrl);

      // List remote branches
      const remoteInfo = await git.listRemote(['--heads', 'origin']);

      // Check for main first, then master
      if (remoteInfo.includes('refs/heads/main')) {
        this.logger.log('Detected default branch: main');
        return 'main';
      } else if (remoteInfo.includes('refs/heads/master')) {
        this.logger.log('Detected default branch: master');
        return 'master';
      }

      // Fallback: try to get HEAD
      const headInfo = await git.listRemote(['--symref', 'HEAD', 'origin']);
      const match = headInfo.match(/ref: refs\/heads\/(\S+)/);
      if (match) {
        this.logger.log(`Detected default branch: ${match[1]}`);
        return match[1];
      }

      // Default fallback
      this.logger.warn('Could not detect default branch, defaulting to main');
      return 'main';
    } catch (error) {
      this.logger.error(`Failed to detect default branch: ${error.message}`);
      return 'main'; // Fallback to main
    } finally {
      // Cleanup
      try {
        await rimraf(tempDir);
      } catch (cleanupError) {
        this.logger.warn(`Failed to cleanup temp dir: ${cleanupError}`);
      }
    }
  }
}
