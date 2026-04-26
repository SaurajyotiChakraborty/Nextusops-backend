import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class DeploymentWorkerService {
  private readonly logger = new Logger(DeploymentWorkerService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Simulates a deployment build process
   * Updates status and generates realistic logs
   */
  async processDeployment(deploymentId: string) {
    this.logger.log(`Starting deployment process for ${deploymentId}`);

    try {
      // Step 1: Update to QUEUED
      await this.updateStatus(deploymentId, 'QUEUED', 'Deployment queued...\n');
      await this.delay(1000);

      // Step 2: Update to BUILDING
      await this.updateStatus(
        deploymentId,
        'BUILDING',
        'Starting build process...\n' +
          'Cloning repository...\n' +
          '✓ Repository cloned successfully\n',
      );
      await this.delay(2000);

      // Step 3: Install dependencies
      await this.appendLogs(
        deploymentId,
        'Installing dependencies...\n' +
          'npm install\n' +
          '✓ Dependencies installed (234 packages)\n',
      );
      await this.delay(3000);

      // Step 4: Build project
      await this.appendLogs(
        deploymentId,
        'Building project...\n' +
          'npm run build\n' +
          '✓ Build completed successfully\n' +
          'Build time: 12.3s\n',
      );
      await this.delay(2000);

      // Step 5: Update to DEPLOYING
      await this.updateStatus(
        deploymentId,
        'DEPLOYING',
        'Deploying application...\n' +
          'Creating container...\n' +
          '✓ Container created\n' +
          'Starting application...\n',
      );
      await this.delay(2000);

      // Step 6: Generate deployment URL
      const deployment = await this.prisma.deployment.findUnique({
        where: { id: deploymentId },
        include: { project: true },
      });

      const port = 3000 + Math.floor(Math.random() * 1000);
      const url = `http://localhost:${port}`;

      // Step 7: Update to SUCCESS
      const finalLogs = await this.prisma.deployment.findUnique({
        where: { id: deploymentId },
        select: { buildLogs: true },
      });

      await this.prisma.deployment.update({
        where: { id: deploymentId },
        data: {
          status: 'SUCCESS',
          buildLogs:
            (finalLogs?.buildLogs || '') +
            '✓ Application started successfully\n' +
            `Deployment URL: ${url}\n` +
            '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n' +
            '✓ Deployment completed successfully!\n',
          url: url,
          deployedAt: new Date(),
          buildTime: 20,
        },
      });

      this.logger.log(`Deployment ${deploymentId} completed successfully`);
    } catch (error) {
      this.logger.error(`Deployment ${deploymentId} failed:`, error);

      const errorLogs = await this.prisma.deployment.findUnique({
        where: { id: deploymentId },
        select: { buildLogs: true },
      });

      await this.prisma.deployment.update({
        where: { id: deploymentId },
        data: {
          status: 'FAILED',
          buildLogs:
            (errorLogs?.buildLogs || '') +
            `\n❌ Deployment failed: ${error.message}\n`,
        },
      });
    }
  }

  private async updateStatus(
    deploymentId: string,
    status: string,
    logs: string,
  ) {
    const current = await this.prisma.deployment.findUnique({
      where: { id: deploymentId },
      select: { buildLogs: true },
    });

    await this.prisma.deployment.update({
      where: { id: deploymentId },
      data: {
        status: status as any,
        buildLogs: (current?.buildLogs || '') + logs,
      },
    });
  }

  private async appendLogs(deploymentId: string, logs: string) {
    const current = await this.prisma.deployment.findUnique({
      where: { id: deploymentId },
      select: { buildLogs: true },
    });

    await this.prisma.deployment.update({
      where: { id: deploymentId },
      data: {
        buildLogs: (current?.buildLogs || '') + logs,
      },
    });
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
