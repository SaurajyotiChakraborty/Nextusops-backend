import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  Inject,
  UseGuards,
  Sse,
  MessageEvent,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { ErrorAnalyzerService } from '../ai-ops/error-analyzer.service';
import {
  InfrastructureProvider,
  INFRASTRUCTURE_PROVIDER,
} from './infrastructure.provider';
import {
  Observable,
  interval,
  switchMap,
  from,
  map,
  catchError,
  of,
  startWith,
} from 'rxjs';

@ApiTags('infrastructure')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('infrastructure')
export class InfrastructureController {
  constructor(
    @Inject(INFRASTRUCTURE_PROVIDER)
    private readonly provider: InfrastructureProvider,
    private readonly prisma: PrismaService,
    private readonly errorAnalyzer: ErrorAnalyzerService,
  ) {}

  /* ── Service Listing ─────────────────────── */

  @Get('services')
  @ApiOperation({ summary: 'List all managed services' })
  async listServices() {
    return this.provider.listServices();
  }

  @Get('services/:serviceName')
  @ApiOperation({ summary: 'Get service status' })
  async getServiceStatus(@Param('serviceName') serviceName: string) {
    return this.provider.getServiceStatus(serviceName);
  }

  @Post('services/:serviceName/scale')
  @ApiOperation({ summary: 'Scale a service' })
  async scaleService(
    @Param('serviceName') serviceName: string,
    @Body() body: { replicas: number },
  ) {
    await this.provider.scaleService({ serviceName, replicas: body.replicas });
    return { success: true, serviceName, replicas: body.replicas };
  }

  /* ── Metrics ──────────────────────────────── */

  @Get('metrics/:projectId')
  @ApiOperation({ summary: 'Get metrics for a project' })
  async getProjectMetrics(
    @Param('projectId') projectId: string,
    @Query('hours') hours?: number,
  ) {
    // Get latest deployment for this project
    const deployment = (await this.prisma.deployment.findFirst({
      where: { projectId, status: 'SUCCESS' },
      orderBy: { createdAt: 'desc' },
      include: { services: true, project: true },
    })) as any;

    if (!deployment) return { stored: [], live: {} };

    // Get live metrics from each service (or synthesize one for legacy deployments)
    const liveMetrics: Record<string, any> = {};

    if (deployment.services.length > 0) {
      for (const svc of deployment.services) {
        try {
          // Use containerId if available, fallback to name
          const id = svc.containerId || svc.name;
          liveMetrics[svc.name] = await this.provider.getServiceMetrics(id);
        } catch {
          liveMetrics[svc.name] = [];
        }
      }
    } else {
      // Legacy deployment fallback
      const synthesizedName = `${deployment.project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-')}-web`;
      const id = deployment.containerId || synthesizedName;
      try {
        liveMetrics[synthesizedName] =
          await this.provider.getServiceMetrics(id);
      } catch {
        liveMetrics[synthesizedName] = [];
      }
    }

    return { stored: [], live: liveMetrics };
  }

  /* ── Real-Time SSE Monitoring ──────────────── */

  @Get('monitor/:projectId')
  @ApiOperation({
    summary: 'Server-Sent Events stream for live service metrics',
  })
  @Sse()
  monitorProject(
    @Param('projectId') projectId: string,
  ): Observable<MessageEvent> {
    // Emit metrics every 5 seconds
    return interval(5000).pipe(
      startWith(0),
      switchMap(() =>
        from(this.getProjectMonitoringData(projectId)).pipe(
          catchError((err) => of({ error: err.message, services: [] })),
        ),
      ),
      map((data) => ({
        data,
        type: 'metrics',
      })),
    );
  }

