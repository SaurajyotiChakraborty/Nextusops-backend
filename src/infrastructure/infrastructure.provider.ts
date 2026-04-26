import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import Docker = require('dockerode');

/* ── Interfaces ─────────────────────────────── */

export const INFRASTRUCTURE_PROVIDER = 'INFRASTRUCTURE_PROVIDER';

export interface DeployServiceOptions {
  serviceName: string;
  imageName: string;
  replicas?: number;
  cpuLimit?: string;
  memoryLimit?: string;
  envVars?: Record<string, string>;
  labels?: Record<string, string>;
  port?: number;
}

export interface UpdateServiceOptions {
  serviceName: string;
  imageName?: string;
  replicas?: number;
  cpuLimit?: string;
  memoryLimit?: string;
}

export interface ScaleServiceOptions {
  serviceName: string;
  replicas: number;
}

export interface ServiceStatus {
  name: string;
  id: string;
  status: string;
  replicas: number;
  health: string;
  ports: number[];
  createdAt: Date;
  image: string;
}

export interface ServiceMetrics {
  containerId: string;
  cpuPercent: number;
  memoryUsageMB: number;
  memoryLimitMB: number;
  networkRxBytes: number;
  networkTxBytes: number;
  timestamp: Date;
}

export interface InfrastructureProvider {
  initialize(): Promise<void>;
  deployService(
    options: DeployServiceOptions,
  ): Promise<{ serviceName: string; serviceId: string }>;
  updateService(options: UpdateServiceOptions): Promise<void>;
  scaleService(options: ScaleServiceOptions): Promise<void>;
  removeService(serviceName: string): Promise<void>;
  getServiceStatus(serviceName: string): Promise<ServiceStatus>;
  getServiceLogs(serviceName: string, tail?: number): Promise<string>;
  getServiceMetrics(serviceName: string): Promise<ServiceMetrics[]>;
  listServices(): Promise<ServiceStatus[]>;
}

/* ── Docker Swarm Provider ──────────────────── */

