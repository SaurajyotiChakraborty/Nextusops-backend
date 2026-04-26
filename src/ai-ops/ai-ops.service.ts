import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { GeminiProvider } from './error-analyzer.service';

export interface AIAnalysisResult {
  type:
    | 'SCALING'
    | 'COST_OPTIMIZATION'
    | 'DOWNTIME_PREVENTION'
    | 'SECURITY'
    | 'PERFORMANCE';
  title: string;
  description: string;
  explanation: string;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  suggestedAction: string;
  confidenceScore: number;
}

interface LiveRecommendation {
  id: string;
  type: string;
  title: string;
  description: string;
  explanation: string;
  riskLevel: string;
  suggestedAction: string;
  confidenceScore: number;
  projectName: string;
  projectId: string;
}

@Injectable()
export class AIOpsService {
  private readonly logger = new Logger(AIOpsService.name);

  // Cache: userId → { recommendations, cachedAt }
  private recCache = new Map<
    string,
    { recs: LiveRecommendation[]; cachedAt: number }
  >();
  private static readonly REC_CACHE_TTL = 3 * 60 * 1000; // 3 min

  constructor(
    private prisma: PrismaService,
    private geminiProvider: GeminiProvider,
  ) {}

  /**
   * Get accurate AI-powered recommendations based on live deployment data.
   * Uses Gemini to analyze deployment patterns and generate actionable insights.
   * Falls back to rule-based analysis if Gemini is unavailable.
   */
  async getRecommendations(userId: string): Promise<LiveRecommendation[]> {
    // Return cache if fresh
    const cached = this.recCache.get(userId);
    if (cached && Date.now() - cached.cachedAt < AIOpsService.REC_CACHE_TTL) {
      return cached.recs;
    }

    const projects = await this.prisma.project.findMany({
      where: {
        OR: [
          { userId },
          { team: { members: { some: { userId } } } },
        ],
      },
      include: {
        deployments: {
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: {
            id: true,
            status: true,
            buildTime: true,
            buildLogs: true,
            createdAt: true,
            url: true,
            containerId: true,
            retryCount: true,
          },
        },
      },
    });

    if (projects.length === 0) return [];

    let recommendations: LiveRecommendation[] = [];
    let recIndex = 0;

    // ── ALWAYS run rule-based analysis first (instant) ──
    for (const project of projects) {
      const deps = project.deployments;
      if (deps.length === 0) continue;

      const latest = deps[0];
      const failedCount = deps.filter((d) => d.status === 'FAILED').length;
      const avgBuildTime =
        deps
          .filter((d) => d.buildTime && d.buildTime > 0)
          .reduce((sum, d) => sum + (d.buildTime || 0), 0) /
        Math.max(deps.filter((d) => d.buildTime && d.buildTime > 0).length, 1);

      if (failedCount >= 3) {
        recommendations.push({
          id: `rec-${++recIndex}`,
          type: 'DOWNTIME_PREVENTION',
          title: 'Frequent Deployment Failures',
          description: `${failedCount} of the last ${deps.length} deployments failed.`,
          explanation: `A failure rate of ${Math.round((failedCount / deps.length) * 100)}% suggests systematic issues like dependency conflicts or environment mismatches.`,
          riskLevel: failedCount >= 4 ? 'HIGH' : 'MEDIUM',
          suggestedAction: 'Review build logs of recent failed deployments. Use the AI chat assistant to diagnose the root cause.',
          confidenceScore: 0.9,
          projectName: project.name,
          projectId: project.id,
        });
      }

      if (avgBuildTime > 120) {
        recommendations.push({
          id: `rec-${++recIndex}`,
          type: 'PERFORMANCE',
          title: 'Slow Build Times',
          description: `Average build time is ${Math.round(avgBuildTime)}s.`,
          explanation: 'Build times over 2 minutes impact developer productivity. Common causes: large Docker images, unoptimized dependencies.',
          riskLevel: avgBuildTime > 300 ? 'HIGH' : 'MEDIUM',
          suggestedAction: 'Use multi-stage Docker builds, add .dockerignore, and consider Alpine-based images.',
          confidenceScore: 0.85,
          projectName: project.name,
          projectId: project.id,
        });
      }

      if (latest.status === 'FAILED') {
        recommendations.push({
          id: `rec-${++recIndex}`,
          type: 'DOWNTIME_PREVENTION',
          title: 'Latest Deployment Failed',
          description: `The most recent deployment for "${project.name}" is in a failed state.`,
          explanation: 'A failed latest deployment means the project may be serving stale content or be completely down.',
          riskLevel: 'HIGH',
          suggestedAction: 'Open the deployment details and use "Chat with AI" to diagnose the failure, then redeploy.',
          confidenceScore: 0.95,
          projectName: project.name,
          projectId: project.id,
        });
      }

      if (latest.status === 'SUCCESS' && !latest.url) {
        recommendations.push({
          id: `rec-${++recIndex}`,
          type: 'PERFORMANCE',
          title: 'Deployment Has No Public URL',
          description: `"${project.name}" deployed successfully but has no URL assigned.`,
          explanation: 'This could indicate a port mapping or routing configuration issue.',
          riskLevel: 'MEDIUM',
          suggestedAction: 'Check the deployment configuration and ensure the correct port is exposed.',
          confidenceScore: 0.8,
          projectName: project.name,
          projectId: project.id,
        });
      }

      const daysSinceLastDeploy = (Date.now() - new Date(latest.createdAt).getTime()) / (1000 * 60 * 60 * 24);
      if (daysSinceLastDeploy > 30) {
        recommendations.push({
          id: `rec-${++recIndex}`,
          type: 'SECURITY',
          title: 'Stale Deployment',
          description: `"${project.name}" hasn't been redeployed in ${Math.round(daysSinceLastDeploy)} days.`,
          explanation: 'Stale deployments may be running outdated dependencies with known vulnerabilities.',
          riskLevel: daysSinceLastDeploy > 90 ? 'HIGH' : 'MEDIUM',
          suggestedAction: 'Redeploy with latest code to pick up dependency updates and security patches.',
          confidenceScore: 0.75,
          projectName: project.name,
          projectId: project.id,
        });
      }
    }

    // ── Try AI enhancement (non-blocking — merge if available) ──
    try {
      const aiRecs = await this.generateAIRecommendations(projects);
      // Merge AI recs, avoiding duplicates by title
      const existingTitles = new Set(recommendations.map((r) => r.title.toLowerCase()));
      for (const ar of aiRecs) {
        if (!existingTitles.has(ar.title.toLowerCase())) {
          recommendations.push({ ...ar, id: `rec-ai-${++recIndex}` });
        }
      }
    } catch {
      // AI enhancement is optional — rule-based results are already populated
    }



    // Sort by risk level (CRITICAL → HIGH → MEDIUM → LOW)
    const riskOrder: Record<string, number> = {
      CRITICAL: 0,
      HIGH: 1,
      MEDIUM: 2,
      LOW: 3,
    };
    recommendations.sort(
      (a, b) =>
        (riskOrder[a.riskLevel] ?? 4) - (riskOrder[b.riskLevel] ?? 4),
    );

    // Cache
    this.recCache.set(userId, {
      recs: recommendations,
      cachedAt: Date.now(),
    });

    return recommendations;
  }