  private async getProjectMonitoringData(projectId: string) {
    const deployment = (await this.prisma.deployment.findFirst({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      include: { services: true, project: true },
    })) as any;

    if (!deployment) {
      return { services: [], deployment: null };
    }

    const serviceData = [];
    const isLegacy = deployment.services.length === 0;
    const baseServices = isLegacy
      ? [
          {
            id: deployment.id,
            name: `${deployment.project?.name?.toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'app'}-web`,
            type: 'WEB',
            status: deployment.status === 'SUCCESS' ? 'RUNNING' : 'STOPPED',
            replicas: deployment.replicas || 1,
            port: deployment.containerPort || 3000,
            url: deployment.url,
            containerId: deployment.containerId,
          },
        ]
      : deployment.services;

    for (const svc of baseServices) {
      try {
        const identifier = svc.containerId || svc.name;
        const [status, metrics] = await Promise.all([
          this.provider.getServiceStatus(svc.name).catch(() => null),
          this.provider.getServiceMetrics(identifier).catch(() => []),
        ]);

        const latestMetric = metrics[0];
        serviceData.push({
          id: svc.id,
          name: svc.name,
          type: svc.type || 'WEB',
          status: status?.status || svc.status,
          health:
            status?.health ||
            (deployment.status === 'SUCCESS' ? 'healthy' : 'unknown'),
          replicas: status?.replicas || svc.replicas,
          port: svc.port,
          url: svc.url,
          uptime: svc.uptime || null,
          cpu: latestMetric?.cpuPercent || 0,
          memoryMB: latestMetric?.memoryUsageMB || 0,
          memoryLimitMB: latestMetric?.memoryLimitMB || 512,
          networkRx: latestMetric?.networkRxBytes || 0,
          networkTx: latestMetric?.networkTxBytes || 0,
        });
      } catch {
        serviceData.push({
          id: svc.id,
          name: svc.name,
          type: svc.type || 'WEB',
          status: svc.status,
          health: 'unknown',
          replicas: svc.replicas,
          port: svc.port,
          url: svc.url,
          uptime: svc.uptime || null,
          cpu: 0,
          memoryMB: 0,
          memoryLimitMB: 512,
          networkRx: 0,
          networkTx: 0,
        });
      }
    }

    return {
      deployment: {
        id: deployment.id,
        status: deployment.status,
        buildTime: deployment.buildTime,
        url: deployment.url,
        cpuLimit: deployment.cpuLimit,
        memoryLimit: deployment.memoryLimit,
        replicas: deployment.replicas,
      },
      services: serviceData,
      timestamp: new Date().toISOString(),
    };
  }

  /* ── AI Error Analysis ────────────────────── */

  @Get('analyze-error/:deploymentId')
  @ApiOperation({
    summary: 'AI-powered error analysis for a failed deployment',
  })
  async analyzeDeploymentError(@Param('deploymentId') deploymentId: string) {
    const deployment = await this.prisma.deployment.findUnique({
      where: { id: deploymentId },
      select: {
        id: true,
        status: true,
        buildLogs: true,
        dockerImage: true,
        containerId: true,
      },
    });

    if (!deployment) {
      return { error: 'Deployment not found' };
    }

    // Analyze with our error analyzer (rules → Gemini → fallback)
    const analysis = await this.errorAnalyzer.analyze(
      deployment.buildLogs || '',
      undefined,
      deployment.status === 'FAILED' ? 'Deployment failed' : undefined,
    );

    return {
      deploymentId,
      status: deployment.status,
      analysis,
    };
  }

  @Post('analyze-logs')
  @ApiOperation({ summary: 'Analyze arbitrary logs for errors' })
  async analyzeLogs(
    @Body() body: { logs: string; exitCode?: number; errorMessage?: string },
  ) {
    const analysis = await this.errorAnalyzer.analyze(
      body.logs,
      body.exitCode,
      body.errorMessage,
    );
    return analysis;
  }

  @Post('analyze-success')
  @ApiOperation({ summary: 'AI-powered health insight for a running service' })
  async analyzeSuccess(
    @Body()
    body: {
      serviceName: string;
      cpu: number;
      memoryMB: number;
      memoryLimitMB: number;
      uptime: number | null;
      buildTime: number | null;
      status: string;
      replicas: number;
    },
  ) {
    const analysis = await this.errorAnalyzer.analyzeSuccess(body);
    return analysis;
  }

  /* ── Logs ──────────────────────────────────── */

  @Get('logs/:projectId')
  @ApiOperation({ summary: 'Get recent logs for a project' })
  async getProjectLogs(
    @Param('projectId') projectId: string,
    @Query('tail') tail?: number,
  ) {
    // Get latest deployment's build logs
    const deployment = await this.prisma.deployment.findFirst({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      select: {
        buildLogs: true,
        status: true,
        services: { select: { name: true } },
      },
    });

    if (!deployment) {
      return { logs: 'No deployments found' };
    }

    // Try to get runtime logs from the service
    let runtimeLogs = '';
    if (deployment.services[0]?.name) {
      try {
        runtimeLogs = await this.provider.getServiceLogs(
          deployment.services[0].name,
          tail || 200,
        );
      } catch {
        // Service may not exist
      }
    }

    return {
      buildLogs: deployment.buildLogs || 'No build logs',
      runtimeLogs: runtimeLogs || 'No runtime logs available',
      status: deployment.status,
    };
  }
}
