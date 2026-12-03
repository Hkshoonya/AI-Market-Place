/**
 * Tests for /api/health route
 *
 * Covers:
 *  - Public GET: returns 200 with { status, version, timestamp, release }
 *  - Authenticated GET (Bearer CRON_SECRET): returns full detail with DB, uptime, cron, pipeline, release
 *  - DB unreachable: returns 503 with { status: "unhealthy", version, timestamp, error }
 *  - Wrong token: treated as unauthenticated (public response)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Must mock @sentry/nextjs before importing the route (handleApiError imports it)
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
}));

// Mock @/lib/logging
vi.mock("@/lib/logging", () => ({
  systemLog: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
  createTaggedLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock("@/lib/crawl-health", () => ({
  checkCrawlerSurfaceHealth: vi.fn(async () => ({
    healthy: true,
    criticalFailures: 0,
    warningCount: 0,
    checkedAt: "2026-03-12T00:00:00.000Z",
    routes: [
      {
        path: "/",
        url: "https://aimarketcap.tech",
        status: 200,
        ok: true,
        contentType: "text/html; charset=utf-8",
        error: null,
        warnings: [],
      },
      {
        path: "/robots.txt",
        url: "https://aimarketcap.tech/robots.txt",
        status: 200,
        ok: true,
        contentType: "text/plain; charset=utf-8",
        error: null,
        warnings: [],
      },
      {
        path: "/sitemap.xml",
        url: "https://aimarketcap.tech/sitemap.xml",
        status: 200,
        ok: true,
        contentType: "application/xml",
        error: null,
        warnings: [],
      },
    ],
    warnings: [],
  })),
}));

// ---------------------------------------------------------------------------
// Supabase mock helpers
// ---------------------------------------------------------------------------

type MockRow = Record<string, unknown>;

interface TableMock {
  data: MockRow[] | null;
  error: { message: string } | null;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(),
}));

vi.mock("@/lib/supabase/public-server", () => ({
  createPublicClient: vi.fn(),
}));

import { createAdminClient } from "@/lib/supabase/admin";
import { createPublicClient } from "@/lib/supabase/public-server";
import { checkCrawlerSurfaceHealth } from "@/lib/crawl-health";
import { GET } from "../route";

const mockCreateAdminClient = vi.mocked(createAdminClient);
const mockCreatePublicClient = vi.mocked(createPublicClient);
const mockCheckCrawlerSurfaceHealth = vi.mocked(checkCrawlerSurfaceHealth);

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const ORIGINAL_STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const ORIGINAL_STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
const ORIGINAL_NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY =
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
const ORIGINAL_STRIPE_PAYMENTS_ENABLED =
  process.env.NEXT_PUBLIC_STRIPE_PAYMENTS_ENABLED;

function restoreStripeEnv() {
  if (ORIGINAL_STRIPE_SECRET_KEY === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = ORIGINAL_STRIPE_SECRET_KEY;

  if (ORIGINAL_STRIPE_WEBHOOK_SECRET === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
  else process.env.STRIPE_WEBHOOK_SECRET = ORIGINAL_STRIPE_WEBHOOK_SECRET;

  if (ORIGINAL_NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY === undefined) {
    delete process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  } else {
    process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY =
      ORIGINAL_NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  }

  if (ORIGINAL_STRIPE_PAYMENTS_ENABLED === undefined) {
    delete process.env.NEXT_PUBLIC_STRIPE_PAYMENTS_ENABLED;
  } else {
    process.env.NEXT_PUBLIC_STRIPE_PAYMENTS_ENABLED =
      ORIGINAL_STRIPE_PAYMENTS_ENABLED;
  }
}

function clearStripeEnv() {
  delete process.env.NEXT_PUBLIC_STRIPE_PAYMENTS_ENABLED;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
}

function makeRequest(authHeader?: string): Request {
  const headers = new Headers();
  if (authHeader) headers.set("authorization", authHeader);
  return new Request("http://localhost/api/health", { headers });
}

const NOW = new Date("2026-03-12T00:00:00.000Z").getTime();

function syncedAgo(multiplier: number, intervalHours: number): string {
  return new Date(NOW - multiplier * intervalHours * 60 * 60 * 1000).toISOString();
}

function makeDataSources(sources: Array<{
  slug: string;
  is_enabled?: boolean;
  quarantined_at?: string | null;
  last_success_at?: string | null;
  last_sync_at?: string | null;
  last_sync_records?: number;
  last_error_message?: string | null;
  sync_interval_hours?: number;
}>) {
  return sources.map((s) => ({
    slug: s.slug,
    is_enabled: s.is_enabled ?? true,
    quarantined_at: s.quarantined_at ?? null,
    last_success_at: s.last_success_at ?? null,
    last_sync_at: s.last_sync_at ?? null,
    last_sync_records: s.last_sync_records ?? 0,
    last_error_message: s.last_error_message ?? null,
    sync_interval_hours: s.sync_interval_hours ?? 6,
  }));
}

function makePipelineHealth(rows: Array<{
  source_slug: string;
  consecutive_failures?: number;
  last_success_at?: string | null;
  expected_interval_hours?: number;
}>) {
  return rows.map((r) => ({
    source_slug: r.source_slug,
    consecutive_failures: r.consecutive_failures ?? 0,
    last_success_at: r.last_success_at ?? null,
    expected_interval_hours: r.expected_interval_hours ?? 6,
  }));
}

function mockCatalogRead(result: TableMock = { data: [{ id: "one-model" }], error: null }) {
  const query = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    abortSignal: vi.fn().mockResolvedValue(result),
  };
  const from = vi.fn().mockReturnValue(query);
  mockCreatePublicClient.mockReturnValue({ from } as unknown as ReturnType<typeof createPublicClient>);
  return { from, query };
}

// Mock data_sources and pipeline_health tables and the private cron summary.
function createFullMockSupabase(
  tables: Record<string, TableMock>,
  dbPingResult?: { data: unknown; error: null | { message: string } },
  cronResult?: { data: unknown; error: null | { message: string } }
) {
  const pingResult = dbPingResult ?? { data: [{ "?column?": 1 }], error: null };
  return {
    from: (table: string) => {
      const result = tables[table] ?? { data: [], error: null };
      let currentData = Array.isArray(result.data) ? [...result.data] : result.data;
      const chain = {
        select: () => chain,
        limit: (_value?: number) => chain,
        abortSignal: () => chain,
        order: (_column?: string, _options?: unknown) => chain,
        gte: (column: string, value: unknown) => {
          if (Array.isArray(currentData)) {
            currentData = currentData.filter((row) => {
              const current = row[column];
              return typeof current === "string" && typeof value === "string"
                ? current >= value
                : true;
            });
          }
          return chain;
        },
        eq: (column: string, value: unknown) => {
          if (Array.isArray(currentData)) {
            currentData = currentData.filter((row) => row[column] === value);
          }
          return chain;
        },
        is: (column: string, value: unknown) => {
          if (Array.isArray(currentData)) {
            currentData = currentData.filter((row) => row[column] === value);
          }
          return chain;
        },
        then: (resolve: (v: unknown) => void) => resolve({ data: currentData, error: result.error }),
      };
      return chain;
    },
    rpc: vi.fn((fn: string) => {
      if (fn === "get_cron_health_summary") {
        if (cronResult) return Promise.resolve(cronResult);
        // Compile the existing row fixtures into the RPC response. The SQL
        // integration suite tests the aggregation itself, including row caps.
        const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const rows = (tables.cron_runs?.data ?? [])
          .filter((row) => String(row.created_at) >= cutoff)
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        const latest = new Map<string, unknown>();
        for (const row of rows) {
          const job = String(row.job_name ?? "").trim();
          if (job && !latest.has(job)) latest.set(job, row.status);
        }
        return Promise.resolve({
          data: {
            runCount: rows.length,
            runningJobs: rows.filter((row) => row.status === "running").length,
            recentFailures24h: rows.filter((row) => row.status === "failed" &&
              !String(row.error_message ?? "").startsWith("Marked stale before acquiring cron lock for")).length,
            latestFailedJobs24h: [...latest.values()].filter((status) => status === "failed").length,
            lastRunAt: rows[0]?.started_at ?? rows[0]?.created_at ?? null,
          },
          error: tables.cron_runs?.error ?? null,
        });
      }
      const chain = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === "then") {
              return (resolve: (v: unknown) => void) => resolve(pingResult);
            }
            return (..._args: unknown[]) => chain;
          },
        }
      );
      return chain;
    }),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("GET /api/health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCatalogRead();
    vi.setSystemTime(NOW);
    clearStripeEnv();
    mockCheckCrawlerSurfaceHealth.mockResolvedValue({
      healthy: true,
      criticalFailures: 0,
      warningCount: 0,
      checkedAt: "2026-03-12T00:00:00.000Z",
      routes: [
        {
          path: "/",
          url: "https://aimarketcap.tech",
          status: 200,
          ok: true,
          contentType: "text/html; charset=utf-8",
          error: null,
          warnings: [],
        },
        {
          path: "/robots.txt",
          url: "https://aimarketcap.tech/robots.txt",
          status: 200,
          ok: true,
          contentType: "text/plain; charset=utf-8",
          error: null,
          warnings: [],
        },
        {
          path: "/sitemap.xml",
          url: "https://aimarketcap.tech/sitemap.xml",
          status: 200,
          ok: true,
          contentType: "application/xml",
          error: null,
          warnings: [],
        },
      ],
      warnings: [],
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    restoreStripeEnv();
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // 1. Public response (no auth)
  // -------------------------------------------------------------------------
  describe("public response (no Authorization header)", () => {
    it("returns 200 with status, version, timestamp", async () => {
      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1", last_sync_at: syncedAgo(0.5, 6) }]), error: null },
          pipeline_health: { data: makePipelineHealth([{ source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6), expected_interval_hours: 6 }]), error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toHaveProperty("status");
      expect(body).toHaveProperty("version");
      expect(body).toHaveProperty("timestamp");
      expect(body).toHaveProperty("release");
    });

    it("does NOT include database, uptime, cron, or pipeline fields in public response", async () => {
      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1" }]), error: null },
          pipeline_health: { data: makePipelineHealth([{ source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6) }]), error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      expect(body).not.toHaveProperty("database");
      expect(body).not.toHaveProperty("uptime");
      expect(body).not.toHaveProperty("cron");
      expect(body).not.toHaveProperty("pipeline");
      expect(body.release).toEqual({
        provider: "unknown",
        commitSha: null,
        branch: null,
        environment: null,
      });
    });

    it("surfaces Railway deployment metadata when present", async () => {
      const originalSha = process.env.RAILWAY_GIT_COMMIT_SHA;
      const originalBranch = process.env.RAILWAY_GIT_BRANCH;
      const originalEnvironment = process.env.RAILWAY_ENVIRONMENT_NAME;
      process.env.RAILWAY_GIT_COMMIT_SHA = "8df051a5ab7c9718f9c2a8bd92972b19b678e861";
      process.env.RAILWAY_GIT_BRANCH = "main";
      process.env.RAILWAY_ENVIRONMENT_NAME = "production";

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1", last_sync_at: syncedAgo(0.5, 6) }]), error: null },
          pipeline_health: { data: makePipelineHealth([{ source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6), expected_interval_hours: 6 }]), error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      expect(body.release).toEqual({
        provider: "railway",
        commitSha: "8df051a5ab7c9718f9c2a8bd92972b19b678e861",
        branch: "main",
        environment: "production",
      });

      process.env.RAILWAY_GIT_COMMIT_SHA = originalSha;
      process.env.RAILWAY_GIT_BRANCH = originalBranch;
      process.env.RAILWAY_ENVIRONMENT_NAME = originalEnvironment;
    });

    it("status is 'healthy' when all adapters healthy", async () => {
      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1", last_sync_at: syncedAgo(0.5, 6) }]), error: null },
          pipeline_health: { data: makePipelineHealth([{ source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6), expected_interval_hours: 6 }]), error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      expect(body.status).toBe("healthy");
    });

    it("status is 'degraded' when adapter data is stale beyond the healthy window", async () => {
      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1" }]), error: null },
          pipeline_health: { data: makePipelineHealth([{ source_slug: "a1", consecutive_failures: 1, last_success_at: syncedAgo(3, 6), expected_interval_hours: 6 }]), error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      // Degraded pipeline -> "degraded" overall, still 200
      expect(response.status).toBe(200);
      expect(body.status).toBe("degraded");
    });

    it("ignores disabled data sources in health aggregation", async () => {
      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: {
            data: makeDataSources([
              {
                slug: "healthy-source",
                is_enabled: true,
                last_success_at: syncedAgo(0.5, 6),
                last_sync_at: syncedAgo(0.5, 6),
              },
            ]),
            error: null,
          },
          pipeline_health: {
            data: makePipelineHealth([
              { source_slug: "healthy-source", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6), expected_interval_hours: 6 },
              { source_slug: "disabled-source", consecutive_failures: 5, last_success_at: null, expected_interval_hours: 6 },
            ]),
            error: null,
          },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe("healthy");
    });

    it("uses data_sources fallback timestamps when pipeline_health row is missing", async () => {
      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: {
            data: makeDataSources([
              {
                slug: "recent-source",
                last_success_at: syncedAgo(0.5, 6),
                last_sync_at: syncedAgo(0.5, 6),
              },
            ]),
            error: null,
          },
          pipeline_health: { data: [], error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe("healthy");
    });
  });

  // -------------------------------------------------------------------------
  // 2. Authenticated response (Bearer CRON_SECRET)
  // -------------------------------------------------------------------------
  describe("authenticated response (Bearer CRON_SECRET)", () => {
    it("returns 200 with full detail including database, uptime, cron, pipeline", async () => {
      const originalSecret = process.env.CRON_SECRET;
      const originalRailwayEnv = process.env.RAILWAY_ENVIRONMENT;
      process.env.CRON_SECRET = "test-secret";
      delete process.env.CRON_RUNNER_MODE;
      delete process.env.RAILWAY_ENVIRONMENT;

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1", last_sync_at: syncedAgo(0.5, 6), last_sync_records: 100 }]), error: null },
          pipeline_health: { data: makePipelineHealth([{ source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6), expected_interval_hours: 6 }]), error: null },
          cron_runs: {
            data: [
              {
                job_name: "sync-tier-1",
                status: "completed",
                started_at: "2026-03-11T23:45:00.000Z",
                created_at: "2026-03-11T23:45:00.000Z",
              },
            ],
            error: null,
          },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toHaveProperty("status");
      expect(body).toHaveProperty("version");
      expect(body).toHaveProperty("timestamp");
      expect(body).toHaveProperty("uptime");
      expect(body).toHaveProperty("database");
      expect(body).toHaveProperty("release");
      expect(body).toHaveProperty("cron");
      expect(body).toHaveProperty("pipeline");
      expect(body).toHaveProperty("payments");
      expect(body).toHaveProperty("crawl");

      expect(typeof body.uptime).toBe("number");
      expect(body.database).toHaveProperty("connected");
      expect(body.database).toHaveProperty("latencyMs");
      expect(body.release).toEqual({
        provider: "unknown",
        commitSha: null,
        branch: null,
        environment: null,
      });
      expect(body.cron).toHaveProperty("mode", "external");
      expect(body.cron).toHaveProperty("schedulerConfigured", true);
      expect(body.cron).toHaveProperty("stale", false);
      expect(body.cron).toHaveProperty("runningJobs", 0);
      expect(body.cron).toHaveProperty("recentFailures24h", 0);
      expect(body.cron).toHaveProperty("lastRunAt", "2026-03-11T23:45:00.000Z");
      expect(body.pipeline).toHaveProperty("healthy");
      expect(body.pipeline).toHaveProperty("degraded");
      expect(body.pipeline).toHaveProperty("down");
      expect(body.payments.stripe).toEqual({
        status: "disabled",
        checkoutConfigured: false,
        webhookConfigured: false,
        publishableKeyConfigured: false,
        blockingIssues: [],
        webhookDelivery: {
          status: "unknown",
          tableAvailable: null,
          recentFailures24h: 0,
          recentSuccesses24h: 0,
          consecutiveFailures: 0,
          latestEventAt: null,
          latestProcessedAt: null,
          latestFailedAt: null,
          warning: null,
        },
      });
      expect(body.crawl).toEqual({
        healthy: true,
        criticalFailures: 0,
        warningCount: 0,
        checkedAt: "2026-03-12T00:00:00.000Z",
        routes: [
          {
            path: "/",
            url: "https://aimarketcap.tech",
            status: 200,
            ok: true,
            contentType: "text/html; charset=utf-8",
            error: null,
            warnings: [],
          },
          {
            path: "/robots.txt",
            url: "https://aimarketcap.tech/robots.txt",
            status: 200,
            ok: true,
            contentType: "text/plain; charset=utf-8",
            error: null,
            warnings: [],
          },
          {
            path: "/sitemap.xml",
            url: "https://aimarketcap.tech/sitemap.xml",
            status: 200,
            ok: true,
            contentType: "application/xml",
            error: null,
            warnings: [],
          },
        ],
        warnings: [],
      });

      process.env.CRON_SECRET = originalSecret;
      process.env.RAILWAY_ENVIRONMENT = originalRailwayEnv;
    });

    it("marks authenticated health degraded when Stripe checkout is configured without the webhook secret", async () => {
      const originalSecret = process.env.CRON_SECRET;
      process.env.CRON_SECRET = "test-secret";
      process.env.NEXT_PUBLIC_STRIPE_PAYMENTS_ENABLED = "true";
      process.env.STRIPE_SECRET_KEY = "sk_test_configured";
      delete process.env.STRIPE_WEBHOOK_SECRET;
      process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = "pk_test_configured";

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: {
            data: makeDataSources([
              { slug: "a1", last_sync_at: syncedAgo(0.5, 6), last_sync_records: 100 },
            ]),
            error: null,
          },
          pipeline_health: {
            data: makePipelineHealth([
              {
                source_slug: "a1",
                consecutive_failures: 0,
                last_success_at: syncedAgo(0.5, 6),
                expected_interval_hours: 6,
              },
            ]),
            error: null,
          },
          cron_runs: {
            data: [
              {
                job_name: "sync-tier-1",
                status: "completed",
                started_at: "2026-03-11T23:45:00.000Z",
                created_at: "2026-03-11T23:45:00.000Z",
              },
            ],
            error: null,
          },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe("degraded");
      expect(body.payments.stripe.status).toBe("partial");
      expect(body.payments.stripe.webhookConfigured).toBe(false);
      expect(body.payments.stripe.blockingIssues).toContain(
        "STRIPE_WEBHOOK_SECRET is missing, so completed payments will not credit wallets."
      );
      expect(body.payments.stripe.webhookDelivery.status).toBe("unknown");

      process.env.CRON_SECRET = originalSecret;
    });

    it("marks authenticated health degraded when recent Stripe webhook deliveries are failing", async () => {
      const originalSecret = process.env.CRON_SECRET;
      process.env.CRON_SECRET = "test-secret";
      process.env.NEXT_PUBLIC_STRIPE_PAYMENTS_ENABLED = "true";
      process.env.STRIPE_SECRET_KEY = "sk_live_configured";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_configured";
      process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = "pk_live_configured";
      vi.stubEnv("STRIPE_EXPECTED_ACCOUNT_ID", "acct_configured");

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: {
            data: makeDataSources([
              { slug: "a1", last_sync_at: syncedAgo(0.5, 6), last_sync_records: 100 },
            ]),
            error: null,
          },
          pipeline_health: {
            data: makePipelineHealth([
              {
                source_slug: "a1",
                consecutive_failures: 0,
                last_success_at: syncedAgo(0.5, 6),
                expected_interval_hours: 6,
              },
            ]),
            error: null,
          },
          cron_runs: {
            data: [
              {
                job_name: "sync-tier-1",
                status: "completed",
                started_at: "2026-03-11T23:45:00.000Z",
                created_at: "2026-03-11T23:45:00.000Z",
              },
            ],
            error: null,
          },
          payment_webhook_events: {
            data: [
              {
                provider: "stripe",
                delivery_status: "failed",
                created_at: "2026-03-12T00:00:00.000Z",
              },
              {
                provider: "stripe",
                delivery_status: "failed",
                created_at: "2026-03-11T23:50:00.000Z",
              },
            ],
            error: null,
          },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe("degraded");
      expect(body.payments.stripe.status).toBe("ready");
      expect(body.payments.stripe.webhookDelivery.status).toBe("degraded");
      expect(body.payments.stripe.webhookDelivery.recentFailures24h).toBe(2);

      process.env.CRON_SECRET = originalSecret;
    });

    it("marks authenticated health degraded when crawler-critical routes are failing", async () => {
      const originalSecret = process.env.CRON_SECRET;
      process.env.CRON_SECRET = "test-secret";
      mockCheckCrawlerSurfaceHealth.mockResolvedValue({
        healthy: false,
        criticalFailures: 1,
        warningCount: 2,
        checkedAt: "2026-03-12T00:00:00.000Z",
        routes: [
          {
            path: "/",
            url: "https://aimarketcap.tech",
            status: 200,
            ok: true,
            contentType: "text/html; charset=utf-8",
            error: null,
            warnings: ["challenge markers present in public HTML"],
          },
          {
            path: "/robots.txt",
            url: "https://aimarketcap.tech/robots.txt",
            status: 200,
            ok: true,
            contentType: "text/plain; charset=utf-8",
            error: null,
            warnings: ["cloudflare managed robots content detected"],
          },
          {
            path: "/sitemap.xml",
            url: "https://aimarketcap.tech/sitemap.xml",
            status: 503,
            ok: false,
            contentType: "text/plain; charset=utf-8",
            error: null,
            warnings: ["unexpected content type: text/plain; charset=utf-8"],
          },
        ],
        warnings: [
          "/: challenge markers present in public HTML",
          "/robots.txt: cloudflare managed robots content detected",
        ],
      });

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: {
            data: makeDataSources([{ slug: "a1", last_sync_at: syncedAgo(0.5, 6) }]),
            error: null,
          },
          pipeline_health: {
            data: makePipelineHealth([
              { source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6) },
            ]),
            error: null,
          },
          cron_runs: {
            data: [
              {
                job_name: "sync-tier-1",
                status: "completed",
                started_at: "2026-03-11T23:45:00.000Z",
                created_at: "2026-03-11T23:45:00.000Z",
              },
            ],
            error: null,
          },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe("degraded");
      expect(body.crawl.healthy).toBe(false);
      expect(body.crawl.criticalFailures).toBe(1);

      process.env.CRON_SECRET = originalSecret;
    });

    it("pipeline counts correct: 1 healthy, 1 degraded adapter", async () => {
      const originalSecret = process.env.CRON_SECRET;
      process.env.CRON_SECRET = "test-secret";

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([
            { slug: "a1" },
            { slug: "a2" },
          ]), error: null },
          pipeline_health: { data: makePipelineHealth([
            { source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6), expected_interval_hours: 6 },
            { source_slug: "a2", consecutive_failures: 1, last_success_at: syncedAgo(3, 6), expected_interval_hours: 6 },
          ]), error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(body.pipeline.healthy).toBe(1);
      expect(body.pipeline.degraded).toBe(1);
      expect(body.pipeline.down).toBe(0);

      process.env.CRON_SECRET = originalSecret;
    });

    it("wrong Bearer token returns public response (no detail fields)", async () => {
      const originalSecret = process.env.CRON_SECRET;
      process.env.CRON_SECRET = "real-secret";

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1" }]), error: null },
          pipeline_health: { data: makePipelineHealth([{ source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6) }]), error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer wrong-token") as never);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).not.toHaveProperty("database");
      expect(body).not.toHaveProperty("uptime");

      process.env.CRON_SECRET = originalSecret;
    });
  });

  // -------------------------------------------------------------------------
  // 3. DB failure -> 503 with unhealthy status
  // -------------------------------------------------------------------------
  describe("database failure handling", () => {
    it("requires the scheduler secret for the lightweight dispatch preflight", async () => {
      vi.stubEnv("CRON_SECRET", "test-secret");
      const response = await GET(new Request("http://localhost/api/health?scope=dispatch") as never);
      expect(response.status).toBe(401);
      expect(mockCreatePublicClient).not.toHaveBeenCalled();
      expect(mockCreateAdminClient).not.toHaveBeenCalled();
    });

    it("checks catalog readiness for dispatch without running diagnostic queries", async () => {
      vi.stubEnv("CRON_SECRET", "test-secret");
      vi.stubEnv("CRON_RUNNER_MODE", "external");
      const request = new Request("http://localhost/api/health?scope=dispatch", {
        headers: { authorization: "Bearer test-secret" },
      });
      const response = await GET(request as never);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "healthy", cron: { mode: "external" } });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(mockCreatePublicClient).toHaveBeenCalledOnce();
      expect(mockCreateAdminClient).not.toHaveBeenCalled();
      expect(mockCheckCrawlerSurfaceHealth).not.toHaveBeenCalled();
    });

    it("refuses dispatch readiness when the catalog read fails", async () => {
      vi.stubEnv("CRON_SECRET", "test-secret");
      vi.stubEnv("CRON_RUNNER_MODE", "external");
      mockCatalogRead({ data: null, error: { message: "private diagnostic" } });
      const response = await GET(new Request("http://localhost/api/health?scope=dispatch", {
        headers: { authorization: "Bearer test-secret" },
      }) as never);
      expect(response.status).toBe(503);
      expect(mockCreateAdminClient).not.toHaveBeenCalled();
    });

    it("checks one active public model and suppresses upstream errors in the 503 response", async () => {
      const { from, query } = mockCatalogRead({ data: null, error: { message: "private diagnostic" } });

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body).toHaveProperty("status", "unhealthy");
      expect(body).toHaveProperty("version");
      expect(body).toHaveProperty("timestamp");
      expect(body.error).toBe("Model catalog is temporarily unavailable");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(from).toHaveBeenCalledExactlyOnceWith("models");
      expect(query.select).toHaveBeenCalledExactlyOnceWith("id");
      expect(query.eq).toHaveBeenCalledExactlyOnceWith("status", "active");
      expect(query.limit).toHaveBeenCalledExactlyOnceWith(1);
      expect(query.abortSignal).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
      expect(mockCreateAdminClient).not.toHaveBeenCalled();
    });

    it("does not report readiness for an empty catalog despite a successful connection", async () => {
      mockCatalogRead({ data: [], error: null });
      expect((await GET(makeRequest() as never)).status).toBe(503);
    });

    it("reports noncritical pipeline failures as degraded rather than healthy", async () => {
      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: [], error: null },
          pipeline_health: { data: null, error: { message: "private diagnostic" } },
        }) as unknown as ReturnType<typeof createAdminClient>
      );
      const response = await GET(makeRequest() as never);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "degraded" });
    });

    it("reports internal cron mode and recent failures from cron_runs", async () => {
      const originalSecret = process.env.CRON_SECRET;
      const originalMode = process.env.CRON_RUNNER_MODE;
      const originalRailwayEnv = process.env.RAILWAY_ENVIRONMENT;
      process.env.CRON_SECRET = "test-secret";
      process.env.CRON_RUNNER_MODE = "internal";
      delete process.env.RAILWAY_ENVIRONMENT;

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1" }]), error: null },
          pipeline_health: { data: makePipelineHealth([{ source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6) }]), error: null },
          cron_runs: {
            data: [
              {
                job_name: "sync-tier-1",
                status: "running",
                started_at: "2026-03-12T00:30:00.000Z",
                created_at: "2026-03-12T00:30:00.000Z",
              },
              {
                job_name: "compute-scores",
                status: "failed",
                started_at: "2026-03-11T10:00:00.000Z",
                created_at: "2026-03-11T10:00:00.000Z",
              },
            ],
            error: null,
          },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(body.cron.mode).toBe("internal");
      expect(body.cron.schedulerConfigured).toBe(true);
      expect(body.cron.stale).toBe(false);
      expect(body.cron.runningJobs).toBe(1);
      expect(body.cron.recentFailures24h).toBe(1);
      expect(body.cron.lastRunAt).toBe("2026-03-12T00:30:00.000Z");
      expect(body.status).toBe("degraded");

      process.env.CRON_SECRET = originalSecret;
      process.env.CRON_RUNNER_MODE = originalMode;
      process.env.RAILWAY_ENVIRONMENT = originalRailwayEnv;
    });

    it("honors explicit external cron mode on Railway", async () => {
      const originalSecret = process.env.CRON_SECRET;
      const originalMode = process.env.CRON_RUNNER_MODE;
      const originalRailwayEnv = process.env.RAILWAY_ENVIRONMENT;
      process.env.CRON_SECRET = "test-secret";
      process.env.CRON_RUNNER_MODE = "external";
      process.env.RAILWAY_ENVIRONMENT = "production";

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1" }]), error: null },
          pipeline_health: {
            data: makePipelineHealth([
              { source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6) },
            ]),
            error: null,
          },
          cron_runs: { data: [], error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(body.cron.mode).toBe("external");
      expect(body.cron.schedulerConfigured).toBe(true);
      expect(body.cron.stale).toBe(true);
      expect(body.status).toBe("degraded");

      process.env.CRON_SECRET = originalSecret;
      process.env.CRON_RUNNER_MODE = originalMode;
      process.env.RAILWAY_ENVIRONMENT = originalRailwayEnv;
    });

    it("does not stay degraded when a job has a newer successful rerun", async () => {
      const originalSecret = process.env.CRON_SECRET;
      const originalMode = process.env.CRON_RUNNER_MODE;
      process.env.CRON_SECRET = "test-secret";
      process.env.CRON_RUNNER_MODE = "external";

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1" }]), error: null },
          pipeline_health: {
            data: makePipelineHealth([
              { source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6) },
            ]),
            error: null,
          },
          cron_runs: {
            data: [
              {
                job_name: "sync-tier-1",
                status: "completed",
                started_at: "2026-03-12T00:30:00.000Z",
                created_at: "2026-03-12T00:30:00.000Z",
              },
              {
                job_name: "sync-tier-1",
                status: "failed",
                started_at: "2026-03-11T10:00:00.000Z",
                created_at: "2026-03-11T10:00:00.000Z",
              },
            ],
            error: null,
          },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(body.cron.recentFailures24h).toBe(1);
      expect(body.status).toBe("healthy");

      process.env.CRON_SECRET = originalSecret;
      process.env.CRON_RUNNER_MODE = originalMode;
    });

    it("ignores auto-staled cron lock cleanup rows in recent failure counts", async () => {
      const originalSecret = process.env.CRON_SECRET;
      const originalMode = process.env.CRON_RUNNER_MODE;
      process.env.CRON_SECRET = "test-secret";
      process.env.CRON_RUNNER_MODE = "external";

      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: makeDataSources([{ slug: "a1" }]), error: null },
          pipeline_health: {
            data: makePipelineHealth([
              { source_slug: "a1", consecutive_failures: 0, last_success_at: syncedAgo(0.5, 6) },
            ]),
            error: null,
          },
          cron_runs: {
            data: [
              {
                job_name: "compute-scores",
                status: "completed",
                started_at: "2026-03-12T00:30:00.000Z",
                created_at: "2026-03-12T00:30:00.000Z",
              },
              {
                job_name: "compute-scores",
                status: "failed",
                started_at: "2026-03-11T10:00:00.000Z",
                created_at: "2026-03-11T10:00:00.000Z",
                error_message: "Marked stale before acquiring cron lock for compute-scores",
              },
            ],
            error: null,
          },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(body.cron.recentFailures24h).toBe(0);
      expect(body.status).toBe("healthy");

      process.env.CRON_SECRET = originalSecret;
      process.env.CRON_RUNNER_MODE = originalMode;
    });

    it("uses a complete summary even when a failure is older than the newest 1,000 runs", async () => {
      vi.stubEnv("CRON_SECRET", "test-secret");
      vi.stubEnv("CRON_RUNNER_MODE", "external");
      try {
        const supabase = createFullMockSupabase({}, undefined, {
          data: {
            runCount: 1401,
            runningJobs: 0,
            recentFailures24h: 1,
            latestFailedJobs24h: 1,
            lastRunAt: "2026-03-11T23:59:00.000Z",
          },
          error: null,
        });
        mockCreateAdminClient.mockReturnValue(supabase as unknown as ReturnType<typeof createAdminClient>);
        const response = await GET(makeRequest("Bearer test-secret") as never);
        const body = await response.json();
        expect(response.status).toBe(200);
        expect(body.status).toBe("degraded");
        expect(body.cron.recentFailures24h).toBe(1);
        expect(supabase.rpc).toHaveBeenCalledExactlyOnceWith("get_cron_health_summary");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      { data: null, error: { message: "sensitive upstream detail" } },
      { data: [], error: null },
      { data: { runCount: 0 }, error: null },
    ])("never reports healthy when the cron summary is unavailable: %j", async (result) => {
      vi.stubEnv("CRON_SECRET", "test-secret");
      try {
        mockCreateAdminClient.mockReturnValue(
          createFullMockSupabase({}, undefined, result) as unknown as ReturnType<typeof createAdminClient>
        );
        const response = await GET(makeRequest("Bearer test-secret") as never);
        expect(response.status).toBe(500);
        const body = await response.text();
        expect(body).not.toContain('"healthy"');
        expect(body).not.toContain("sensitive upstream detail");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("does not call the private cron summary for public health requests", async () => {
      const supabase = createFullMockSupabase({});
      mockCreateAdminClient.mockReturnValue(supabase as unknown as ReturnType<typeof createAdminClient>);
      await GET(makeRequest() as never);
      expect(supabase.rpc).not.toHaveBeenCalled();
    });

    it("returns 503 with status 'unhealthy' when authenticated but DB fails", async () => {
      const originalSecret = process.env.CRON_SECRET;
      process.env.CRON_SECRET = "test-secret";

      mockCatalogRead({ data: null, error: { message: "DB connection refused" } });

      const response = await GET(makeRequest("Bearer test-secret") as never);
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.status).toBe("unhealthy");

      process.env.CRON_SECRET = originalSecret;
    });
  });

  // -------------------------------------------------------------------------
  // 4. Version field
  // -------------------------------------------------------------------------
  describe("version field", () => {
    it("version is a non-empty string", async () => {
      mockCreateAdminClient.mockReturnValue(
        createFullMockSupabase({
          data_sources: { data: [], error: null },
          pipeline_health: { data: [], error: null },
        }) as unknown as ReturnType<typeof createAdminClient>
      );

      const response = await GET(makeRequest() as never);
      const body = await response.json();

      expect(typeof body.version).toBe("string");
      expect(body.version.length).toBeGreaterThan(0);
    });
  });
});