  /**
   * Use Gemini to generate deeper, context-aware recommendations with AI-analyzed confidence scores
   */
  private async generateAIRecommendations(
    projects: any[],
  ): Promise<LiveRecommendation[]> {
    const model = (this.geminiProvider as any).model;
    if (!model) return [];

    // Build context for Gemini
    const projectSummaries = projects.map((p) => {
      const deps = p.deployments || [];
      const failedCount = deps.filter((d: any) => d.status === 'FAILED').length;
      const successCount = deps.filter(
        (d: any) => d.status === 'SUCCESS',
      ).length;
      const avgBuild =
        deps
          .filter((d: any) => d.buildTime > 0)
          .reduce((s: number, d: any) => s + d.buildTime, 0) /
        Math.max(
          deps.filter((d: any) => d.buildTime > 0).length,
          1,
        );
      const latestStatus = deps[0]?.status || 'NONE';
      const lastDeployAge = deps[0] ? (Date.now() - new Date(deps[0].createdAt).getTime()) / (1000 * 60 * 60 * 24) : -1;
      const hasUrl = deps[0]?.status === 'SUCCESS' ? !!deps[0]?.url : undefined;
      const latestLogs = deps[0]?.buildLogs
        ? deps[0].buildLogs.slice(-500)
        : '';

      return `Project: ${p.name}
  Latest status: ${latestStatus}
  Days since last deploy: ${Math.round(lastDeployAge)} days
  Has Public URL: ${hasUrl}
  Deployments: ${deps.length} total, ${successCount} success, ${failedCount} failed
  Avg build time: ${Math.round(avgBuild)}s
  Latest log tail: ${latestLogs}`;
    });

    const prompt = `You are an expert DevOps AI advisor for a deployment platform. Analyze these projects and generate actionable recommendations based on the actual metrics provided.

${projectSummaries.join('\n\n')}

CRITICAL REQUIREMENT FOR CONFIDENCE SCORE:
You must calculate a dynamic 'confidenceScore' (a decimal between 0.01 and 0.99) based on how certain you are of the recommendation based on the provided metrics. DO NOT use static fallback scores. An AI analysis should always calculate this dynamically based on the severity of the data (e.g., higher failure rates = higher confidence).

Return a JSON array of recommendations. Each object must have:
- type: one of "SCALING", "COST_OPTIMIZATION", "DOWNTIME_PREVENTION", "SECURITY", "PERFORMANCE"
- title: short title (max 60 chars)
- description: 1-2 sentence description
- explanation: technical analysis of why this matters
- riskLevel: one of "LOW", "MEDIUM", "HIGH", "CRITICAL"
- suggestedAction: specific actionable fix
- confidenceScore: dynamic decimal between 0.01 and 0.99 based on your AI analysis of the metrics
- projectName: which project this applies to
- projectId: leave as empty string

Only return recommendations that are genuinely useful — no generic advice. Address issues like frequent failures, slow builds, stale deployments, or missing URLs if you see them in the metrics.
Return 0 recommendations if everything looks fine.
Return ONLY the JSON array, no markdown fences.`;

    try {
      const result = await model.generateContent(prompt);
      const text = result.response.text().trim();

      // Parse — handle markdown-fenced JSON
      const cleaned = text
        .replace(/^```json?\s*/i, '')
        .replace(/```\s*$/, '')
        .trim();

      const parsed = JSON.parse(cleaned);
      if (!Array.isArray(parsed)) return [];

      // Validate and sanitize
      return parsed
        .filter(
          (r: any) =>
            r.title && r.description && r.riskLevel && r.suggestedAction,
        )
        .slice(0, 5) // Limit to 5 AI recommendations
        .map((r: any) => ({
          id: '',
          type: r.type || 'PERFORMANCE',
          title: r.title,
          description: r.description,
          explanation: r.explanation || '',
          riskLevel: r.riskLevel,
          suggestedAction: r.suggestedAction,
          confidenceScore:
            typeof r.confidenceScore === 'number'
              ? r.confidenceScore
              : 0.82, // Fallback if AI somehow fails to provide it
          projectName: r.projectName || '',
          projectId: r.projectId || '',
        }));
    } catch (err: any) {
      this.logger.warn(`AI recommendation generation failed: ${err.message}`);
      return [];
    }
  }

  async implementRecommendation(id: string) {
    return this.prisma.aIRecommendation.update({
      where: { id },
      data: { implemented: true },
    });
  }

  async dismissRecommendation(id: string) {
    return this.prisma.aIRecommendation.update({
      where: { id },
      data: { dismissed: true },
    });
  }
}
