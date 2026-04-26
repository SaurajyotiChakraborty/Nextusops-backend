import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';

// ================================================================
// Interfaces
// ================================================================

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: string;
  actions?: ChatAction[];
}

export interface ChatAction {
  type: 'apply_fix' | 'show_diff' | 'retry_deploy';
  label: string;
  data?: any;
}

export interface ChatRequest {
  deploymentId: string;
  message: string;
}

export interface ChatResponse {
  reply: ChatMessage;
  actions: ChatAction[];
}

// Helper: safely read JSON fields Prisma returns as unknown/JsonValue
function asMessages(val: any): ChatMessage[] {
  if (!val || !Array.isArray(val)) return [];
  return val as ChatMessage[];
}

// ================================================================
// AI Chat Service — interactive assistant for deployment debugging
// ================================================================

@Injectable()
export class AIChatService {
  private readonly logger = new Logger(AIChatService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
  ) {}

  /**
   * Send a message to the AI assistant about a deployment failure
   */
  async chat(deploymentId: string, userMessage: string): Promise<ChatResponse> {
    const raw = await (this.prisma.deployment as any).findUnique({
      where: { id: deploymentId },
      include: { project: true },
    });

    if (!raw) throw new Error('Deployment not found');

    const history = asMessages(raw.aiChatHistory);

    const userMsg: ChatMessage = {
      role: 'user',
      content: userMessage,
      timestamp: new Date().toISOString(),
    };
    history.push(userMsg);

    const aiResponse = await this.generateResponse(raw, history);
    history.push(aiResponse.reply);

    await (this.prisma.deployment as any).update({
      where: { id: deploymentId },
      data: { aiChatHistory: history },
    });

    return aiResponse;
  }

  /**
   * Get full chat history for a deployment
   */
  async getChatHistory(deploymentId: string): Promise<ChatMessage[]> {
    const raw = await (this.prisma.deployment as any).findUnique({
      where: { id: deploymentId },
      select: { aiChatHistory: true },
    });
    return asMessages(raw?.aiChatHistory);
  }

  /**
   * Initialize chat with deployment context (called when user opens assistant)
   */
  async initializeChat(deploymentId: string): Promise<ChatMessage[]> {
    try {
      const raw = await (this.prisma.deployment as any).findUnique({
        where: { id: deploymentId },
        include: { project: true },
      });

      if (!raw) {
        // Return a graceful fallback instead of throwing 500
        return [this.makeWelcomeFallback(null, null)];
      }

      const existing = asMessages(raw.aiChatHistory);
      if (existing.length > 0) return existing;

      const patchData = raw.aiPatchData;

      const systemMsg: ChatMessage = {
        role: 'system',
        content: `Deployment context loaded. Project: ${raw.project?.name ?? 'Unknown'}, Status: ${raw.status}, Branch: ${raw.branch}`,
        timestamp: new Date().toISOString(),
      };

      const welcomeMsg: ChatMessage = {
        role: 'assistant',
        content: this.buildWelcomeMessage(raw, patchData),
        timestamp: new Date().toISOString(),
        actions: this.buildInitialActions(raw, patchData),
      };

      const history = [systemMsg, welcomeMsg];

      await (this.prisma.deployment as any).update({
        where: { id: deploymentId },
        data: { aiChatHistory: history },
      });

      return history;
    } catch (err: any) {
      this.logger.error(
        `initializeChat failed for ${deploymentId}: ${err.message}`,
      );
      return [this.makeWelcomeFallback(null, null)];
    }
  }

  /** Safe fallback welcome when deployment data is unavailable */
  private makeWelcomeFallback(deployment: any, patchData: any): ChatMessage {
    return {
      role: 'assistant',
      content: patchData?.rootCause
        ? `Hi! I've analyzed the failure.\n\n**Root Cause:** ${patchData.rootCause}\n\n**Fix:** ${patchData.fix}\n\nWould you like me to apply the fix or review it first?`
        : `Hi! I'm your AI Debug Assistant. I can help you understand what went wrong and suggest fixes. What would you like to know?`,
      timestamp: new Date().toISOString(),
      actions: [{ type: 'retry_deploy', label: 'Retry Deployment' }],
    };
  }

