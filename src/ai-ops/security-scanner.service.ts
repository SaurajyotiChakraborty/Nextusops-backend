import { Injectable, Logger } from '@nestjs/common';
import Docker = require('dockerode');
import { GeminiProvider } from './error-analyzer.service';

/* ================================================================
   Interfaces
   ================================================================ */

export interface SecurityFinding {
  id: string;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  category:
    | 'container'
    | 'network'
    | 'dependencies'
    | 'configuration'
    | 'runtime';
  title: string;
  description: string;
  impact: string;
  suggestion: string;
  affectedService: string;
  detectedAt: string;
}

export interface SecurityScanResult {
  projectId: string;
  scannedAt: string;
  totalFindings: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  overallRisk: 'low' | 'medium' | 'high' | 'critical';
  findings: SecurityFinding[];
  aiSummary?: string;
}

export type ScanStatus = 'pending' | 'scanning' | 'completed' | 'failed';

export interface ScanJob {
  scanId: string;
  projectId: string;
  status: ScanStatus;
  result: SecurityScanResult | null;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
  attempt: number;
}

/* ================================================================
   Rule-based container inspection patterns
   ================================================================ */

interface InspectionRule {
  check: (info: any) => boolean;
  finding: Omit<SecurityFinding, 'id' | 'affectedService' | 'detectedAt'>;
}

const CONTAINER_RULES: InspectionRule[] = [
  {
    check: (info) => {
      const user = info.Config?.User;
      return !user || user === '' || user === 'root' || user === '0';
    },
    finding: {
      riskLevel: 'high',
      category: 'container',
      title: 'Container Running as Root',
      description:
        'This container is running as the root user, which gives it full system-level permissions inside the container.',
      impact:
        'If an attacker gains access to the container, they could modify system files, install malware, or escalate privileges to the host.',
      suggestion:
        'Add a USER directive in your Dockerfile (e.g., USER node or USER 1001) to run as a non-root user.',
    },
  },
  {
    check: (info) => info.Config?.Privileged === true,
    finding: {
      riskLevel: 'critical',
      category: 'container',
      title: 'Privileged Mode Enabled',
      description:
        'This container is running in privileged mode, giving it almost unrestricted access to the host system.',
      impact:
        'A compromised container could access all host devices, modify kernel parameters, and potentially take over the entire server.',
      suggestion:
        'Remove the --privileged flag. Use specific capabilities (--cap-add) only when needed.',
    },
  },
  {
    check: (info) => {
      const caps = info.HostConfig?.CapAdd || [];
      return caps.some((c: string) =>
        ['SYS_ADMIN', 'NET_ADMIN', 'ALL'].includes(c),
      );
    },
    finding: {
      riskLevel: 'high',
      category: 'container',
      title: 'Dangerous Linux Capabilities Added',
      description:
        'This container has been granted elevated Linux capabilities (SYS_ADMIN, NET_ADMIN, or ALL) that extend its powers beyond normal operation.',
      impact:
        'These capabilities can be exploited to mount filesystems, manipulate network settings, or escape the container.',
      suggestion:
        'Remove unnecessary capabilities. Only add the minimum required capabilities for your application.',
    },
  },
  {
    check: (info) => {
      const readOnly = info.HostConfig?.ReadonlyRootfs;
      return readOnly === false || readOnly === undefined;
    },
    finding: {
      riskLevel: 'low',
      category: 'container',
      title: 'Writable Root Filesystem',
      description:
        "The container's root filesystem is writable, allowing processes to modify system files.",
      impact:
        'An attacker could modify binaries or configuration files within the container to maintain persistence.',
      suggestion:
        'Set the read-only flag (--read-only) and use tmpfs or volumes for directories that need writes.',
    },
  },
  {
    check: (info) => {
      const env = info.Config?.Env || [];
      return env.some((e: string) => {
        const lower = e.toLowerCase();
        return (
          (lower.includes('password=') ||
            lower.includes('secret=') ||
            lower.includes('api_key=') ||
            lower.includes('token=')) &&
          !lower.includes('***') &&
          !lower.includes('placeholder')
        );
      });
    },
    finding: {
      riskLevel: 'high',
      category: 'configuration',
      title: 'Sensitive Data in Environment Variables',
      description:
        'The container has environment variables that appear to contain secrets (passwords, API keys, tokens) in plain text.',
      impact:
        'Environment variables are visible in Docker inspect output, logs, and process listings — making secrets easy to leak.',
      suggestion:
        'Use Docker secrets, a secrets manager (e.g., AWS Secrets Manager), or a .env file that is not committed to version control.',
    },
  },
  {
    check: (info) => {
      const mounts = info.Mounts || [];
      return mounts.some(
        (m: any) =>
          m.Source === '/var/run/docker.sock' ||
          m.Destination === '/var/run/docker.sock',
      );
    },
    finding: {
      riskLevel: 'critical',
      category: 'container',
      title: 'Docker Socket Mounted',
      description:
        'The Docker socket (/var/run/docker.sock) is mounted into this container, giving it full control over the Docker daemon.',
      impact:
        'This is equivalent to root access on the host. A compromised container could start, stop, or modify any container on the system.',
      suggestion:
        'Remove the Docker socket mount unless absolutely necessary. Use Docker API over TLS with authentication instead.',
    },
  },
];

