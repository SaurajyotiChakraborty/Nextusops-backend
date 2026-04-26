import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class PortManagerService {
  private readonly logger = new Logger(PortManagerService.name);
  private readonly PORT_RANGE_START = 3001;
  private readonly PORT_RANGE_END = 4000;

  constructor(private prisma: PrismaService) {}

  /**
   * Get next available port
   */
  async getNextAvailablePort(): Promise<number> {
    // Get all currently used ports
    const deployments = await this.prisma.deployment.findMany({
      where: {
        containerPort: {
          not: null,
        },
        status: {
          in: ['BUILDING', 'DEPLOYING', 'SUCCESS'],
        },
      },
      select: {
        containerPort: true,
      },
    });

    const usedPorts = new Set(
      deployments
        .map((d) => d.containerPort)
        .filter((p): p is number => p !== null),
    );

    // Find first available port in range
    for (
      let port = this.PORT_RANGE_START;
      port <= this.PORT_RANGE_END;
      port++
    ) {
      if (!usedPorts.has(port)) {
        this.logger.log(`Allocated port: ${port}`);
        return port;
      }
    }

    throw new Error('No available ports in range');
  }

  /**
   * Release a port (mark deployment as stopped)
   */
  async releasePort(deploymentId: string): Promise<void> {
    await this.prisma.deployment.update({
      where: { id: deploymentId },
      data: {
        containerPort: null,
        containerId: null,
      },
    });
    this.logger.log(`Released port for deployment ${deploymentId}`);
  }

  /**
   * Check if a port is available
   */
  async isPortAvailable(port: number): Promise<boolean> {
    const deployment = await this.prisma.deployment.findFirst({
      where: {
        containerPort: port,
        status: {
          in: ['BUILDING', 'DEPLOYING', 'SUCCESS'],
        },
      },
    });

    return !deployment;
  }
}