@Injectable()
export class DockerSwarmProvider
  implements InfrastructureProvider, OnModuleInit
{
  private readonly logger = new Logger(DockerSwarmProvider.name);
  private docker: Docker;

  constructor() {
    this.docker = new Docker();
  }

  async onModuleInit() {
    await this.initialize();
  }

  async initialize(): Promise<void> {
    try {
      const info = await this.docker.info();
      if (!info.Swarm || info.Swarm.LocalNodeState !== 'active') {
        this.logger.log('Initializing Docker Swarm...');
        try {
          await this.docker.swarmInit({ ListenAddr: '0.0.0.0:2377' });
          this.logger.log('Swarm initialized');
        } catch (e: any) {
          if (!e.message?.includes('already part of a swarm')) {
            this.logger.warn(`Swarm init skipped: ${e.message}`);
          }
        }
      } else {
        this.logger.log('Docker Swarm already active');
      }
    } catch (error: any) {
      this.logger.warn(
        `Docker not available: ${error.message}. Running in mock mode.`,
      );
    }
  }

  async deployService(
    options: DeployServiceOptions,
  ): Promise<{ serviceName: string; serviceId: string }> {
    const memBytes = this.parseMemory(options.memoryLimit || '512m');
    const cpuNano = Math.floor(parseFloat(options.cpuLimit || '0.5') * 1e9);

    const spec: any = {
      Name: options.serviceName,
      TaskTemplate: {
        ContainerSpec: {
          Image: options.imageName,
          Env: Object.entries(options.envVars || {}).map(
            ([k, v]) => `${k}=${v}`,
          ),
          Labels: options.labels || {},
        },
        Resources: {
          Limits: { NanoCPUs: cpuNano, MemoryBytes: memBytes },
          Reservations: {
            NanoCPUs: Math.floor(cpuNano / 2),
            MemoryBytes: Math.floor(memBytes / 2),
          },
        },
        RestartPolicy: { Condition: 'on-failure', MaxAttempts: 3 },
      },
      Mode: { Replicated: { Replicas: options.replicas || 1 } },
      UpdateConfig: { Parallelism: 1, Delay: 5000000000, Order: 'start-first' },
    };

    if (options.port) {
      spec.EndpointSpec = {
        Ports: [
          {
            TargetPort: options.port,
            PublishedPort: 0,
            Protocol: 'tcp',
            PublishMode: 'ingress',
          },
        ],
      };
    }

    const service = await this.docker.createService(spec);
    return { serviceName: options.serviceName, serviceId: service.id };
  }

  async updateService(options: UpdateServiceOptions): Promise<void> {
    const service = this.docker.getService(options.serviceName);
    const inspect = await service.inspect();
    const spec = inspect.Spec;
    const version = inspect.Version.Index;

    if (options.imageName)
      spec.TaskTemplate.ContainerSpec.Image = options.imageName;
    if (options.replicas !== undefined)
      spec.Mode.Replicated.Replicas = options.replicas;

    await service.update({ version, ...spec });
  }

  async scaleService(options: ScaleServiceOptions): Promise<void> {
    await this.updateService({
      serviceName: options.serviceName,
      replicas: options.replicas,
    });
  }

  async removeService(serviceName: string): Promise<void> {
    await this.docker.getService(serviceName).remove();
  }

  async getServiceStatus(serviceName: string): Promise<ServiceStatus | null> {
    // 1. Try Swarm service
    try {
      const service = this.docker.getService(serviceName);
      const info = await service.inspect();
      const tasks = await this.docker.listTasks({
        filters: { service: [serviceName], 'desired-state': ['running'] },
      });
      const ports =
        info.Endpoint?.Ports?.map((p: any) => p.PublishedPort).filter(
          Boolean,
        ) || [];

      return {
        name: serviceName,
        id: info.ID,
        status: tasks.length > 0 ? 'running' : 'stopped',
        replicas: tasks.length,
        health: tasks.length > 0 ? 'healthy' : 'unhealthy',
        ports,
        createdAt: new Date(info.CreatedAt),
        image: info.Spec?.TaskTemplate?.ContainerSpec?.Image || '',
      };
    } catch {
      // 2. Fallback: Direct container
      try {
        const container = this.docker.getContainer(serviceName);
        const info = await container.inspect();
        return {
          name: serviceName,
          id: info.Id,
          status: info.State.Running ? 'running' : 'stopped',
          replicas: 1,
          health: info.State.Running
            ? info.State.Health?.Status === 'unhealthy'
              ? 'unhealthy'
              : 'healthy'
            : 'unhealthy',
          ports: [],
          createdAt: new Date(info.Created),
          image: info.Config.Image,
        };
      } catch {
        return null;
      }
    }
  }

  async getServiceLogs(serviceName: string, tail = 100): Promise<string> {
    // 1. Try Swarm logs
    try {
      const service = this.docker.getService(serviceName);
      const logStream = await (service as any).logs({
        stdout: true,
        stderr: true,
        tail,
        follow: false,
      });
      return String(logStream);
    } catch {
      // 2. Fallback: Container logs
      try {
        const container = this.docker.getContainer(serviceName);
        const logs = await (container as any).logs({
          stdout: true,
          stderr: true,
          tail,
          follow: false,
        });
        return String(logs);
      } catch {
        return 'No logs available';
      }
    }
  }

  async getServiceMetrics(serviceName: string): Promise<ServiceMetrics[]> {
    // 1. Try to find Swarm tasks for this service
    let tasks: any[] = [];
    try {
      tasks = await this.docker.listTasks({
        filters: { service: [serviceName], 'desired-state': ['running'] },
      });
    } catch (err) {
      // Service might not exist in swarm (not initialized or not a swarm service)
    }

    const results: ServiceMetrics[] = [];

    // 2. If Swarm tasks exist, get stats for each container
    if (tasks.length > 0) {
      for (const task of tasks) {
        if (!task.Status?.ContainerStatus?.ContainerID) continue;
        try {
          const container = this.docker.getContainer(
            task.Status.ContainerStatus.ContainerID,
          );
          const stats = await container.stats({ stream: false });
          const metric = this.parseDockerStats(
            task.Status.ContainerStatus.ContainerID,
            stats,
          );
          if (metric) results.push(metric);
        } catch {
          // Container may have stopped
        }
      }
    } else {
      // 3. Fallback: Try to find a direct container by name or ID
      try {
        // First try direct match
        const container = this.docker.getContainer(serviceName);
        const stats = await container.stats({ stream: false });
        const metric = this.parseDockerStats(serviceName, stats);
        if (metric) results.push(metric);
      } catch {
        // Maybe the name in the DB is different from Docker name
        // Let's try listing containers and filtering
        try {
          const containers = await this.docker.listContainers({
            filters: { name: [serviceName] },
          });
          if (containers.length > 0) {
            const container = this.docker.getContainer(containers[0].Id);
            const stats = await container.stats({ stream: false });
            const metric = this.parseDockerStats(containers[0].Id, stats);
            if (metric) results.push(metric);
          }
        } catch {
          // Give up
        }
      }
    }
    return results;
  }

  /**
   * Helper to parse raw Docker stats into our ServiceMetrics format
   */
  private parseDockerStats(id: string, stats: any): ServiceMetrics | null {
    try {
      if (!stats.cpu_stats || !stats.precpu_stats) return null;

      const cpuDelta =
        stats.cpu_stats.cpu_usage.total_usage -
        (stats.precpu_stats?.cpu_usage?.total_usage || 0);
      const systemDelta =
        stats.cpu_stats.system_cpu_usage -
        (stats.precpu_stats?.system_cpu_usage || 0);
      const onlineCPUs =
        stats.cpu_stats.online_cpus ||
        stats.cpu_stats.cpu_usage?.percpu_usage?.length ||
        1;

      const cpuPercent =
        systemDelta > 0 ? (cpuDelta / systemDelta) * onlineCPUs * 100 : 0;

      // Memory
      const memUsage = stats.memory_stats.usage || 0;
      const memLimit = stats.memory_stats.limit || 0;

      // Networks
      let rx = 0;
      let tx = 0;
      if (stats.networks) {
        for (const net of Object.values(stats.networks)) {
          rx += net.rx_bytes || 0;
          tx += net.tx_bytes || 0;
        }
      }

      return {
        containerId: id,
        cpuPercent:
          Math.round(Math.min(cpuPercent, 100 * onlineCPUs) * 100) / 100,
        memoryUsageMB: Math.round((memUsage / 1048576) * 100) / 100,
        memoryLimitMB: Math.round((memLimit / 1048576) * 100) / 100,
        networkRxBytes: rx,
        networkTxBytes: tx,
        timestamp: new Date(),
      };
    } catch {
      return null;
    }
  }

  async listServices(): Promise<ServiceStatus[]> {
    try {
      const services = await this.docker.listServices();
      return Promise.all(
        services
          .filter((s: any) => s.Spec?.Labels?.['nexusops.project'])
          .map((s: any) => this.getServiceStatus(s.Spec.Name)),
      );
    } catch {
      return [];
    }
  }

  private parseMemory(mem: string): number {
    const match = mem.match(/^(\d+(?:\.\d+)?)\s*(m|mb|g|gb)?$/i);
    if (!match) return 512 * 1024 * 1024;
    const val = parseFloat(match[1]);
    const unit = (match[2] || 'm').toLowerCase();
    if (unit.startsWith('g')) return val * 1024 * 1024 * 1024;
    return val * 1024 * 1024;
  }
}
