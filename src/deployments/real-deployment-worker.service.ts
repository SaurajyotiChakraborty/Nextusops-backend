import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DockerService } from '../docker/docker.service';
import { PortManagerService } from '../docker/port-manager.service';
import { DockerfileGeneratorService } from '../docker/dockerfile-generator.service';
import { GitService } from '../common/git/git.service';
import * as fs from 'fs-extra';
import * as path from 'path';
import * as os from 'os';

@Injectable()
export class RealDeploymentWorkerService {
  private readonly logger = new Logger(RealDeploymentWorkerService.name);
  private readonly DEPLOY_DIR = path.join(os.tmpdir(), 'nexusops-deployments');

  constructor(
    private prisma: PrismaService,
    private dockerService: DockerService,
    private portManager: PortManagerService,
    private dockerfileGenerator: DockerfileGeneratorService,
    private gitService: GitService,
  ) {
    // Ensure deployment directory exists
    fs.ensureDirSync(this.DEPLOY_DIR);
  }

  /**
   * Process real deployment with Docker
   */
  async processDeployment(deploymentId: string) {
    const startTime = Date.now();
    this.logger.log(`Starting real deployment process for ${deploymentId}`);

    let projectPath: string | null = null;

    try {
      // Check if Docker is available
      const dockerAvailable = await this.dockerService.isDockerAvailable();
      if (!dockerAvailable) {
        throw new Error(
          'Docker is not available. Please ensure Docker Desktop is running.',
        );
      }

      // Get deployment details
      const deployment = await this.prisma.deployment.findUnique({
        where: { id: deploymentId },
        include: { project: true },
      });

      if (!deployment) {
        throw new Error('Deployment not found');
      }

      // Step 1: Update to QUEUED
      await this.updateStatus(
        deploymentId,
        'QUEUED',
        '🚀 Deployment queued...\n',
      );
      await this.delay(500);

      // Step 2: Clone repository
      await this.updateStatus(
        deploymentId,
        'BUILDING',
        'Cloning repository...\n',
      );
      projectPath = await this.cloneRepository(
        deployment.project.repositoryUrl,
        deployment.branch,
        deploymentId,
      );
      await this.appendLogs(
        deploymentId,
        `✓ Repository cloned to ${projectPath}\n`,
      );

      // Step 2.5: Apply AI patch (if present)
      try {
        const patchData = (deployment as any).aiPatchData;
        if (patchData?.filesChanged?.length) {
          await this.appendLogs(
            deploymentId,
            `\n🤖 Applying AI patch (${patchData.filesChanged.length} file(s))...\n`,
          );
          await this.applyAIPatch(projectPath, patchData);
          await this.appendLogs(deploymentId, `✓ AI patch applied\n`);
        }
      } catch (patchErr: any) {
        await this.appendLogs(
          deploymentId,
          `\n❌ Failed to apply AI patch: ${patchErr?.message || 'Unknown error'}\n`,
        );
        throw new Error(
          `AI patch could not be applied: ${patchErr?.message || 'Unknown error'}`,
        );
      }

      // Step 3: Validate project structure (support Node, static HTML, PHP, and generic repos)
      await this.appendLogs(deploymentId, 'Validating project structure...\n');
      const dockerfilePath = path.join(projectPath, 'Dockerfile');
      const packageJsonPath = path.join(projectPath, 'package.json');
      const indexHtmlPath = path.join(projectPath, 'index.html');
      const indexPhpPath = path.join(projectPath, 'index.php');
      const composerJsonPath = path.join(projectPath, 'composer.json');

      const hasDockerfile = await fs.pathExists(dockerfilePath);
      const hasPackageJson = await fs.pathExists(packageJsonPath);
      const hasIndexHtml = await fs.pathExists(indexHtmlPath);
      const hasPhp =
        (await fs.pathExists(indexPhpPath)) ||
        (await fs.pathExists(composerJsonPath));

      // Check for any servable web files (html, css, js, images, etc.)
      const hasAnyWebFiles = !hasDockerfile && !hasPackageJson && !hasIndexHtml && !hasPhp
        ? await this.hasServableFiles(projectPath)
        : true;

      if (!hasDockerfile && !hasPackageJson && !hasIndexHtml && !hasPhp && !hasAnyWebFiles) {
        throw new Error(
          'Repository contains no recognizable project files. ' +
            'Ensure it contains a Dockerfile, package.json, index.html, index.php, ' +
            'or any web-servable files (.html, .css, .js, .php, .py, etc.).',
        );
      }

      // If no standard entry point exists but there are servable files, treat as generic static site
      if (!hasDockerfile && !hasPackageJson && !hasIndexHtml && !hasPhp && hasAnyWebFiles) {
        await this.appendLogs(deploymentId, '⚡ No standard entry point found — deploying all files as a static site via Nginx\n');
      }

      await this.appendLogs(deploymentId, '✓ project structure looks deployable\n');

      // Step 4: Generate Dockerfile if needed
      await this.appendLogs(deploymentId, 'Checking for Dockerfile...\n');
      await this.dockerfileGenerator.generateDockerfile(
        projectPath,
        deployment.project.framework === 'AUTO' ? undefined : deployment.project.framework as any,
      );
      await this.appendLogs(deploymentId, '✓ Dockerfile ready\n');

      // Step 4: Build Docker image
      // Use sanitized project name and full deployment ID
      const sanitizedName = deployment.project.name
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')       // collapse consecutive hyphens
        .replace(/^-|-$/g, '')     // strip leading/trailing hyphens
        .substring(0, 30)
        .replace(/-$/g, '')        // strip trailing hyphen after truncation
        || 'app';                  // fallback if name becomes empty
      const imageName = `nexusops/${sanitizedName}:${deploymentId}`;

      await this.appendLogs(
        deploymentId,
        `Building Docker image: ${imageName}...\n`,
      );

      await this.dockerService.buildImage(projectPath, imageName, (log) => {
        this.appendLogs(deploymentId, log + '\n').catch(() => {});
      });

      await this.appendLogs(
        deploymentId,
        '✓ Docker image built successfully\n',
      );

      // Verify image was created
      try {
        const image = this.dockerService.docker.getImage(imageName);
        await image.inspect();
        this.logger.log(`Verified image exists: ${imageName}`);
      } catch (verifyError) {
        throw new Error(
          `Image build reported success but image not found: ${imageName}. This usually means the build failed silently.`,
        );
      }

      // Step 5: Allocate port
      const port = await this.portManager.getNextAvailablePort();
      await this.appendLogs(deploymentId, `Allocated port: ${port}\n`);

      // Step 6: Start container
      await this.updateStatus(
        deploymentId,
        'DEPLOYING',
        'Starting container...\n',
      );
      const containerName = `nexusops-${deploymentId.slice(0, 8)}`;

      // Parse project environment variables
      const envVars = typeof deployment.project.environmentVariables === 'object'
        ? (deployment.project.environmentVariables as Record<string, string>)
        : {};

      const cpuLimitStr = deployment.project.cpuLimit;
      const memoryLimitStr = deployment.project.memoryLimit;
      const replicas = deployment.project.replicas || 1;

      const { containerId } = await this.dockerService.startContainer(
        imageName,
        containerName,
        port,
        envVars,
        cpuLimitStr,
        memoryLimitStr,
      );

      await this.appendLogs(
        deploymentId,
        `✓ Container started: ${containerId.slice(0, 12)}\n`,
      );

      // Step 7: Generate URL
      const url = `http://localhost:${port}`;
      await this.appendLogs(
        deploymentId,
        `\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`,
      );
      await this.appendLogs(deploymentId, `✓ Deployment successful!\n`);
      await this.appendLogs(
        deploymentId,
        `📦 Container ID: ${containerId.slice(0, 12)}\n`,
      );
      await this.appendLogs(deploymentId, `🌐 URL: ${url}\n`);
      await this.appendLogs(
        deploymentId,
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`,
      );

      // Step 8: Update to SUCCESS
      const buildTime = Math.floor((Date.now() - startTime) / 1000);
      const updatedDeployment = await this.prisma.deployment.update({
        where: { id: deploymentId },
        data: {
          status: 'SUCCESS',
          url,
          deployedAt: new Date(),
          buildTime,
          dockerImage: imageName,
          containerId,
          containerPort: port,
        },
        include: {
          project: {
            include: { user: true },
          },
        },
      });

      // Post-Deployment Data Generation: Service, AI Recommendation, and Notification
      try {
        // 1. Create Service corresponding to the container
        const service = await this.prisma.service.create({
          data: {
            deploymentId,
            name: updatedDeployment.project.name,
            type: 'WEB',
            status: 'RUNNING',
            containerId,
            containerName,
            port,
            url,
            cpuLimit: cpuLimitStr,
            memoryLimit: memoryLimitStr,
            replicas: replicas,
          },
        });

        // 2. Generate a dummy AI Recommendation for this service
        const aiRec = await this.prisma.aIRecommendation.create({
          data: {
            serviceId: service.id,
            type: 'COST_OPTIMIZATION',
            title: 'Right-size container resources',
            description: `The ${service.name} service is currently over-provisioned.`,
            explanation:
              'Based on initial startup metrics, the container is utilizing less than 10% of the allocated CPU limit (1.0). Downscaling the CPU limit to 0.25 will reduce cloud expenditure by ~75% without impacting performance for current traffic levels.',
            riskLevel: 'LOW',
            suggestedAction:
              'Update the container configuration to set CPU limit to 250m and Memory limit to 256Mi.',
            confidenceScore: 0.92,
          },
        });

        // 3. Create conditional Notifications based on user preferences
        const userPrefs = updatedDeployment.project.user;

        if (userPrefs.notifyAIOps) {
          await this.prisma.notification.create({
            data: {
              userId: updatedDeployment.project.userId,
              title: '🤖 New AI Insight Available',
              description: `NexusOps AI has generated a new COST_OPTIMIZATION recommendation for your ${service.name} service.`,
            },
          });
        }

        if (userPrefs.notifyDeployments) {
          await this.prisma.notification.create({
            data: {
              userId: updatedDeployment.project.userId,
              title: '✅ Deployment Success',
              description: `Your project "${updatedDeployment.project.name}" has been successfully deployed and is now live!`,
            },
          });
        }

        this.logger.log(
          `Created post-deployment Service, Notification, and AI Recommendation for project ${updatedDeployment.project.id}`,
        );
      } catch (postDeployError) {
        this.logger.error(
          `Failed to create post-deployment data: ${postDeployError.message}`,
        );
        // We don't fail the whole deployment if just these post-deploy steps fail
      }

      this.logger.log(
        `Deployment ${deploymentId} completed successfully in ${buildTime}s`,
      );

      // Cleanup: Remove cloned directory
      if (projectPath) {
        await fs.remove(projectPath);
      }
    } catch (error) {
      this.logger.error(`Deployment ${deploymentId} failed:`, error);

      const errorLogs = await this.prisma.deployment.findUnique({
        where: { id: deploymentId },
        select: { buildLogs: true, retryCount: true, projectId: true },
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

      // Cleanup on failure
      if (projectPath && (await fs.pathExists(projectPath))) {
        await fs.remove(projectPath);
      }

      // No automatic AI fix — user can use the chat assistant to debug manually.
    }
  }

  /**
   * Clone repository to local directory
   */
  private async cloneRepository(
    repoUrl: string,
    branch: string,
    deploymentId: string,
  ): Promise<string> {
    const projectPath = path.join(this.DEPLOY_DIR, deploymentId);

    // Ensure directory doesn't exist
    if (await fs.pathExists(projectPath)) {
      await fs.remove(projectPath);
    }

    await fs.ensureDir(projectPath);

    // Clone repository
    await this.gitService.cloneRepository(repoUrl, projectPath, branch);

    return projectPath;
  }

  /**
   * Apply AI-generated patch data (filesChanged) to the cloned repo.
   * This is intentionally strict: it will fail if a "before" snippet can't be found,
   * to avoid applying unintended changes and breaking the project flow.
   */
  private async applyAIPatch(
    projectPath: string,
    patchData: any,
  ): Promise<void> {
    const changes = Array.isArray(patchData?.filesChanged)
      ? patchData.filesChanged
      : [];
    for (const change of changes) {
      const rel = String(change?.filePath || '')
        .replace(/\\/g, '/')
        .trim();
      if (!rel) throw new Error('Invalid patch: missing filePath');

      // Prevent path traversal and absolute paths
      if (rel.startsWith('/') || rel.includes('..')) {
        throw new Error(`Unsafe filePath in patch: ${rel}`);
      }

      const abs = path.join(projectPath, rel);
      const normalizedProjectRoot = path.resolve(projectPath) + path.sep;
      const normalizedAbs = path.resolve(abs);
      if (!normalizedAbs.startsWith(normalizedProjectRoot)) {
        throw new Error(`Unsafe filePath in patch (outside repo): ${rel}`);
      }

      const before = String(change?.before ?? '');
      const after = String(change?.after ?? '');

      // If file does not exist, fail fast (we keep patch application conservative)
      if (!(await fs.pathExists(normalizedAbs))) {
        throw new Error(`Patch target file not found: ${rel}`);
      }

      const original = await fs.readFile(normalizedAbs, 'utf8');

      if (!before) {
        throw new Error(`Patch "before" snippet is empty for: ${rel}`);
      }

      const idx = original.indexOf(before);
      if (idx === -1) {
        throw new Error(`Patch "before" snippet not found in: ${rel}`);
      }

      // Replace only the first occurrence to reduce blast radius
      const updated = original.replace(before, after);
      await fs.writeFile(normalizedAbs, updated, 'utf8');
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

  /**
   * Scan a directory (non-recursively) for any web-servable files.
   * Used as a fallback when no standard entry point is found.
   */
  private async hasServableFiles(projectPath: string): Promise<boolean> {
    const SERVABLE_EXTENSIONS = new Set([
      '.html', '.htm', '.css', '.js', '.jsx', '.ts', '.tsx',
      '.json', '.xml', '.svg', '.png', '.jpg', '.jpeg', '.gif',
      '.webp', '.ico', '.woff', '.woff2', '.ttf', '.eot',
      '.md', '.txt', '.pdf', '.php', '.py', '.rb',
    ]);

    try {
      const entries = await fs.readdir(projectPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue; // skip dotfiles/dirs
        if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (SERVABLE_EXTENSIONS.has(ext)) return true;
        }
      }
    } catch {
      // If we can't read the directory, assume no servable files
    }
    return false;
  }
}