const PORT_RULES: InspectionRule[] = [
  {
    check: (info) => {
      const ports = info.HostConfig?.PortBindings || {};
      return Object.values(ports).some((bindings: any) =>
        bindings?.some(
          (b: any) => b.HostIp === '0.0.0.0' || b.HostIp === '' || !b.HostIp,
        ),
      );
    },
    finding: {
      riskLevel: 'medium',
      category: 'network',
      title: 'Ports Exposed on All Interfaces',
      description:
        'One or more ports are bound to 0.0.0.0, making them accessible from all network interfaces including the public internet.',
      impact:
        "Services intended for internal use could be accessed by anyone who can reach the server's public IP.",
      suggestion:
        'Bind ports to 127.0.0.1 for internal services, or use Docker networks for inter-service communication.',
    },
  },
  {
    check: (info) => {
      const ports = info.HostConfig?.PortBindings || {};
      const dangerousPorts = ['22', '3306', '5432', '27017', '6379', '9200'];
      return Object.keys(ports).some((p) => {
        const portNum = p.split('/')[0];
        return dangerousPorts.includes(portNum);
      });
    },
    finding: {
      riskLevel: 'high',
      category: 'network',
      title: 'Sensitive Service Port Exposed',
      description:
        'A database or administrative port (SSH, MySQL, PostgreSQL, MongoDB, Redis, Elasticsearch) is directly exposed.',
      impact:
        'Direct exposure of database ports is a common attack vector. Automated scanners constantly probe these ports.',
      suggestion:
        'Remove the port mapping and use Docker internal networking. Access databases only through your application containers.',
    },
  },
];

const IMAGE_RULES: InspectionRule[] = [
  {
    check: (info) => {
      const image = (info.Config?.Image || '').toLowerCase();
      return image.includes(':latest') || !image.includes(':');
    },
    finding: {
      riskLevel: 'medium',
      category: 'configuration',
      title: 'Using :latest or Untagged Image',
      description:
        'The container uses the :latest tag or an untagged image, which means the exact version is unpredictable.',
      impact:
        'A new :latest push could introduce breaking changes or vulnerabilities without your knowledge.',
      suggestion:
        'Pin your images to specific version tags (e.g., node:20-alpine instead of node:latest).',
    },
  },
  {
    check: (info) => {
      const image = (info.Config?.Image || '').toLowerCase();
      return (
        !image.includes('alpine') &&
        !image.includes('slim') &&
        !image.includes('distroless') &&
        (image.startsWith('node:') ||
          image.startsWith('python:') ||
          image.startsWith('ubuntu:') ||
          image.startsWith('debian:'))
      );
    },
    finding: {
      riskLevel: 'low',
      category: 'configuration',
      title: 'Using Full Base Image',
      description:
        'The container uses a full-size base image instead of a minimal variant (alpine, slim, distroless).',
      impact:
        'Larger images have more packages, which increases the attack surface and the number of potential vulnerabilities.',
      suggestion:
        'Switch to an alpine or slim variant (e.g., node:20-alpine) to minimize the attack surface.',
    },
  },
];

/* ================================================================
   Security Scanner Service — Background-first, non-blocking
   ================================================================ */

const MAX_RETRY_ATTEMPTS = 3;
const SCAN_CACHE_TTL_MS = 5 * 60 * 1000; // 5-minute cache
const MAX_STORED_JOBS = 200;

