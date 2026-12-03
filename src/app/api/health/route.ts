/**
 * System Health Endpoint
 *
 * GET /api/health
 *
 * Public (no auth): returns { status: "healthy"|"degraded", version, timestamp }
 * Authed (Bearer CRON_SECRET): returns full detail including database, cron, uptime, pipeline summary
 * Authed ?scope=dispatch: readiness and scheduler mode without diagnostic fan-out.
 *
 * Returns 503 when the public catalog cannot be read.
 * Degraded pipeline or cron returns 200 with status: "degraded".
 */

import { readFileSync } from "fs";
import { join } from "path";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/api-error";
import {
  computeStatus,
  resolveEffectiveHealthRow,
} from "@/lib/pipeline-health-compute";
import { createAdminClient } from "@/lib/supabase/admin";
import { createPublicClient } from "@/lib/supabase/public-server";
import {
  isCronSchedulerConfigured,
  resolveCronRunnerMode,
} from "@/lib/cron-runtime";
import { checkCrawlerSurfaceHealth } from "@/lib/crawl-health";
import { getStripePaymentsHealth } from "@/lib/payments/stripe-health";

export const dynamic = "force-dynamic";
const READINESS_TIMEOUT_MS = 5_000;

const CronHealthSummarySchema = z.object({
  runCount: z.number().int().nonnegative(),
  runningJobs: z.number().int().nonnegative(),
  recentFailures24h: z.number().int().nonnegative(),
  latestFailedJobs24h: z.number().int().nonnegative(),
  lastRunAt: z.string().nullable(),
});

const pkgPath = join(process.cwd(), "package.json");
const APP_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const HealthPublicSchema = z.object({
  status: z.enum(["healthy", "degraded"]),
  version: z.string(),
  timestamp: z.string(),
  release: z.object({
    provider: z.enum(["railway", "unknown"]),
    commitSha: z.string().nullable(),
    branch: z.string().nullable(),
    environment: z.string().nullable(),
  }),
});

const HealthDetailSchema = HealthPublicSchema.extend({
  uptime: z.number(),
  database: z.object({
    connected: z.boolean(),
    latencyMs: z.number(),
  }),
  cron: z.object({
    mode: z.enum(["disabled", "internal", "external"]),
    schedulerConfigured: z.boolean(),
    stale: z.boolean(),
    runningJobs: z.number(),
    recentFailures24h: z.number(),
    lastRunAt: z.string().nullable(),
  }),
  pipeline: z.object({
    healthy: z.number(),
    degraded: z.number(),
    down: z.number(),
  }),
  payments: z.object({
    stripe: z.object({
      status: z.enum(["ready", "partial", "disabled"]),
      checkoutConfigured: z.boolean(),
      webhookConfigured: z.boolean(),
      publishableKeyConfigured: z.boolean(),
      blockingIssues: z.array(z.string()),
      webhookDelivery: z.object({
        status: z.enum(["healthy", "degraded", "unknown"]),
        tableAvailable: z.boolean().nullable(),
        recentFailures24h: z.number(),
        recentSuccesses24h: z.number(),
        consecutiveFailures: z.number(),
        latestEventAt: z.string().nullable(),
        latestProcessedAt: z.string().nullable(),
        latestFailedAt: z.string().nullable(),
        warning: z.string().nullable(),
      }),
    }),
  }),
  crawl: z.object({
    healthy: z.boolean(),
    criticalFailures: z.number(),
    warningCount: z.number(),
    checkedAt: z.string(),
    routes: z.array(
      z.object({
        path: z.string(),
        url: z.string(),
        status: z.number().nullable(),
        ok: z.boolean(),
        contentType: z.string().nullable(),
        error: z.string().nullable(),
        warnings: z.array(z.string()),
      })
    ),
    warnings: z.array(z.string()),
  }),
});

const HealthUnhealthySchema = z.object({
  status: z.literal("unhealthy"),
  version: z.string(),
  timestamp: z.string(),
  error: z.string(),
});

function resolveReleaseMetadata() {
  const normalizeEnvValue = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || trimmed === "undefined" || trimmed === "null") {
      return null;
    }
    return trimmed;
  };

  const railwayCommitSha = normalizeEnvValue(process.env.RAILWAY_GIT_COMMIT_SHA);
  const railwayBranch = normalizeEnvValue(process.env.RAILWAY_GIT_BRANCH);
  const railwayEnvironment = normalizeEnvValue(process.env.RAILWAY_ENVIRONMENT_NAME);

  if (railwayCommitSha || railwayBranch || railwayEnvironment) {
    return {
      provider: "railway" as const,
      commitSha: railwayCommitSha,
      branch: railwayBranch,
      environment: railwayEnvironment,
    };
  }

  return {
    provider: "unknown" as const,
    commitSha: null,
    branch: null,
    environment: null,
  };
}

async function pingCatalog(signal: AbortSignal): Promise<number> {
  const dbStart = performance.now();
  // Probe the same anonymous database path visitors rely on, without sorting or counting.
  const { data, error } = await createPublicClient()
    .from("models")
    .select("id")
    .eq("status", "active")
    .limit(1)
    .abortSignal(signal);
  if (error || data?.length !== 1) {
    throw new Error("Public catalog not ready");
  }
  return Math.round(performance.now() - dbStart);
}