  /** Generate AI response using Gemini */
  private async generateResponse(
    deployment: any,
    history: ChatMessage[],
  ): Promise<ChatResponse> {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');

    if (!apiKey) return this.fallbackResponse(deployment);

    try {
      const { GoogleGenerativeAI } = require('@google/generative-ai');
      const genAI = new GoogleGenerativeAI(apiKey);
      const modelName =
        this.configService.get<string>('GEMINI_MODEL') || 'gemini-1.5-flash';
      const model = genAI.getGenerativeModel({ model: modelName });

      const buildLogs = (deployment.buildLogs || '').slice(-2000);
      const patchData = deployment.aiPatchData;

      const conversationContext = history
        .filter((m) => m.role !== 'system')
        .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
        .join('\n');

      const prompt = `You are a friendly DevOps AI assistant helping debug a failed deployment. Explain errors in simple English and suggest actionable fixes.

PROJECT: ${deployment.project?.name || 'Unknown'}
FRAMEWORK: ${deployment.project?.framework || 'unknown'}
STATUS: ${deployment.status}
BRANCH: ${deployment.branch}

BUILD LOGS (last 2000 chars):
\`\`\`
${buildLogs}
\`\`\`

${
  patchData
    ? `AI-GENERATED FIX:
Root cause: ${patchData.rootCause}
Fix: ${patchData.fix}
Files to change: ${(patchData.filesChanged || []).map((f: any) => f.filePath).join(', ') || 'none'}`
    : ''
}

CONVERSATION:
${conversationContext}

Respond with a helpful, concise message in plain English. Do NOT use JSON format. Keep responses under 300 words. Be encouraging and constructive.`;

      const result = await model.generateContent(prompt);
      const text = result.response.text().trim();

      const actions: ChatAction[] = [];
      if (patchData?.filesChanged?.length > 0) {
        actions.push(
          { type: 'show_diff', label: 'View Proposed Changes' },
          { type: 'apply_fix', label: 'Apply Fix & Redeploy' },
        );
      }
      actions.push({ type: 'retry_deploy', label: 'Retry Deployment' });

      const reply: ChatMessage = {
        role: 'assistant',
        content: text,
        timestamp: new Date().toISOString(),
        actions,
      };

      return { reply, actions };
    } catch (error: any) {
      this.logger.error(`AI chat failed: ${error.message}`);
      return this.fallbackResponse(deployment);
    }
  }

  /** Fallback response when AI is unavailable */
  private fallbackResponse(deployment: any): ChatResponse {
    const patchData = deployment.aiPatchData;
    const content = patchData
      ? `I've analyzed the build logs and found the issue:\n\n**Root Cause:** ${patchData.rootCause}\n\n**Suggested Fix:** ${patchData.fix}\n\nYou can apply the fix and redeploy, or review the changes first.`
      : `I can see the deployment failed. Here are some common things to check:\n\n1. Review the build logs for error messages\n2. Ensure all dependencies are correctly listed\n3. Check that environment variables are configured\n4. Verify the build command works locally\n\nWould you like me to try analyzing the logs in more detail?`;

    const actions: ChatAction[] = [];
    if (patchData) {
      actions.push(
        { type: 'show_diff', label: 'View Proposed Changes' },
        { type: 'apply_fix', label: 'Apply Fix & Redeploy' },
      );
    }
    actions.push({ type: 'retry_deploy', label: 'Retry Deployment' });

    const reply: ChatMessage = {
      role: 'assistant',
      content,
      timestamp: new Date().toISOString(),
      actions,
    };

    return { reply, actions };
  }

  /** Build welcome message based on deployment state */
  private buildWelcomeMessage(deployment: any, patchData: any): string {
    if (deployment.status === 'SUCCESS') {
      return `Great news! This deployment completed successfully. Is there anything you'd like to know about it?`;
    }

    let msg = `Hi! I'm here to help you debug this deployment issue.\n\n`;

    if (deployment.retryCount > 0) {
      msg += `This is attempt **${deployment.retryCount + 1} of 3**. `;
    }

    if (patchData?.rootCause) {
      msg += `\n\n**Root Cause:** ${patchData.rootCause}\n\n**Suggested Fix:** ${patchData.fix}\n\nWould you like me to apply this fix, or would you prefer to discuss it first?`;
    } else {
      msg += `I can see the deployment failed. Let me know if you'd like me to:\n\n• Explain what went wrong\n• Suggest a fix\n• Show the relevant logs\n\nJust ask in plain English!`;
    }

    return msg;
  }

  /** Build initial action buttons based on state */
  private buildInitialActions(deployment: any, patchData: any): ChatAction[] {
    const actions: ChatAction[] = [];

    if (patchData?.filesChanged?.length > 0) {
      actions.push(
        { type: 'show_diff', label: 'View Proposed Changes' },
        { type: 'apply_fix', label: 'Apply Fix & Redeploy' },
      );
    }

    if (deployment.status === 'FAILED') {
      actions.push({ type: 'retry_deploy', label: 'Retry Deployment' });
    }

    return actions;
  }
}
