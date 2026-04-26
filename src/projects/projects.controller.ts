import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
  Headers,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { ProjectsService } from './projects.service';
import { CreateProjectDto, UpdateProjectDto } from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators';
import { GithubService } from '../common/git/github.service';
import { BitbucketService } from '../common/git/bitbucket.service';
import { PrismaService } from '../prisma/prisma.service';

@ApiTags('projects')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('projects')
export class ProjectsController {
  constructor(
    private projectsService: ProjectsService,
    private githubService: GithubService,
    private bitbucketService: BitbucketService,
    private prisma: PrismaService,
  ) {}

  @Get('github/repos')
  @ApiOperation({ summary: 'List GitHub repositories' })
  async listGithubRepos(@CurrentUser() user: any) {
    // Fetch stored GitHub connection
    const connection = await this.prisma.userConnection.findUnique({
      where: {
        userId_provider: {
          userId: user.id,
          provider: 'github',
        },
      },
    });

    if (!connection) {
      return { error: 'GitHub account not connected', connected: false };
    }

    return this.githubService.listUserRepos(connection.accessToken);
  }

  @Get('bitbucket/repos')
  @ApiOperation({ summary: 'List Bitbucket repositories' })
  async listBitbucketRepos(@CurrentUser() user: any) {
    // Fetch stored Bitbucket connection
    const connection = await this.prisma.userConnection.findUnique({
      where: {
        userId_provider: {
          userId: user.id,
          provider: 'bitbucket',
        },
      },
    });

    if (!connection) {
      return { error: 'Bitbucket account not connected', connected: false };
    }

    return this.bitbucketService.listUserRepos(connection.accessToken);
  }

  // ... existing endpoints ...

  @Post()
  @ApiOperation({ summary: 'Create a new project' })
  create(@CurrentUser() user: any, @Body() dto: CreateProjectDto) {
    return this.projectsService.create(user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Get all projects for current user' })
  findAll(@CurrentUser() user: any) {
    return this.projectsService.findAll(user.id);
  }

  @Get('stats')
  @ApiOperation({ summary: 'Get project statistics' })
  getStats(@CurrentUser() user: any) {
    return this.projectsService.getStats(user.id);
  }

  @Post('detect-branch')
  @ApiOperation({ summary: 'Detect default branch for a repository' })
  async detectBranch(
    @CurrentUser() user: any,
    @Body() body: { repoUrl: string },
  ) {
    const { repoUrl } = body;
    const git = new (await import('../common/git/git.service')).GitService();
    const defaultBranch = await git.getDefaultBranch(repoUrl);
    return { defaultBranch };
  }

  @Post('detect-framework')
  @ApiOperation({ summary: 'AI-detect framework from repository contents' })
  async detectFramework(
    @CurrentUser() user: any,
    @Body() body: { repoUrl: string; branch?: string },
  ) {
    const { repoUrl, branch = 'main' } = body;
    const fs = await import('fs-extra');
    const path = await import('path');
    const os = await import('os');
    const { rimraf } = await import('rimraf');

    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'nexusops-detect-fw-'),
    );

    try {
      // Shallow clone to read package.json
      const simpleGit = (await import('simple-git')).default;
      const git = simpleGit();
      await git.clone(repoUrl, tempDir, [
        '--branch', branch,
        '--single-branch',
        '--depth', '1',
      ]);

      // Read package.json to detect framework
      const packageJsonPath = path.join(tempDir, 'package.json');
      let framework = 'STATIC';
      let confidence = 0.6;
      let detectedDeps: string[] = [];

      if (await fs.pathExists(packageJsonPath)) {
        const pkg = await fs.readJson(packageJsonPath);
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };

        if (deps['next']) {
          framework = 'NEXTJS';
          confidence = 0.95;
          detectedDeps = ['next'];
        } else if (deps['react'] && (deps['vite'] || deps['react-scripts'])) {
          framework = 'REACT';
          confidence = 0.92;
          detectedDeps = ['react', deps['vite'] ? 'vite' : 'react-scripts'];
        } else if (deps['react']) {
          framework = 'REACT';
          confidence = 0.85;
          detectedDeps = ['react'];
        } else if (deps['vue']) {
          framework = 'VUE';
          confidence = 0.92;
          detectedDeps = ['vue'];
        } else if (deps['@nestjs/core']) {
          framework = 'NODE';
          confidence = 0.95;
          detectedDeps = ['@nestjs/core'];
        } else if (deps['express']) {
          framework = 'NODE';
          confidence = 0.90;
          detectedDeps = ['express'];
        } else if (deps['fastify']) {
          framework = 'NODE';
          confidence = 0.90;
          detectedDeps = ['fastify'];
        } else if (pkg.scripts?.start || pkg.scripts?.build) {
          framework = 'NODE';
          confidence = 0.70;
          detectedDeps = Object.keys(deps).slice(0, 3);
        }
      } else if (
        await fs.pathExists(path.join(tempDir, 'index.php')) ||
        await fs.pathExists(path.join(tempDir, 'composer.json'))
      ) {
        framework = 'PHP';
        confidence = 0.90;
      } else if (await fs.pathExists(path.join(tempDir, 'index.html'))) {
        framework = 'STATIC';
        confidence = 0.85;
      }

      return {
        framework,
        confidence,
        detectedDependencies: detectedDeps,
        source: 'ai-analysis',
      };
    } catch (error: any) {
      return {
        framework: 'AUTO',
        confidence: 0,
        detectedDependencies: [],
        source: 'fallback',
        error: error.message,
      };
    } finally {
      try {
        await rimraf(tempDir);
      } catch { }
    }
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a project by ID' })
  findOne(@Param('id') id: string, @CurrentUser() user: any) {
    return this.projectsService.findOne(id, user.id);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update a project' })
  update(
    @Param('id') id: string,
    @CurrentUser() user: any,
    @Body() dto: UpdateProjectDto,
  ) {
    return this.projectsService.update(id, user.id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a project' })
  remove(@Param('id') id: string, @CurrentUser() user: any) {
    return this.projectsService.remove(id, user.id);
  }
}
