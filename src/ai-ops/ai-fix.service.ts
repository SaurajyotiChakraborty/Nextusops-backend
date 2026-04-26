import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { GeminiProvider } from './error-analyzer.service';
import { ConfigService } from '@nestjs/config';
import { GitService } from '../common/git/git.service';
import * as fs from 'fs-extra';
import * as path from 'path';
import * as os from 'os';

// ================================================================
// Interfaces
// ================================================================

export interface AIFixResult {
  rootCause: string;
  fix: string;
  filesChanged: FileChange[];
  confidence: number;
}

export interface FileChange {
  filePath: string;
  before: string;
  after: string;
}

// ================================================================
// AI Fix Service — orchestrates auto-fix on deployment failure
// ================================================================

@Injectable()
export class AIFixService {
  private readonly logger = new Logger(AIFixService.name);
  private readonly DEPLOY_DIR = path.join(os.tmpdir(), 'nexusops-deployments');
  private readonly MAX_RETRIES = 3;

  // Track active AI processes per project (only one at a time)
  private activeProcesses = new Map<string, string>(); // projectId -> deploymentId

  constructor(
    private prisma: PrismaService,
    private geminiProvider: GeminiProvider,
    private configService: ConfigService,
    private gitService: GitService,
    @Inject(
      forwardRef(
        () =>
          require('../deployments/real-deployment-worker.service')
            .RealDeploymentWorkerService,
      ),
    )
    private realWorker: any,
  ) {
    fs.ensureDirSync(this.DEPLOY_DIR);
  }

  // Shorthand: use (prisma.deployment as any) to work around stale Prisma client types
  private get db() {
    return (this.prisma as any).deployment;
  }

  /**
   * Check if auto-fix is allowed (retry count < MAX, no other AI process running)
   */
  canAutoFix(
    retryCount: number,
    projectId: string,
    deploymentId: string,
  ): boolean {
    if (retryCount >= this.MAX_RETRIES) {
      this.logger.warn(
        `Max retries (${this.MAX_RETRIES}) reached for deployment ${deploymentId}`,
      );
      return false;
    }

    const activeDeploymentId = this.activeProcesses.get(projectId);
    if (activeDeploymentId && activeDeploymentId !== deploymentId) {
      this.logger.warn(
        `AI process already running for project ${projectId} on ${activeDeploymentId}`,
      );
      return false;
    }

    return true;
  }

  /**
   * Main entry point: analyzes a failed deployment and attempts to fix it
   */
  async startAutoFix(deploymentId: string): Promise<void> {
    const deployment = await this.db.findUnique({
      where: { id: deploymentId },
      include: { project: true },
    });

    if (!deployment) {
      this.logger.error(`Deployment ${deploymentId} not found`);
      return;
    }

    if (
      !this.canAutoFix(
        deployment.retryCount,
        deployment.projectId,
        deploymentId,
      )
    )
      return;

    this.activeProcesses.set(deployment.projectId, deploymentId);

    try {
      // Stage 1: ANALYZING
      await this.updateAIStatus(
        deploymentId,
        'ANALYZING',
        'Analyzing build logs and error messages...',
      );
      this.logger.log(`[AI Fix] Analyzing deployment ${deploymentId}`);

      const buildLogs = deployment.buildLogs || '';
      const fixResult = await this.analyzeAndGenerateFix(
        buildLogs,
        deployment.project,
      );

      if (!fixResult) {
        await this.updateAIStatus(
          deploymentId,
          'FAILED',
          'Could not determine a fix from the error logs.',
        );
        await this.notifyUser(
          deployment.project,
          deploymentId,
          '🤖 AI Auto-Fix Failed',
          `AI could not determine a fix for "${deployment.project.name}" (attempt ${deployment.retryCount + 1}/${this.MAX_RETRIES}). Open the deployment page to debug with the AI assistant.`,
        );
        return;
      }

      // Validate proposal before presenting it to the user.
      const isSafe = this.validateFix(fixResult);
      if (!isSafe) {
        await this.updateAIStatus(
          deploymentId,
          'FAILED',
          'AI generated a fix but it was deemed unsafe/low-confidence. Manual review required.',
        );
        await this.notifyUser(
          deployment.project,
          deploymentId,
          '⚠️ AI Fix Rejected',
          `AI generated a fix for "${deployment.project.name}" but it was flagged as unsafe or low-confidence. Please review manually.`,
        );
        return;
      }

      // Store patch data
      await this.db.update({
        where: { id: deploymentId },
        data: { aiPatchData: fixResult },
      });

      // IMPORTANT: Do not apply changes automatically.
      // We only generate + store a proposal and pause, waiting for explicit user confirmation.
      await this.updateAIStatus(
        deploymentId,
        'PAUSED',
        'AI fix proposal ready. Waiting for user confirmation to apply & redeploy.',
      );

      await this.notifyUser(
        deployment.project,
        deploymentId,
        '🤖 AI Fix Ready for Review',
        `AI generated a proposed fix for "${deployment.project.name}". Open the deployment page and click "Apply AI Fix" (or "Discuss with AI") to proceed.`,
      );

      return;
    } catch (error: any) {
      this.logger.error(
        `[AI Fix] Failed for deployment ${deploymentId}: ${error.message}`,
      );
      await this.updateAIStatus(
        deploymentId,
        'FAILED',
        `Auto-fix failed: ${error.message}`,
      );
      await this.notifyUser(
        deployment.project,
        deploymentId,
        '❌ AI Auto-Fix Error',
        `AI auto-fix encountered an error on "${deployment.project.name}": ${error.message?.slice(0, 100)}`,
      ).catch(() => {}); // don't let notification failure cascade
    } finally {
      this.activeProcesses.delete(deployment.projectId);
    }
  }