@Injectable()
export class SecurityScannerService {
  private readonly logger = new Logger(SecurityScannerService.name);
  private docker: Docker;

  // In-memory scan job store (keyed by scanId)
  private scanJobs = new Map<string, ScanJob>();

  // Cache: projectId → last completed result (avoids redundant scans)
  private resultCache = new Map<
    string,
    { result: SecurityScanResult; cachedAt: number }
  >();

  // Live container ID set — refreshed once per scan batch
  private liveContainerIds: Set<string> | null = null;
  private liveContainersFetchedAt = 0;
  private static readonly LIVE_IDS_TTL_MS = 30_000; // 30s

  constructor(private geminiProvider: GeminiProvider) {
    this.docker = new Docker();
  }

  /* ────────────────────────────────────────────
     Public API — non-blocking scan dispatch
     ──────────────────────────────────────────── */

  /**
   * Queue a background scan for a project.
   * Returns immediately with a scanId the client can poll.
   * De-duplicated: won't spawn a second scan if one is already active.
   */
  queueScan(
    projectId: string,
    containerIds: string[],
  ): ScanJob {
    // De-duplicate: if there's already an active scan for this project, return it
    for (const job of this.scanJobs.values()) {
      if (
        job.projectId === projectId &&
        (job.status === 'pending' || job.status === 'scanning')
      ) {
        return job;
      }
    }

    // Skip if we have a fresh cache (less than 2 minutes old)
    const cached = this.resultCache.get(projectId);
    if (cached && Date.now() - cached.cachedAt < 2 * 60 * 1000) {
      // Return a synthetic completed job pointing to cached data
      const syntheticJob: ScanJob = {
        scanId: `cached-${projectId}`,
        projectId,
        status: 'completed',
        result: cached.result,
        error: null,
        startedAt: new Date(cached.cachedAt).toISOString(),
        completedAt: new Date(cached.cachedAt).toISOString(),
        attempt: 0,
      };
      return syntheticJob;
    }

    const scanId = `scan-${projectId}-${Date.now()}`;
    const job: ScanJob = {
      scanId,
      projectId,
      status: 'pending',
      result: null,
      error: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
      attempt: 0,
    };
    this.scanJobs.set(scanId, job);
    this.pruneOldJobs();

    // Fire-and-forget — runs in background
    setImmediate(() => this.runScanWithRetry(job, containerIds));

    return job;
  }

  /**
   * Get the status/result of a queued scan.
   */
  getScanJob(scanId: string): ScanJob | null {
    return this.scanJobs.get(scanId) ?? null;
  }

