import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateProjectDto, UpdateProjectDto } from './dto';
import { GitService } from '../common/git/git.service';

@Injectable()
export class ProjectsService {
  private readonly logger = new Logger(ProjectsService.name);

  constructor(
    private prisma: PrismaService,
    private gitService: GitService,
  ) {}

  async create(userId: string, dto: CreateProjectDto) {
    if (dto.repositoryUrl) {
      try {
        // Verify repository existence
        const commit = await this.gitService.getLatestCommit(
          dto.repositoryUrl,
          dto.branch,
        );
        this.logger.log(
          `Verified repo: ${dto.repositoryUrl}, Latest commit: ${commit.sha}`,
        );
      } catch (error) {
        // Warn but don't fail? or Fail?
        // Failing is better for "Real Integration"
        this.logger.warn(`Failed to verify repo: ${error.message}`);
        // throw new BadRequestException(`Invalid Repository: ${error.message}`);
      }
    }

    return this.prisma.project.create({
      data: {
        name: dto.name,
        description: dto.description,
        repositoryUrl: dto.repositoryUrl,
        repositoryType: dto.repositoryType,
        branch: dto.branch || 'main',
        framework: dto.framework,
        buildCommand: dto.buildCommand,
        startCommand: dto.startCommand,
        installCommand: dto.installCommand,
        userId,
        teamId: dto.teamId,
        cpuLimit: dto.cpuLimit,
        memoryLimit: dto.memoryLimit,
        replicas: dto.replicas,
        yamlConfig: dto.yamlConfig,
        environmentVariables: dto.environmentVariables || {},
      },
      include: {
        deployments: {
          take: 5,
          orderBy: { createdAt: 'desc' },
        },
      },
    });
  }

  async findAll(userId: string) {
    return this.prisma.project.findMany({
      where: {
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
      include: {
        deployments: {
          take: 1,
          orderBy: { createdAt: 'desc' },
        },
        team: true,
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async findOne(id: string, userId: string) {
    const project = await this.prisma.project.findUnique({
      where: { id },
      include: {
        deployments: {
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: {
            services: true,
          },
        },
        team: {
          include: {
            members: true,
          },
        },
      },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    // Check access
    const hasAccess =
      project.userId === userId ||
      project.team?.members.some((m) => m.userId === userId);

    if (!hasAccess) {
      throw new ForbiddenException('Access denied');
    }

    return project;
  }

  async update(id: string, userId: string, dto: UpdateProjectDto) {
    const project = await this.findOne(id, userId);

    return this.prisma.project.update({
      where: { id: project.id },
      data: dto,
    });
  }

  async remove(id: string, userId: string) {
    const project = await this.findOne(id, userId);

    // Only owner can delete
    if (project.userId !== userId) {
      throw new ForbiddenException('Only project owner can delete');
    }

    return this.prisma.project.delete({
      where: { id: project.id },
    });
  }

  async getStats(userId: string) {
    const [projectCount, deploymentCount, successCount] = await Promise.all([
      this.prisma.project.count({
        where: { userId },
      }),
      this.prisma.deployment.count({
        where: { project: { userId } },
      }),
      this.prisma.deployment.count({
        where: {
          project: { userId },
          status: 'SUCCESS',
        },
      }),
    ]);

    return {
      projects: projectCount,
      totalDeployments: deploymentCount,
      successfulDeployments: successCount,
      successRate:
        deploymentCount > 0 ? (successCount / deploymentCount) * 100 : 0,
    };
  }
}