  /**
   * Extract the first JSON object found in arbitrary model output.
   * Gemini sometimes wraps JSON with extra text even when instructed not to.
   */
  private extractFirstJsonObject(text: string): string | null {
    const s = String(text || '');
    const first = s.indexOf('{');
    if (first === -1) return null;

    let depth = 0;
    for (let i = first; i < s.length; i++) {
      const ch = s[i];
      if (ch === '{') depth++;
      if (ch === '}') {
        depth--;
        if (depth === 0) return s.slice(first, i + 1);
      }
    }
    return null;
  }

  /**
   * Analyze logs and generate a code fix using Gemini AI
   */
  private async analyzeAndGenerateFix(
    buildLogs: string,
    project: any,
  ): Promise<AIFixResult | null> {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    if (!apiKey) {
      this.logger.warn('No GEMINI_API_KEY — cannot generate AI fix');
      return null;
    }

    try {
      const { GoogleGenerativeAI } = require('@google/generative-ai');
      const genAI = new GoogleGenerativeAI(apiKey);
      const modelName =
        this.configService.get<string>('GEMINI_MODEL') || 'gemini-1.5-flash';
      const model = genAI.getGenerativeModel({ model: modelName });

      const prompt = `You are a senior DevOps engineer analyzing a failed deployment. Determine the root cause and provide a minimal, targeted fix.

PROJECT INFO:
- Name: ${project.name}
- Framework: ${project.framework || 'unknown'}
- Build command: ${project.buildCommand || 'npm run build'}
- Start command: ${project.startCommand || 'npm start'}

BUILD LOGS (last 3000 chars):
\`\`\`
${buildLogs.slice(-3000)}
\`\`\`

Respond ONLY with a valid JSON object (no markdown, no code fences) in this exact format:
{
    "rootCause": "Clear 1-2 sentence explanation of the root cause",
    "fix": "Clear 1-2 sentence description of the fix to apply",
    "filesChanged": [
        {
            "filePath": "relative/path/to/file.ext",
            "before": "exact line(s) to find and replace",
            "after": "replacement line(s)"
        }
    ],
    "confidence": 0.85
}

RULES:
- Keep changes MINIMAL. Only modify what is strictly necessary.
- "before" must be an exact substring of the original file content.
- Do NOT change unrelated code.
- If you cannot determine a fix, return: {"rootCause": "Unknown", "fix": "", "filesChanged": [], "confidence": 0}`;

      const result = await model.generateContent(prompt);
      const text = result.response.text().trim();
      const unfenced = text
        .replace(/^```json?\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
      const jsonCandidate = this.extractFirstJsonObject(unfenced) ?? unfenced;

      let parsed: AIFixResult;
      try {
        parsed = JSON.parse(jsonCandidate) as AIFixResult;
      } catch (parseErr: any) {
        const preview = unfenced.slice(0, 280).replace(/\s+/g, ' ');
        throw new Error(
          `Gemini returned invalid JSON. Preview: "${preview}"`,
        );
      }

      if (!parsed.rootCause || parsed.confidence === 0) return null;
      return parsed;
    } catch (error: any) {
      this.logger.error(`Gemini fix generation failed: ${error.message}`);
      return null;
    }
  }

  /** Validate that the fix is minimal and safe */
  private validateFix(fix: AIFixResult): boolean {
    if (fix.filesChanged.length > 5) {
      this.logger.warn('Fix changes too many files (>5), rejecting');
      return false;
    }
    if (fix.confidence < 0.5) {
      this.logger.warn(`Fix confidence too low (${fix.confidence}), rejecting`);
      return false;
    }
    for (const change of fix.filesChanged) {
      if (change.after.length > 5000) {
        this.logger.warn(`Fix for ${change.filePath} is too large, rejecting`);
        return false;
      }
    }
    return true;
  }

  /** Create a child retry deployment linked to the failed parent */
  private async triggerRetryDeployment(
    parentDeploymentId: string,
    fix: AIFixResult,
  ): Promise<void> {
    const parent = await this.db.findUnique({
      where: { id: parentDeploymentId },
      include: { project: true },
    });
    if (!parent) return;

    // Mark parent as RETRYING
    await this.db.update({
      where: { id: parentDeploymentId },
      data: { status: 'RETRYING' },
    });

    const child = await this.db.create({
      data: {
        projectId: parent.projectId,
        commitSha: parent.commitSha,
        commitMessage: `AI Auto-Fix (Attempt ${parent.retryCount + 2}): ${fix.fix.slice(0, 80)}`,
        branch: parent.branch,
        status: 'PENDING',
        retryCount: parent.retryCount + 1,
        parentDeploymentId: parent.parentDeploymentId || parentDeploymentId,
        buildLogs:
          `🤖 AI Auto-Fix triggered (Attempt ${parent.retryCount + 2}/${this.MAX_RETRIES})\n` +
          `📋 Root cause: ${fix.rootCause}\n` +
          `🔧 Fix: ${fix.fix}\n` +
          `📝 Files changed: ${fix.filesChanged.map((f: any) => f.filePath).join(', ')}\n\n`,
        aiPatchData: fix,
      },
    });

    this.logger.log(
      `[AI Fix] Created retry deployment ${child.id} (attempt ${child.retryCount + 1})`,
    );

    // CRITICAL: Actually trigger the build process for the child deployment
    try {
      this.realWorker.processDeployment(child.id).catch((err: any) => {
        this.logger.error(
          `[AI Fix] Child deployment build failed: ${err.message}`,
        );
      });
    } catch (workerErr: any) {
      this.logger.error(
        `[AI Fix] Could not start child deployment: ${workerErr.message}`,
      );
    }
  }

  /**
   * Create a child retry deployment WITHOUT applying any AI patch.
   * Used when the user clicks "Retry Deployment" from the assistant.
   */
  async triggerPlainRetry(parentDeploymentId: string): Promise<void> {
    const parent = await this.db.findUnique({
      where: { id: parentDeploymentId },
      include: { project: true },
    });
    if (!parent) return;

    if (parent.retryCount >= this.MAX_RETRIES) {
      this.logger.warn(
        `[Retry] Max retries (${this.MAX_RETRIES}) reached for deployment ${parentDeploymentId}`,
      );
      return;
    }

    // Mark parent as RETRYING
    await this.db.update({
      where: { id: parentDeploymentId },
      data: { status: 'RETRYING' },
    });

    const attemptNumber = parent.retryCount + 2; // human-friendly attempt count (starts at 1)
    const child = await this.db.create({
      data: {
        projectId: parent.projectId,
        commitSha: parent.commitSha,
        commitMessage: `Manual Retry (Attempt ${attemptNumber})`,
        branch: parent.branch,
        status: 'PENDING',
        retryCount: parent.retryCount + 1,
        parentDeploymentId: parent.parentDeploymentId || parentDeploymentId,
        buildLogs:
          `🔁 Manual retry triggered (Attempt ${attemptNumber}/${this.MAX_RETRIES})\n` +
          `ℹ️ No AI patch was applied for this retry.\n\n`,
        aiPatchData: null,
        aiFixStatus: null,
      },
    });

    this.logger.log(
      `[Retry] Created retry deployment ${child.id} (attempt ${child.retryCount + 1})`,
    );

    try {
      this.realWorker.processDeployment(child.id).catch((err: any) => {
        this.logger.error(`[Retry] Child deployment build failed: ${err.message}`);
      });
    } catch (workerErr: any) {
      this.logger.error(
        `[Retry] Could not start child deployment: ${workerErr.message}`,
      );
    }
  }

  /** Update AI fix status on a deployment */
  async updateAIStatus(
    deploymentId: string,
    status: string,
    message: string,
  ): Promise<void> {
    const current = await this.db.findUnique({
      where: { id: deploymentId },
      select: { buildLogs: true },
    });

    await this.db.update({
      where: { id: deploymentId },
      data: {
        aiFixStatus: status,
        buildLogs:
          (current?.buildLogs || '') + `\n🤖 [AI ${status}] ${message}\n`,
      },
    });
  }

  /** Create a notification for the user regarding AI status */
  private async notifyUser(
    project: any,
    deploymentId: string,
    title: string,
    description: string,
  ): Promise<void> {
    try {
      await (this.prisma as any).notification.create({
        data: {
          userId: project.userId,
          title,
          description,
        },
      });
    } catch (err: any) {
      this.logger.warn(
        `Failed to create notification for user ${project?.userId}: ${err.message}`,
      );
    }
  }

  /** Pause auto-fix (called when user opens AI assistant) */
  async pauseAutoFix(deploymentId: string): Promise<void> {
    await this.db.update({
      where: { id: deploymentId },
      data: { aiFixStatus: 'PAUSED' },
    });
    this.logger.log(`[AI Fix] Paused for deployment ${deploymentId}`);
  }

  /** Resume auto-fix (manual trigger after user review) */
  async resumeAutoFix(deploymentId: string): Promise<void> {
    const deployment = await this.db.findUnique({
      where: { id: deploymentId },
      select: { aiPatchData: true, retryCount: true, projectId: true },
    });

    if (!deployment) return;

    if (deployment.aiPatchData) {
      await this.updateAIStatus(
        deploymentId,
        'RESOLVED',
        'User confirmed fix. Triggering redeployment...',
      );
      await this.triggerRetryDeployment(deploymentId, deployment.aiPatchData);
    } else {
      await this.startAutoFix(deploymentId);
    }
  }

  /** Apply a manual fix from the AI assistant chat */
  async applyManualFix(deploymentId: string, fix: AIFixResult): Promise<void> {
    const isSafe = this.validateFix(fix);
    if (!isSafe) {
      throw new Error('Fix was deemed unsafe. Please review the changes.');
    }
    await this.db.update({
      where: { id: deploymentId },
      data: { aiPatchData: fix },
    });
    await this.triggerRetryDeployment(deploymentId, fix);
  }

  /** Mark all previous in-progress attempts as FAILED when new deployment starts */
  async markPreviousAttemptsFailed(
    projectId: string,
    excludeDeploymentId: string,
  ): Promise<void> {
    await this.db.updateMany({
      where: {
        projectId,
        id: { not: excludeDeploymentId },
        status: {
          in: [
            'PENDING',
            'QUEUED',
            'BUILDING',
            'DEPLOYING',
            'ANALYZING',
            'FIXING',
            'RETRYING',
          ],
        },
      },
      data: { status: 'FAILED' },
    });
  }

  /** Get the full retry chain for a deployment */
  async getRetryChain(deploymentId: string): Promise<any[]> {
    const deployment = await this.db.findUnique({
      where: { id: deploymentId },
      select: { parentDeploymentId: true },
    });
    if (!deployment) return [];

    const rootId = deployment.parentDeploymentId || deploymentId;

    const chain = await this.db.findMany({
      where: {
        OR: [{ id: rootId }, { parentDeploymentId: rootId }],
      },
      orderBy: { retryCount: 'asc' },
      select: {
        id: true,
        status: true,
        retryCount: true,
        buildLogs: true,
        aiFixStatus: true,
        aiPatchData: true,
        createdAt: true,
        buildTime: true,
        url: true,
      },
    });

    return chain;
  }
}