export async function GET(request: NextRequest) {
  const timestamp = new Date().toISOString();
  const version = APP_VERSION;
  const release = resolveReleaseMetadata();

  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;
  const isAuthenticated = Boolean(
    cronSecret && authHeader === `Bearer ${cronSecret}`
  );
  const dispatchProbe = new URL(request.url).searchParams.get("scope") === "dispatch";
  if (dispatchProbe && !isAuthenticated) {
    return NextResponse.json({ error: "Unauthorized" }, {
      status: 401, headers: { "Cache-Control": "no-store" },
    });
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(READINESS_TIMEOUT_MS)]);
  let dbLatencyMs: number;
  try {
    dbLatencyMs = await pingCatalog(signal);
  } catch {
    return NextResponse.json(HealthUnhealthySchema.parse({
      status: "unhealthy", version, timestamp, error: "Model catalog is temporarily unavailable",
    }), { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "30" } });
  }

  if (dispatchProbe) {
    return NextResponse.json({
      status: "healthy",
      release,
      cron: { mode: resolveCronRunnerMode() },
    }, { headers: { "Cache-Control": "no-store" } });
  }

  try {
    const supabase = createAdminClient();
    const [dataSourcesResult, pipelineHealthResult] = await Promise.all([
      supabase
        .from("data_sources")
        .select(
          "slug, last_success_at, last_sync_at, sync_interval_hours"
        )
        .eq("is_enabled", true)
        .is("quarantined_at", null)
        .abortSignal(signal),
      supabase
        .from("pipeline_health")
        .select(
          "source_slug, consecutive_failures, last_success_at, expected_interval_hours"
        )
        .abortSignal(signal),
    ]);

    if (dataSourcesResult.error || pipelineHealthResult.error) {
      if (isAuthenticated) throw new Error("Unable to read pipeline health");
      return NextResponse.json(HealthPublicSchema.parse({
        status: "degraded", version, timestamp, release,
      }));
    }

    const dataSources = dataSourcesResult.data ?? [];
    const healthRows = pipelineHealthResult.data ?? [];
    const healthBySlug = new Map(healthRows.map((row) => [row.source_slug, row]));

    let pipelineHealthy = 0;
    let pipelineDegraded = 0;
    let pipelineDown = 0;

    for (const source of dataSources) {
      const effectiveRow = resolveEffectiveHealthRow(
        source,
        healthBySlug.get(source.slug)
      );
      const status = computeStatus(effectiveRow);
      if (status === "healthy") pipelineHealthy++;
      else if (status === "degraded") pipelineDegraded++;
      else pipelineDown++;
    }

    let overallStatus: "healthy" | "degraded" =
      pipelineDown > 0 || pipelineDegraded > 0 ? "degraded" : "healthy";

    if (isAuthenticated) {
      // Aggregate the complete window in the database, not the newest 100 runs
      // or an API row-capped export that can hide a failed low-frequency job.
      const cronResponse = await supabase.rpc("get_cron_health_summary");
      const cronSummary = CronHealthSummarySchema.safeParse(cronResponse.data);
      if (cronResponse.error || !cronSummary.success) {
        throw new Error("Unable to read complete cron health");
      }
      const { runCount, runningJobs, recentFailures24h, latestFailedJobs24h, lastRunAt } = cronSummary.data;

      const cronMode = resolveCronRunnerMode();
      const schedulerConfigured = isCronSchedulerConfigured(cronMode);
      const cronStale = schedulerConfigured && runCount === 0;
      const cronDegraded = cronStale || latestFailedJobs24h > 0;
      const [stripePaymentsHealth, crawlSurface] = await Promise.all([
        getStripePaymentsHealth(supabase),
        checkCrawlerSurfaceHealth(),
      ]);
      const paymentsDegraded =
        stripePaymentsHealth.status === "partial" ||
        stripePaymentsHealth.webhookDelivery.status === "degraded";
      const crawlDegraded = !crawlSurface.healthy;
      overallStatus =
        overallStatus === "degraded" || cronDegraded || paymentsDegraded || crawlDegraded
          ? "degraded"
          : "healthy";
      const body = HealthDetailSchema.parse({
        status: overallStatus,
        version,
        timestamp,
        uptime: process.uptime(),
        database: {
          connected: true,
          latencyMs: dbLatencyMs,
        },
        release,
        cron: {
          mode: cronMode,
          schedulerConfigured,
          stale: cronStale,
          runningJobs,
          recentFailures24h,
          lastRunAt,
        },
        pipeline: {
          healthy: pipelineHealthy,
          degraded: pipelineDegraded,
          down: pipelineDown,
        },
        payments: {
          stripe: stripePaymentsHealth,
        },
        crawl: crawlSurface,
      });

      return NextResponse.json(body);
    }

    const body = HealthPublicSchema.parse({
      status: overallStatus,
      version,
      timestamp,
      release,
    });
    return NextResponse.json(body);
  } catch (err) {
    return handleApiError(err, "health");
  }
}
