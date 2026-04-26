import { Injectable, Logger } from '@nestjs/common';

export interface BitbucketRepo {
  uuid: string;
  name: string;
  full_name: string;
  description: string | null;
  links: {
    html: { href: string };
    clone: { href: string; name: string }[];
  };
  mainbranch: { name: string } | null;
  updated_on: string | null;
  language: string | null;
  is_private: boolean;
}

@Injectable()
export class BitbucketService {
  private readonly logger = new Logger(BitbucketService.name);
  private readonly baseUrl = 'https://api.bitbucket.org/2.0';

  /**
   * List repositories for the authenticated user.
   * @param accessToken Bitbucket Access Token (OAuth)
   */
  async listUserRepos(accessToken: string) {
    if (accessToken.startsWith('mock_')) {
      return [
        {
          id: 'uuid-mock-1',
          name: 'mock-bitbucket-repo',
          full_name: 'mockuser/mock-bitbucket-repo',
          description: 'A mock bitbucket repository',
          html_url: 'https://bitbucket.org/mockuser/mock-bitbucket-repo',
          clone_url: 'https://bitbucket.org/mockuser/mock-bitbucket-repo.git',
          default_branch: 'master',
          updated_at: new Date().toISOString(),
          language: 'Java',
          private: true,
          provider: 'bitbucket',
        },
      ];
    }

    try {
      // Bitbucket API v2: List repositories where the user has access
      // role=member is a good default, or role=contributor
      const response = await fetch(
        `${this.baseUrl}/repositories?role=member&sort=-updated_on`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
          },
        },
      );

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(
          `Bitbucket API error: ${response.status} - ${errorText}`,
        );
      }

      const data = await response.json();

      // Map to valid structure
      return data.values.map((repo: any) => ({
        id: repo.uuid,
        name: repo.name,
        full_name: repo.full_name,
        description: repo.description,
        html_url: repo.links.html.href,
        clone_url:
          repo.links.clone.find((c: any) => c.name === 'https')?.href || '',
        default_branch: repo.mainbranch?.name || 'master',
        updated_at: repo.updated_on,
        language: repo.language,
        private: repo.is_private,
        provider: 'bitbucket',
      }));
    } catch (error) {
      this.logger.error(`Failed to list Bitbucket repos: ${error.message}`);
      // Return empty array or throw? Throwing allows frontend to see error.
      throw error;
    }
  }
}
