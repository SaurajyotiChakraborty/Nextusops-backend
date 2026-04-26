import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/* ================================================================
   Interfaces — provider-agnostic, swap Gemini for OpenAI/Claude/etc.
   ================================================================ */

export interface ErrorAnalysis {
  errorTitle: string;
  simpleExplanation: string;
  suggestedFixes: string[];
  improvementTips: string[];
  severity: 'low' | 'medium' | 'high' | 'critical';
  category: string;
}

export interface SuccessAnalysis {
  title: string;
  summary: string;
  healthScore: number; // 0–100
  insights: string[];
  optimizations: string[];
  source: 'rules' | 'ai';
}

export interface AIAnalysisProvider {
  analyzeError(
    logs: string,
    exitCode?: number,
    errorMessage?: string,
  ): Promise<ErrorAnalysis>;
  generateSuccessInsight?(
    metrics: SuccessMetricsInput,
  ): Promise<SuccessAnalysis>;
}

export interface SuccessMetricsInput {
  serviceName: string;
  cpu: number;
  memoryMB: number;
  memoryLimitMB: number;
  uptime: number | null;
  buildTime: number | null;
  status: string;
  replicas: number;
}

/* ================================================================
   Rule-Based Fallback — handles common errors without hitting an LLM
   ================================================================ */

interface RuleMatch {
  pattern: RegExp;
  analysis: ErrorAnalysis;
}

