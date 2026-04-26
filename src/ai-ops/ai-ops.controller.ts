import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { AIOpsService } from './ai-ops.service';
import { SecurityScannerService } from './security-scanner.service';
import { AIChatService } from './ai-chat.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, Public } from '../auth/decorators';
import { PrismaService } from '../prisma/prisma.service';

@ApiTags('ai-ops')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('ai-ops')
export class AIOpsController {
  constructor(
    private aiOpsService: AIOpsService,
    private securityScanner: SecurityScannerService,
    private aiChatService: AIChatService,
    private prisma: PrismaService,
  ) {}

  @Get('recommendations')
  @ApiOperation({ summary: 'Get live AI-powered recommendations' })
  getRecommendations(@CurrentUser() user: any) {
    return this.aiOpsService.getRecommendations(user.id);
  }

  /* ── AI Chat Endpoints ─────────────────────── */

  @Public()
  @Get('chat/:deploymentId')
  @ApiOperation({ summary: 'Get chat history for a deployment' })
  async getChatHistory(@Param('deploymentId') deploymentId: string) {
    return this.aiChatService.getChatHistory(deploymentId);
  }

  @Public()
  @Post('chat/:deploymentId/init')
  @ApiOperation({ summary: 'Initialize AI chat for a deployment' })
  async initChat(@Param('deploymentId') deploymentId: string) {
    return this.aiChatService.initializeChat(deploymentId);
  }

  @Public()
  @Post('chat/:deploymentId/message')
  @ApiOperation({ summary: 'Send a message to AI assistant' })
  async sendMessage(
    @Param('deploymentId') deploymentId: string,
    @Body() body: { message: string },
  ) {
    return this.aiChatService.chat(deploymentId, body.message);
  }

  /* ── Security Scanning — Always instant ──────── */

  @Get('security/scan')
  @ApiOperation({
    summary:
      'Get security scan results for all projects — returns instantly, scans in background',
  })
  async scanAll(@CurrentUser() user: any) {
    const projects = await this.prisma.project.findMany({
      where: { userId: user.id },
      include: {
        deployments: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            containerId: true,
            services: { select: { containerId: true, name: true } },
          },
        },
      },
    });

    const results = [];

    for (const project of projects) {
      const deployment = project.deployments[0];
      if (!deployment) continue;

      const containerIds: string[] = [];
      if (deployment.containerId) containerIds.push(deployment.containerId);
      for (const svc of deployment.services) {
        if (svc.containerId) containerIds.push(svc.containerId);
      }

      // Always try cache first — instant response
      const cached = this.securityScanner.getCachedResult(project.id);
      if (cached) {
        results.push({
          ...cached,
          projectName: project.name,
          deploymentStatus: deployment.status,
          scanStatus: 'completed',
        });
      } else {
        // No cache — return placeholder, scan runs in background
        results.push({
          projectId: project.id,
          projectName: project.name,
          deploymentStatus: deployment.status,
          scanStatus: 'scanning',
          scannedAt: new Date().toISOString(),
          totalFindings: 0,
          criticalCount: 0,
          highCount: 0,
          mediumCount: 0,
          lowCount: 0,
          overallRisk: 'low',
          findings: [],
        });
      }

      // Always queue a background scan (will be de-duped by the service)
      this.securityScanner.queueScan(project.id, containerIds);
    }

    return results;
  }

  @Get('security/scan/:projectId')
  @ApiOperation({ summary: 'Get or trigger scan for a specific project' })
  async scanProject(@Param('projectId') projectId: string) {
    // Return cached result instantly if available
    const cached = this.securityScanner.getCachedResult(projectId);

    const deployment = await this.prisma.deployment.findFirst({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        containerId: true,
        services: { select: { containerId: true, name: true } },
      },
    });

    const containerIds: string[] = [];
    if (deployment?.containerId) containerIds.push(deployment.containerId);
    if (deployment?.services) {
      for (const svc of deployment.services) {
        if (svc.containerId) containerIds.push(svc.containerId);
      }
    }

    // Queue background scan
    this.securityScanner.queueScan(projectId, containerIds);

    if (cached) return { ...cached, scanStatus: 'completed' };

    return {
      projectId,
      scanStatus: 'scanning',
      scannedAt: new Date().toISOString(),
      totalFindings: 0,
      findings: [],
      overallRisk: 'low',
    };
  }

  /* ── Scan status polling ─────────────────────── */

  @Get('security/status/:scanId')
  @ApiOperation({ summary: 'Poll status of a queued scan' })
  async getScanStatus(@Param('scanId') scanId: string) {
    const job = this.securityScanner.getScanJob(scanId);
    if (!job) {
      return { error: 'Scan job not found', scanId };
    }
    return job;
  }
}
