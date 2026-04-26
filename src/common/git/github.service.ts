import { Injectable, Logger } from '@nestjs/common';
import { Octokit } from '@octokit/rest';

export interface GithubRepo {
  id: number;
  name: string;
  full_name: string;
  description: string | null;
  html_url: string; // Browser URL
  clone_url: string; // Git Clone URL
  default_branch: string;
  updated_at: string | null;
  language: string | null;
  private: boolean;
}

@Injectable()
export class GithubService {
  private readonly logger = new Logger(GithubService.name);

  /**
   * List repositories for the authenticated user.
   * @param accessToken GitHub Access Token (OAuth or PAT)
   */
  async listUserRepos(accessToken: string): Promise<any[]> {
    if (accessToken.startsWith('mock_')) {
      return [
        {
          id: 1,
          name: 'mock-frontend-app',
          full_name: 'mockuser/mock-frontend-app',
          description: 'A mock frontend application for testing deployments',
          html_url: 'https://github.com/mockuser/mock-frontend-app',
          clone_url: 'https://github.com/mockuser/mock-frontend-app.git',
          default_branch: 'main',
          updated_at: new Date().toISOString(),
          language: 'TypeScript',
          private: false,
        },
        {
          id: 2,
          name: 'mock-backend-api',
          full_name: 'mockuser/mock-backend-api',
          description: 'A backend API for the mock app',
          html_url: 'https://github.com/mockuser/mock-backend-api',
          clone_url: 'https://github.com/mockuser/mock-backend-api.git',
          default_branch: 'main',
          updated_at: new Date().toISOString(),
          language: 'Python',
          private: true,
        },
      ];
    }

    try {
      const octokit = new Octokit({
        auth: accessToken,
      });

      // List repos for the authenticated user
      const response = await octokit.repos.listForAuthenticatedUser({
        sort: 'updated',
        per_page: 100,
        type: 'all', // owner, collaborator, organization_member
      });

      return response.data.map((repo) => ({
        id: repo.id,
        name: repo.name,
        full_name: repo.full_name,
        description: repo.description,
        html_url: repo.html_url,
        clone_url: repo.clone_url,
        default_branch: repo.default_branch,
        updated_at: repo.updated_at,
        language: repo.language,
        private: repo.private,
      }));
    } catch (error) {
      this.logger.error(`Failed to list GitHub repos: ${error.message}`);
      throw error;
    }
  }

  /**
   * List public repositories for a specific user (no token needed, but rate limited)
   */
  async listPublicRepos(username: string): Promise<GithubRepo[]> {
    try {
      const octokit = new Octokit(); // No auth

      const response = await octokit.repos.listForUser({
        username,
        type: 'owner',
        sort: 'updated',
        per_page: 100,
      });

      return response.data.map((repo) => ({
        id: repo.id,
        name: repo.name,
        full_name: repo.full_name,
        description: repo.description,
        html_url: repo.html_url,
        clone_url: repo.clone_url,
        default_branch: repo.default_branch,
        updated_at: repo.updated_at,
        language: repo.language,
        private: repo.private,
      }));
    } catch (error) {
      this.logger.error(
        `Failed to list public repos for ${username}: ${error.message}`,
      );
      throw error;
    }
  }
}