const RULE_DATABASE: RuleMatch[] = [
  {
    pattern: /EADDRINUSE|address already in use|port.*in use/i,
    analysis: {
      errorTitle: 'Port Already In Use',
      simpleExplanation:
        "The port your application is trying to use is already occupied by another process. This typically happens when a previous instance of your app didn't shut down properly.",
      suggestedFixes: [
        'Stop the other process using that port (find it with: lsof -i :PORT or netstat -ano)',
        'Change your app to use a different port via the PORT environment variable',
        'Restart Docker to release all held ports',
      ],
      improvementTips: [
        'Use dynamic port assignment so NexusOps can auto-assign available ports',
        'Add a graceful shutdown handler to your app (SIGTERM handling)',
      ],
      severity: 'medium',
      category: 'networking',
    },
  },
  {
    pattern: /ENOENT|no such file or directory|command not found|not found/i,
    analysis: {
      errorTitle: 'Missing File or Command',
      simpleExplanation:
        "Your application is trying to access a file or run a command that doesn't exist in the container. This usually means a dependency wasn't installed or a build step was skipped.",
      suggestedFixes: [
        'Check that all dependencies are listed in package.json',
        'Make sure your build command runs before the start command',
        'Verify the Dockerfile copies all required files into the container',
      ],
      improvementTips: [
        'Use a .dockerignore file to avoid excluding important files',
        'Run npm ci instead of npm install for more reliable builds',
      ],
      severity: 'high',
      category: 'configuration',
    },
  },
  {
    pattern:
      /ENOMEM|out of memory|OOMKilled|memory limit|JavaScript heap out of memory/i,
    analysis: {
      errorTitle: 'Out of Memory',
      simpleExplanation:
        "Your application ran out of memory. The container's memory limit was exceeded, causing it to be killed.",
      suggestedFixes: [
        'Increase the memory limit in your deployment settings (Advanced Mode)',
        'Add --max-old-space-size=512 to your Node.js start script',
        'Check for memory leaks in your application code',
      ],
      improvementTips: [
        'Monitor memory usage over time to find the right limit',
        'Use a profiler to identify memory-intensive operations',
      ],
      severity: 'critical',
      category: 'resources',
    },
  },
  {
    pattern:
      /ECONNREFUSED|connection refused|Cannot connect|failed to connect/i,
    analysis: {
      errorTitle: 'Connection Refused',
      simpleExplanation:
        'Your app tried to connect to another service (like a database or API) but the connection was refused. The target service may not be running or the network configuration is wrong.',
      suggestedFixes: [
        'Verify the database/service URL in your environment variables',
        'Ensure the target service is running and accessible from the container',
        'Check if firewall rules are blocking the connection',
      ],
      improvementTips: [
        'Use Docker networking (service names) instead of localhost for inter-service communication',
        'Add a health check that waits for dependencies before starting',
      ],
      severity: 'high',
      category: 'networking',
    },
  },
  {
    pattern: /npm ERR!|npm warn|Module not found|Cannot find module/i,
    analysis: {
      errorTitle: 'Missing Node Module',
      simpleExplanation:
        "A required npm package is missing. This happens when dependencies aren't properly installed during the build process.",
      suggestedFixes: [
        'Run npm install locally and commit the updated package-lock.json',
        'Check that the missing module is listed in dependencies (not just devDependencies if used at runtime)',
        'Clear npm cache and try redeploying: npm cache clean --force',
      ],
      improvementTips: [
        'Use npm ci for deterministic installs in CI/CD',
        'Pin your Node.js version in .nvmrc or engines field',
      ],
      severity: 'medium',
      category: 'dependencies',
    },
  },
  {
    pattern: /SyntaxError|Unexpected token|Cannot use import statement/i,
    analysis: {
      errorTitle: 'Syntax Error',
      simpleExplanation:
        'Your application has a JavaScript/TypeScript syntax error that prevents it from starting. This could be an incompatible Node.js version or missing transpilation step.',
      suggestedFixes: [
        'Check for typos or missing brackets in your code',
        'Ensure your app is built (transpiled) before running in production',
        'Verify the Node.js version matches what your code requires',
      ],
      improvementTips: [
        'Add a build step to your Dockerfile (npm run build)',
        'Use the engines field in package.json to specify Node version',
      ],
      severity: 'high',
      category: 'code',
    },
  },
  {
    pattern: /permission denied|EACCES|chmod/i,
    analysis: {
      errorTitle: 'Permission Denied',
      simpleExplanation:
        "The container doesn't have permission to access a file or directory. This is usually caused by running the process as a non-root user without proper file ownership.",
      suggestedFixes: [
        'Add USER node in your Dockerfile and ensure files are owned by that user',
        'Use chmod to set proper file permissions in the Dockerfile',
        'Avoid writing to root-owned directories at runtime',
      ],
      improvementTips: [
        'Running as non-root is a security best practice — keep it!',
        'Use volumes for writable data instead of the container filesystem',
      ],
      severity: 'medium',
      category: 'security',
    },
  },
  {
    pattern: /Exited with code 137|signal: killed|SIGKILL/i,
    analysis: {
      errorTitle: 'Container Killed (Exit 137)',
      simpleExplanation:
        'Your container was forcefully terminated, usually due to running out of memory or a manual kill signal.',
      suggestedFixes: [
        'Increase the memory limit in Advanced Mode deployment settings',
        'Review your application for memory leaks',
        'Check if Docker has enough global memory allocated',
      ],
      improvementTips: [
        'Set up memory monitoring alerts',
        'Consider using a lighter base image (alpine) to reduce overhead',
      ],
      severity: 'critical',
      category: 'resources',
    },
  },
];

/* ================================================================
   Gemini AI Provider
   ================================================================ */

@Injectable()
export class GeminiProvider implements AIAnalysisProvider {
  private readonly logger = new Logger(GeminiProvider.name);
  private genAI: any = null;
  private model: any = null;

  constructor(private configService: ConfigService) {
    const apiKey = this.configService.get<string>('GEMINI_API_KEY');
    if (apiKey) {
      try {
        // Dynamic import to avoid hard dependency
        const { GoogleGenerativeAI } = require('@google/generative-ai');
        this.genAI = new GoogleGenerativeAI(apiKey);
        const modelName =
          this.configService.get<string>('GEMINI_MODEL') || 'gemini-1.5-flash';
        this.model = this.genAI.getGenerativeModel({ model: modelName });
        this.logger.log('Gemini AI provider initialized');
      } catch (error: any) {
        this.logger.warn(
          `Gemini init failed: ${error.message}. Using rule-based fallback.`,
        );
      }
    } else {
      this.logger.log(
        'No GEMINI_API_KEY found — using rule-based fallback only',
      );
    }
  }

