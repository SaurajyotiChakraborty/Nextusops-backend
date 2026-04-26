import { Injectable, Logger } from '@nestjs/common';
import Docker from 'dockerode';
import * as fs from 'fs-extra';
import * as path from 'path';

@Injectable()
export class DockerService {
  private readonly logger = new Logger(DockerService.name);
  public docker: Docker;

  constructor() {
    // Connect to Docker daemon
    this.docker = new Docker();
  }

  /**
   * Check if Docker is available
   */
  async isDockerAvailable(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch (error) {
      this.logger.error('Docker is not available:', error.message);
      return false;
    }
  }

  /**
   * Build Docker image from a directory
   */
  async buildImage(
    buildPath: string,
    imageName: string,
    onLog?: (log: string) => void,
  ): Promise<string> {
    this.logger.log(`Building Docker image: ${imageName} from ${buildPath}`);

    return new Promise(async (resolve, reject) => {
      try {
        const stream = await this.docker.buildImage(
          {
            context: buildPath,
            src: ['.'],
          },
          {
            t: imageName,
            dockerfile: 'Dockerfile',
          },
        );

        let hasError = false;
        let errorMessage = '';

        this.docker.modem.followProgress(
          stream,
          (err, res) => {
            if (err) {
              this.logger.error(`Build failed for ${imageName}:`, err);
              reject(err);
            } else if (hasError) {
              this.logger.error(
                `Build had errors for ${imageName}: ${errorMessage}`,
              );
              reject(new Error(errorMessage || 'Docker build failed'));
            } else {
              this.logger.log(`Build completed for ${imageName}`);
              resolve(imageName);
            }
          },
          (event) => {
            // Check for errors in the event stream
            if (event.error) {
              hasError = true;
              errorMessage = event.error;
              this.logger.error(`Build error: ${event.error}`);
              if (onLog) onLog(`ERROR: ${event.error}`);
            } else if (event.stream) {
              const log = event.stream.trim();
              if (log) {
                // Check for npm errors or other build failures
                if (
                  log.includes('npm error') ||
                  log.includes('ERROR') ||
                  log.includes('FAILED')
                ) {
                  hasError = true;
                  errorMessage += log + '\n';
                }
                this.logger.debug(log);
                if (onLog) onLog(log);
              }
            }
          },
        );
      } catch (error) {
        this.logger.error('Build error:', error);
        reject(error);
      }
    });
  }

  /**
   * Start a container from an image
   */
  async startContainer(
    imageName: string,
    containerName: string,
    port: number,
    envVars: Record<string, string> = {},
    cpuLimit?: string,
    memoryLimit?: string,
  ): Promise<{ containerId: string; port: number }> {
    this.logger.log(`Starting container ${containerName} on port ${port}`);

    try {
      const container = await this.docker.createContainer({
        Image: imageName,
        name: containerName,
        ExposedPorts: {
          '3000/tcp': {},
        },
        HostConfig: {
          PortBindings: {
            '3000/tcp': [{ HostPort: port.toString() }],
          },
          AutoRemove: false,
          ...(cpuLimit && { NanoCPUs: Math.floor((parseInt(cpuLimit, 10) / 1000) * 1e9) }),
          ...(memoryLimit && { Memory: parseInt(memoryLimit, 10) * 1024 * 1024 }),
        },
        Env: Object.entries(envVars).map(([key, value]) => `${key}=${value}`),
      });

      await container.start();

      this.logger.log(
        `Container ${containerName} started with ID: ${container.id}`,
      );

      return {
        containerId: container.id,
        port,
      };
    } catch (error) {
      this.logger.error(`Failed to start container ${containerName}:`, error);
      throw error;
    }
  }

  /**
   * Stop and remove a container
   */
  async stopContainer(containerId: string): Promise<void> {
    try {
      const container = this.docker.getContainer(containerId);
      await container.stop();
      await container.remove();
      this.logger.log(`Container ${containerId} stopped and removed`);
    } catch (error) {
      this.logger.error(`Failed to stop container ${containerId}:`, error);
      throw error;
    }
  }

  /**
   * Get container logs
   */
  async getContainerLogs(containerId: string): Promise<string> {
    try {
      const container = this.docker.getContainer(containerId);
      const logs = await container.logs({
        stdout: true,
        stderr: true,
        tail: 100,
      });
      return logs.toString();
    } catch (error) {
      this.logger.error(`Failed to get logs for ${containerId}:`, error);
      return '';
    }
  }

  /**
   * Stream container logs in real-time
   */
  async streamContainerLogs(
    containerId: string,
    onLog: (log: string) => void,
  ): Promise<void> {
    try {
      const container = this.docker.getContainer(containerId);
      const stream = await container.logs({
        follow: true,
        stdout: true,
        stderr: true,
      });

      stream.on('data', (chunk) => {
        onLog(chunk.toString());
      });
    } catch (error) {
      this.logger.error(`Failed to stream logs for ${containerId}:`, error);
    }
  }

  /**
   * List all running containers
   */
  async listContainers(): Promise<any[]> {
    try {
      return await this.docker.listContainers();
    } catch (error) {
      this.logger.error('Failed to list containers:', error);
      return [];
    }
  }

  /**
   * Remove Docker image
   */
  async removeImage(imageName: string): Promise<void> {
    try {
      const image = this.docker.getImage(imageName);
      await image.remove();
      this.logger.log(`Image ${imageName} removed`);
    } catch (error) {
      this.logger.warn(`Failed to remove image ${imageName}:`, error.message);
    }
  }
}
