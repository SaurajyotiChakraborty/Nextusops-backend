import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateDeploymentDto, UpdateDeploymentStatusDto } from './dto';
import { GitService } from '../common/git/git.service';
import { RealDeploymentWorkerService } from './real-deployment-worker.service';

@Injectable()
export class DeploymentsService {
  private readonly logger = new Logger(DeploymentsService.name);

  constructor(
    private prisma: PrismaService,
    private gitService: GitService,
    private realWorker: RealDeploymentWorkerService,
  ) {}

  async create(userId: string, dto: CreateDeploymentDto) {
    // Verify project access
    const project = await this.prisma.project.findUnique({
      where: { id: dto.projectId },
      include: {
        team: {
          include: { members: true },
        },
      },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    const hasAccess =
      project.userId === userId ||
      project.team?.members.some((m) => m.userId === userId);

    if (!hasAccess) {
      throw new ForbiddenException('Access denied');
    }

    let commitSha = dto.commitSha;
    let commitMessage = dto.commitMessage;
    const branch = dto.branch || project.branch;

    // FETCH REAL GIT DATA IF INITIAL OR MISSING
    if (
      (!commitSha || commitMessage === 'Initial deployment') &&
      project.repositoryUrl
    ) {
      try {
        this.logger.log(`Fetching latest commit for project ${project.name}`);
        const commit = await this.gitService.getLatestCommit(
          project.repositoryUrl,
          branch,
        );
        commitSha = commit.sha;
        commitMessage = commit.message;
        // author = commit.author; // We could store author if schema supported it
      } catch (error) {
        this.logger.warn(`Failed to fetch git commit: ${error.message}`);
        // Fallback to placeholder if fetch fails
        commitSha = commitSha || 'HEAD';
      }
    }

    const deployment = await this.prisma.deployment.create({
      data: {
        projectId: dto.projectId,
        commitSha: commitSha || 'HEAD',
        commitMessage: commitMessage || 'Manual deployment',
        branch: branch,
        status: 'PENDING',
        buildLogs: '🚀 Deployment initiated...\n',
      },
      include: {
        project: true,
      },
    });

    // Trigger background build process (non-blocking)
    this.processDeploymentAsync(deployment.id);

    return deployment;
  }

  /**
   * Process deployment in background (async, non-blocking)
   */
  private processDeploymentAsync(deploymentId: string) {
    // Use real Docker deployment worker
    this.realWorker.processDeployment(deploymentId).catch((error) => {
      this.logger.error(`Background deployment failed: ${error.message}`);
    });
  }

  async findByProject(projectId: string, userId: string) {
    // Verify access
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      include: {
        team: { include: { members: true } },
      },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    const hasAccess =
      project.userId === userId ||
      project.team?.members.some((m) => m.userId === userId);

    if (!hasAccess) {
      throw new ForbiddenException('Access denied');
    }

    return this.prisma.deployment.findMany({
      where: { projectId },
      include: {
        services: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string, userId: string) {
    const deployment = await this.prisma.deployment.findUnique({
      where: { id },
      include: {
        project: {
          include: {
            team: { include: { members: true } },
          },
        },
        services: true,
        logs: {
          take: 100,
          orderBy: { timestamp: 'desc' },
        },
      },
    });

    if (!deployment) {
      throw new NotFoundException('Deployment not found');
    }

    const hasAccess =
      deployment.project.userId === userId ||
      deployment.project.team?.members.some((m) => m.userId === userId);

    if (!hasAccess) {
      throw new ForbiddenException('Access denied');
    }

    return deployment;
  }

  async findOnePublic(id: string) {
    // Public endpoint - no auth check, just return deployment data
    const deployment = await this.prisma.deployment.findUnique({
      where: { id },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            framework: true,
            buildCommand: true,
            startCommand: true,
            repositoryUrl: true,
            branch: true,
          },
        },
        services: true,
      },
    });

    if (!deployment) {
      throw new NotFoundException('Deployment not found');
    }

    return deployment;
  }

  async updateStatus(id: string, dto: UpdateDeploymentStatusDto) {
    const deployment = await this.prisma.deployment.findUnique({
      where: { id },
    });

    if (!deployment) {
      throw new NotFoundException('Deployment not found');
    }

    const updateData: any = {
      status: dto.status,
    };

    if (dto.buildLogs) {
      updateData.buildLogs = dto.buildLogs;
    }

    if (dto.url) {
      updateData.url = dto.url;
    }

    if (dto.status === 'SUCCESS') {
      updateData.deployedAt = new Date();
    }

    return this.prisma.deployment.update({
      where: { id },
      data: updateData,
    });
  }

  async cancel(id: string, userId: string) {
    const deployment = await this.findOne(id, userId);

    if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(deployment.status)) {
      throw new ForbiddenException('Cannot cancel completed deployment');
    }

    return this.prisma.deployment.update({
      where: { id },
      data: { status: 'CANCELLED' },
    });
  }

  async rollback(projectId: string, deploymentId: string, userId: string) {
    const deployment = await this.findOne(deploymentId, userId);

    if (deployment.status !== 'SUCCESS') {
      throw new ForbiddenException('Can only rollback successful deployments');
    }

    // Create new deployment with same config
    return this.create(userId, {
      projectId,
      commitSha: deployment.commitSha,
      commitMessage: `Rollback to ${deployment.commitSha.slice(0, 7)}`,
      branch: deployment.branch,
    });
  }

  async getRecentDeployments(userId: string, limit = 10) {
    return this.prisma.deployment.findMany({
      where: {
        project: {
          OR: [
            { userId },
            {
              team: {
                members: {
                  some: { userId },
                },
              },
            },
          ],
        },
      },
      include: {
        project: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  async getRetryChain(deploymentId: string) {
    const deployment = await this.prisma.deployment.findUnique({
      where: { id: deploymentId },
      select: { parentDeploymentId: true },
    });

    if (!deployment) {
      throw new NotFoundException('Deployment not found');
    }

    const rootId = deployment.parentDeploymentId || deploymentId;

    return this.prisma.deployment.findMany({
      where: {
        OR: [{ id: rootId }, { parentDeploymentId: rootId }],
      },
      include: {
        project: {
          select: { id: true, name: true },
        },
      },
      orderBy: { retryCount: 'asc' },
    });
  }
}