  async analyzeError(
    logs: string,
    exitCode?: number,
    errorMessage?: string,
  ): Promise<ErrorAnalysis> {
    if (!this.model) {
      throw new Error('Gemini not configured');
    }

    const prompt = `You are a DevOps expert helping a beginner user understand why their deployed container/service failed. Analyze the following information and provide a structured explanation.

Container Logs (last 100 lines):
\`\`\`
${logs.slice(-5000)}
\`\`\`

${exitCode !== undefined ? `Exit Code: ${exitCode}` : ''}
${errorMessage ? `Error Message: ${errorMessage}` : ''}

Respond ONLY with a valid JSON object (no markdown, no code fences) in this exact format:
{
    "errorTitle": "Short, descriptive title (max 10 words)",
    "simpleExplanation": "Clear explanation in plain English that a beginner can understand (2-3 sentences)",
    "suggestedFixes": ["Step 1...", "Step 2...", "Step 3..."],
    "improvementTips": ["Tip 1...", "Tip 2..."],
    "severity": "low|medium|high|critical",
    "category": "networking|resources|configuration|dependencies|code|security|unknown"
}`;

    try {
      const result = await this.model.generateContent(prompt);
      const text = result.response.text().trim();

      // Clean potential markdown fences
      const cleanJson = text
        .replace(/^```json?\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
      const parsed = JSON.parse(cleanJson) as ErrorAnalysis;

      // Validate required fields
      if (
        !parsed.errorTitle ||
        !parsed.simpleExplanation ||
        !parsed.suggestedFixes
      ) {
        throw new Error('Missing required fields in AI response');
      }

      return parsed;
    } catch (error: any) {
      this.logger.error(`Gemini analysis failed: ${error.message}`);
      throw error;
    }
  }

  async generateSuccessInsight(
    metrics: SuccessMetricsInput,
  ): Promise<SuccessAnalysis> {
    if (!this.model) {
      throw new Error('Gemini not configured');
    }

    const prompt = `You are a friendly DevOps assistant. A user's service is running successfully. Provide a brief, encouraging health summary and practical optimization tips.

Service: ${metrics.serviceName}
Status: ${metrics.status}
CPU: ${metrics.cpu.toFixed(1)}%
Memory: ${metrics.memoryMB.toFixed(0)} MB / ${metrics.memoryLimitMB} MB (${((metrics.memoryMB / metrics.memoryLimitMB) * 100).toFixed(0)}%)
Uptime: ${metrics.uptime ? Math.floor(metrics.uptime / 3600) + ' hours' : 'unknown'}
Build Time: ${metrics.buildTime ? metrics.buildTime + 's' : 'unknown'}
Replicas: ${metrics.replicas}

Respond ONLY with a valid JSON object (no markdown, no code fences):
{
    "title": "Short positive title (max 8 words)",
    "summary": "2-3 sentence friendly summary about the service health",
    "healthScore": 85,
    "insights": ["Insight about current performance...", "Another observation..."],
    "optimizations": ["Optional optimization suggestion..."]
}`;

    try {
      const result = await this.model.generateContent(prompt);
      const text = result.response.text().trim();
      const cleanJson = text
        .replace(/^```json?\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
      const parsed = JSON.parse(cleanJson);
      return { ...parsed, source: 'ai' };
    } catch (error: any) {
      this.logger.error(`Gemini success insight failed: ${error.message}`);
      throw error;
    }
  }
}

/* ================================================================
   Error Analyzer Service — orchestrates rule-based + AI fallback
   ================================================================ */

@Injectable()
export class ErrorAnalyzerService {
  private readonly logger = new Logger(ErrorAnalyzerService.name);

  constructor(private geminiProvider: GeminiProvider) {}