  /**
   * Get latest completed result for a project (from cache).
   * Returns null if no cached result or cache expired.
   */
  getCachedResult(projectId: string): SecurityScanResult | null {
    const entry = this.resultCache.get(projectId);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > SCAN_CACHE_TTL_MS) {
      this.resultCache.delete(projectId);
      return null;
    }
    return entry.result;
  }

  /**
   * Synchronous scan — kept for backward compatibility.
   * Uses cache if available, otherwise runs inline.
   */
  async scanProject(
    projectId: string,
    containers: string[],
  ): Promise<SecurityScanResult> {
    // Return cached result if fresh
    const cached = this.getCachedResult(projectId);
    if (cached) return cached;

    const result = await this.executeScan(projectId, containers);
    this.resultCache.set(projectId, {
      result,
      cachedAt: Date.now(),
    });
    return result;
  }

  /**
   * Quick scan a single container
   */
  async scanContainer(containerId: string): Promise<SecurityFinding[]> {
    const result = await this.executeScan('single', [containerId]);
    return result.findings;
  }

  /* ────────────────────────────────────────────
     Background worker — retry loop
     ──────────────────────────────────────────── */

  private async runScanWithRetry(
    job: ScanJob,
    containerIds: string[],
  ): Promise<void> {
    while (job.attempt < MAX_RETRY_ATTEMPTS) {
      job.attempt++;
      job.status = 'scanning';

      try {
        const result = await this.executeScan(job.projectId, containerIds);
        job.status = 'completed';
        job.result = result;
        job.completedAt = new Date().toISOString();

        // Update cache
        this.resultCache.set(job.projectId, {
          result,
          cachedAt: Date.now(),
        });

        this.logger.log(
          `[Scan] ${job.projectId} completed — ${result.totalFindings} findings (attempt ${job.attempt})`,
        );
        return;
      } catch (err: any) {
        this.logger.warn(
          `[Scan] ${job.projectId} failed attempt ${job.attempt}/${MAX_RETRY_ATTEMPTS}: ${err.message}`,
        );

        if (job.attempt >= MAX_RETRY_ATTEMPTS) {
          job.status = 'failed';
          job.error = err.message;
          job.completedAt = new Date().toISOString();
          return;
        }

        // Brief backoff before retry
        await new Promise((r) => setTimeout(r, 1000 * job.attempt));
      }
    }
  }

  /* ────────────────────────────────────────────
     Core scan logic
     ──────────────────────────────────────────── */

  private async executeScan(
    projectId: string,
    containers: string[],
  ): Promise<SecurityScanResult> {
    const findings: SecurityFinding[] = [];
    let findingIndex = 0;

    // Refresh live container ID set (cached 30s)
    const liveIds = await this.getLiveContainerIds();

    // Track stale containers for a single summary log
    let staleCount = 0;
    let scannedCount = 0;

    for (const containerId of containers) {
      const shortId = containerId.slice(0, 12);

      // Skip stale containers silently
      if (
        liveIds.size > 0 &&
        !liveIds.has(containerId) &&
        !liveIds.has(shortId)
      ) {
        staleCount++;
        continue;
      }

      try {
        const container = this.docker.getContainer(containerId);
        const info = await container.inspect();
        const serviceName =
          info.Name?.replace(/^\//, '') || shortId;
        scannedCount++;

        // Run all rule categories
        const allRules = [...CONTAINER_RULES, ...PORT_RULES, ...IMAGE_RULES];
        for (const rule of allRules) {
          try {
            if (rule.check(info)) {
              findings.push({
                ...rule.finding,
                id: `sec-${++findingIndex}`,
                affectedService: serviceName,
                detectedAt: new Date().toISOString(),
              });
            }
          } catch {
            // Rule check failed, skip
          }
        }

        // Health check
        if (!info.Config?.Healthcheck) {
          findings.push({
            id: `sec-${++findingIndex}`,
            riskLevel: 'medium',
            category: 'runtime',
            title: 'No Health Check Configured',
            description:
              'This container does not have a Docker health check configured.',
            impact:
              'Without a health check, Docker cannot detect if the application inside has crashed or become unresponsive, leading to silent failures.',
            suggestion:
              'Add a HEALTHCHECK instruction to your Dockerfile or use --health-cmd in docker run.',
            affectedService: serviceName,
            detectedAt: new Date().toISOString(),
          });
        }

        // Restart policy
        const restartPolicy = info.HostConfig?.RestartPolicy?.Name;
        if (!restartPolicy || restartPolicy === '' || restartPolicy === 'no') {
          findings.push({
            id: `sec-${++findingIndex}`,
            riskLevel: 'medium',
            category: 'runtime',
            title: 'No Restart Policy',
            description:
              'This container has no automatic restart policy. If it crashes, it will stay down.',
            impact:
              'Service outages will require manual intervention to restart the container.',
            suggestion:
              'Set a restart policy like "unless-stopped" or "on-failure:5" for automatic recovery.',
            affectedService: serviceName,
            detectedAt: new Date().toISOString(),
          });
        }

        // Memory limits
        const memLimit = info.HostConfig?.Memory;
        if (!memLimit || memLimit === 0) {
          findings.push({
            id: `sec-${++findingIndex}`,
            riskLevel: 'medium',
            category: 'runtime',
            title: 'No Memory Limit Set',
            description:
              'This container has no memory limit, allowing it to consume all available host memory.',
            impact:
              'A memory leak could cause the container to use all host memory, crashing other services and potentially the host.',
            suggestion:
              'Set a memory limit using --memory flag (e.g., --memory=512m) based on your application needs.',
            affectedService: serviceName,
            detectedAt: new Date().toISOString(),
          });
        }
      } catch (err: any) {
        // Silently skip 404 containers (already gone)
        if (
          err.message?.includes('no such container') ||
          err.statusCode === 404
        ) {
          staleCount++;
          continue;
        }
        this.logger.warn(
          `Failed to inspect container ${shortId}: ${err.message}`,
        );
      }
    }

    // Single summarized log instead of per-container noise
    if (staleCount > 0) {
      this.logger.log(
        `[Scan] ${projectId}: Skipped ${staleCount} stale container(s), scanned ${scannedCount} live container(s)`,
      );
    }

    // If no containers provided, scan all running containers
    if (containers.length === 0) {
      try {
        const allContainers = await this.docker.listContainers();
        if (allContainers.length > 0) {
          return this.executeScan(
            projectId,
            allContainers.map((c) => c.Id),
          );
        }
      } catch {
        // Docker not available
      }
    }

    // Count severities
    const criticalCount = findings.filter(
      (f) => f.riskLevel === 'critical',
    ).length;
    const highCount = findings.filter((f) => f.riskLevel === 'high').length;
    const mediumCount = findings.filter(
      (f) => f.riskLevel === 'medium',
    ).length;
    const lowCount = findings.filter((f) => f.riskLevel === 'low').length;

    const overallRisk: SecurityScanResult['overallRisk'] =
      criticalCount > 0
        ? 'critical'
        : highCount > 0
          ? 'high'
          : mediumCount > 0
            ? 'medium'
            : 'low';

    // Generate AI summary if Gemini is available and there are findings
    let aiSummary: string | undefined;
    if (findings.length > 0) {
      try {
        aiSummary = await this.generateAISummary(findings);
      } catch {
        // AI summary is optional
      }
    }

    // Sort findings by severity (critical first)
    const severityOrder: Record<string, number> = {
      critical: 0,
      high: 1,
      medium: 2,
      low: 3,
    };
    findings.sort(
      (a, b) => severityOrder[a.riskLevel] - severityOrder[b.riskLevel],
    );

    return {
      projectId,
      scannedAt: new Date().toISOString(),
      totalFindings: findings.length,
      criticalCount,
      highCount,
      mediumCount,
      lowCount,
      overallRisk,
      findings,
      aiSummary,
    };
  }

  /* ────────────────────────────────────────────
     Helpers
     ──────────────────────────────────────────── */

  /**
   * Lazily fetch and cache the set of live Docker container IDs.
   * Refreshed every 30 seconds to avoid hammering the Docker daemon.
   */
  private async getLiveContainerIds(): Promise<Set<string>> {
    const now = Date.now();
    if (
      this.liveContainerIds &&
      now - this.liveContainersFetchedAt <
        SecurityScannerService.LIVE_IDS_TTL_MS
    ) {
      return this.liveContainerIds;
    }

    const ids = new Set<string>();
    try {
      const containers = await this.docker.listContainers({ all: true });
      for (const c of containers) {
        ids.add(c.Id);
        ids.add(c.Id.slice(0, 12));
      }
    } catch {
      // Docker unavailable
    }

    this.liveContainerIds = ids;
    this.liveContainersFetchedAt = now;
    return ids;
  }

  /**
   * Generate an AI summary of the security findings
   */
  private async generateAISummary(
    findings: SecurityFinding[],
  ): Promise<string> {
    const model = (this.geminiProvider as any).model;
    if (!model) throw new Error('Gemini not configured');

    const summary = findings
      .map(
        (f) => `[${f.riskLevel.toUpperCase()}] ${f.title}: ${f.description}`,
      )
      .join('\n');

    const prompt = `You are a security advisor providing a brief summary to a developer. Below are the security findings from a container scan. Write a 2-3 sentence human-friendly overview of the most important risks and what to prioritize fixing first. Be encouraging but honest.

Findings:
${summary}

Respond with ONLY the plain text summary, no JSON, no markdown.`;

    const result = await model.generateContent(prompt);
    return result.response.text().trim();
  }

  /**
   * Prevent unbounded memory growth — evict oldest completed jobs.
   */
  private pruneOldJobs(): void {
    if (this.scanJobs.size <= MAX_STORED_JOBS) return;
    const sorted = [...this.scanJobs.entries()].sort(
      (a, b) =>
        new Date(a[1].startedAt).getTime() -
        new Date(b[1].startedAt).getTime(),
    );
    const toRemove = sorted.slice(
      0,
      this.scanJobs.size - MAX_STORED_JOBS,
    );
    for (const [key] of toRemove) {
      this.scanJobs.delete(key);
    }
  }
}