  /**
   * Analyze error: try rules first, fall back to Gemini for complex/unknown errors
   */
  async analyze(
    logs: string,
    exitCode?: number,
    errorMessage?: string,
  ): Promise<ErrorAnalysis & { source: 'rules' | 'ai' }> {
    // Step 1: Try rule-based detection
    const combinedText = `${logs}\n${errorMessage || ''}`;
    for (const rule of RULE_DATABASE) {
      if (rule.pattern.test(combinedText)) {
        this.logger.debug(`Rule match: ${rule.analysis.errorTitle}`);
        return { ...rule.analysis, source: 'rules' };
      }
    }

    // Step 2: Try Gemini AI for unknown errors
    try {
      const aiResult = await this.geminiProvider.analyzeError(
        logs,
        exitCode,
        errorMessage,
      );
      return { ...aiResult, source: 'ai' };
    } catch (error: any) {
      this.logger.warn(
        `AI fallback failed: ${error.message}. Using generic analysis.`,
      );
    }

    // Step 3: Generic fallback
    return {
      errorTitle: 'Deployment Failed',
      simpleExplanation: `Your deployment failed${exitCode ? ` with exit code ${exitCode}` : ''}. Review the logs below to identify the issue.`,
      suggestedFixes: [
        'Check the build logs for error messages',
        'Verify your application runs locally before deploying',
        'Ensure all environment variables are configured',
      ],
      improvementTips: [
        'Add a health check endpoint to your application',
        'Use structured logging for easier debugging',
      ],
      severity: exitCode === 137 ? 'critical' : 'high',
      category: 'unknown',
      source: 'rules',
    };
  }

  /**
   * Analyze a successful service — provide health insights + optimization tips
   */
  async analyzeSuccess(metrics: SuccessMetricsInput): Promise<SuccessAnalysis> {
    // Try Gemini first
    try {
      return await this.geminiProvider.generateSuccessInsight(metrics);
    } catch (error: any) {
      this.logger.debug(
        `AI success insight unavailable: ${error.message}. Using rules.`,
      );
    }

    // Rule-based success analysis
    const memPercent =
      metrics.memoryLimitMB > 0
        ? (metrics.memoryMB / metrics.memoryLimitMB) * 100
        : 0;
    const uptimeHours = metrics.uptime ? Math.floor(metrics.uptime / 3600) : 0;

    const insights: string[] = [];
    const optimizations: string[] = [];
    let healthScore = 90;

    // CPU analysis
    if (metrics.cpu < 5) {
      insights.push(
        'CPU usage is very low, indicating the service is idle or handling minimal load.',
      );
      optimizations.push(
        'Consider reducing CPU allocation to save resources if traffic is consistently low.',
      );
    } else if (metrics.cpu < 40) {
      insights.push(
        'CPU usage is at a comfortable level with plenty of headroom for traffic spikes.',
      );
    } else if (metrics.cpu > 80) {
      insights.push(
        'CPU usage is high — the service is under significant load.',
      );
      optimizations.push(
        'Consider scaling horizontally by increasing replicas, or optimizing hot code paths.',
      );
      healthScore -= 15;
    }

    // Memory analysis
    if (memPercent > 85) {
      insights.push(
        `Memory usage is at ${memPercent.toFixed(0)}% of the limit — getting close to the ceiling.`,
      );
      optimizations.push(
        'Increase the memory limit or investigate potential memory leaks to prevent OOM kills.',
      );
      healthScore -= 10;
    } else if (memPercent > 50) {
      insights.push(
        'Memory usage is moderate and within safe operating range.',
      );
    } else {
      insights.push('Memory usage is low, leaving ample room for growth.');
    }

    // Uptime
    if (uptimeHours > 24) {
      insights.push(
        `Service has been running stably for ${uptimeHours} hours — great stability!`,
      );
      healthScore = Math.min(healthScore + 5, 100);
    }

    // Build time
    if (metrics.buildTime && metrics.buildTime > 120) {
      optimizations.push(
        'Build time exceeds 2 minutes — consider Docker layer caching or a multi-stage build.',
      );
    }

    // Replicas
    if (metrics.replicas === 1) {
      optimizations.push(
        'Running a single replica — add at least one more for high availability.',
      );
    }

    const title =
      healthScore >= 85
        ? 'Service Running Smoothly'
        : healthScore >= 60
          ? 'Service Healthy with Room to Improve'
          : 'Service Needs Attention';

    const summary =
      healthScore >= 85
        ? `Your service "${metrics.serviceName}" is running well with stable resource usage. All systems are operating within normal parameters.`
        : `Your service "${metrics.serviceName}" is operational but some metrics suggest room for optimization. Consider the suggestions below.`;

    return {
      title,
      summary,
      healthScore,
      insights,
      optimizations,
      source: 'rules',
    };
  }
}
