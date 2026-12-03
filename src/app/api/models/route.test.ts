import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(),
}));

vi.mock("@/lib/rate-limit", () => ({
  RATE_LIMITS: { public: {} },
  getClientIp: vi.fn(() => "127.0.0.1"),
  rateLimit: vi.fn(async () => ({ success: true })),
  rateLimitHeaders: vi.fn(() => ({})),
}));

vi.mock("@/lib/middleware/api-paywall", () => ({
  checkPaywall: vi.fn(async () => ({ allowed: true })),
  paywallErrorResponse: vi.fn(),
}));

vi.mock("@/lib/api-error", () => ({
  handleApiError: vi.fn(() => Response.json({ error: "Internal server error" }, { status: 500 })),
}));

import { createClient } from "@supabase/supabase-js";
import { GET } from "./route";
import { checkPaywall } from "@/lib/middleware/api-paywall";

type MockModel = Record<string, unknown>;

function createQuery(data: MockModel[], error: { message: string; code?: string } | null = null, status = 200) {
  const query = {
    eq: vi.fn().mockReturnThis(),
    textSearch: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    range: vi.fn().mockReturnThis(),
    in: vi.fn(async () => ({ data, error: null })),
    then: (resolve: (value: { data: MockModel[]; error: typeof error; status: number }) => unknown) =>
      Promise.resolve(resolve({ data, error, status })),
  };

  return query;
}

describe("GET /api/models", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkPaywall).mockResolvedValue({ allowed: true, callerType: "public" });
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
  });

  it("requires a validated data key for catalog pagination", async () => {
    expect((await GET(new NextRequest("https://aimarketcap.tech/api/models?view=catalog"))).status).toBe(401);
  });

  it.each([[544, undefined, 503], [400, "57014", 503], [400, "42501", 500]])(
    "maps upstream %s/%s to a sanitized HTTP %s response",
    async (status, code, expected) => {
      const query = createQuery([], { code, message: "private diagnostic" }, status);
      vi.mocked(createClient).mockReturnValue({ from: () => ({ select: () => query }) } as never);
      const response = await GET(new NextRequest("https://aimarketcap.tech/api/models?limit=1"));
      expect(response.status).toBe(expected);
      expect(await response.text()).not.toContain("private diagnostic");
      if (expected === 503) expect(response.headers.get("retry-after")).toBe("30");
    }
  );

  it("cancels ongoing database fetches when the request disconnects", async () => {
    const controller = new AbortController();
    let transportSignal: AbortSignal | null | undefined;
    const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      transportSignal = init?.signal;
      controller.abort();
      transportSignal?.throwIfAborted();
      throw new Error("Expected transport cancellation");
    });
    try {
      vi.mocked(createClient).mockImplementation((url, _key, options) => ({
        from: () => ({ select: () => ({
          ...createQuery([]),
          then: (_resolve: unknown, reject: (error: unknown) => void) =>
            options?.global?.fetch?.(url).catch(reject),
        }) }),
      }) as never);
      const response = await GET(new NextRequest("https://aimarketcap.tech/api/models", {
        signal: controller.signal,
      }));
      expect(transport).toHaveBeenCalledOnce();
      expect(transportSignal?.aborted).toBe(true);
      expect(response.status).toBe(503);
    } finally {
      transport.mockRestore();
    }
  });

  it("serves catalog pages beyond 2,000 records using database pagination and plan limits", async () => {
    vi.mocked(checkPaywall).mockResolvedValue({ allowed: true, callerType: "bot", planSlug: "free", maxPageSize: 100, quotaRemaining: 2499, quotaLimit: 2500 });
    const query = {
      eq: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [{ id: "long-tail", slug: "long-tail-model", fts: "internal tokens", quality_score: null }], count: 11382, error: null }),
    };
    vi.mocked(createClient).mockReturnValue({ from: () => ({ select: () => query }) } as never);
    const response = await GET(new NextRequest("https://aimarketcap.tech/api/models?view=catalog&page=31&limit=500"));
    const body = await response.json();
    expect(query.range).toHaveBeenCalledExactlyOnceWith(3000, 3099);
    expect(query.order).toHaveBeenCalledWith("id", { ascending: true });
    expect(body).toMatchObject({ total: 11382, page: 31, limit: 100, totalPages: 114, access: { plan: "free" } });
    expect(body.data[0]).not.toHaveProperty("fts");
    expect(body.data[0].quality_score).toBeNull();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("keeps weak wrapper rows out of default public model listings when enough ready models exist", async () => {
    vi.mocked(createClient).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === "models") {
          return {
            select: vi.fn(() =>
              createQuery([
                {
                  id: "wrapper",
                  slug: "community-model-latest",
                  name: "Community Model Latest",
                  provider: "Community Hub",
                  category: "llm",
                  release_date: null,
                  is_open_weights: false,
                  license: null,
                  license_name: null,
                  context_window: 32768,
                  balanced_rank: 1,
                  rankings: [],
                  model_pricing: [],
                },
                {
                  id: "openai-gpt-4-1",
                  slug: "openai-gpt-4-1",
                  name: "GPT-4.1",
                  provider: "OpenAI",
                  category: "multimodal",
                  release_date: "2025-04-14",
                  is_open_weights: false,
                  license: null,
                  license_name: null,
                  context_window: 1047576,
                  balanced_rank: 2,
                  quality_score: 85,
                  capability_score: 86,
                  adoption_score: 88,
                  popularity_score: 69,
                  economic_footprint_score: 84,
                  rankings: [],
                  model_pricing: [],
                },
                {
                  id: "anthropic-claude-opus-4-6",
                  slug: "anthropic-claude-opus-4-6",
                  name: "Claude Opus 4.6",
                  provider: "Anthropic",
                  category: "multimodal",
                  release_date: "2026-02-05",
                  is_open_weights: false,
                  license: null,
                  license_name: null,
                  context_window: 200000,
                  balanced_rank: 3,
                  quality_score: 91,
                  capability_score: 92,
                  adoption_score: 90,
                  popularity_score: 74,
                  economic_footprint_score: 88,
                  rankings: [],
                  model_pricing: [],
                },
                {
                  id: "google-gemma-4-31b-it",
                  slug: "google-gemma-4-31b-it",
                  name: "Gemma 4 31B IT",
                  provider: "Google",
                  category: "multimodal",
                  release_date: "2026-04-02",
                  is_open_weights: true,
                  license: "open_source",
                  license_name: "Apache 2.0",
                  context_window: 128000,
                  balanced_rank: 4,
                  quality_score: 79,
                  capability_score: 80,
                  adoption_score: 70,
                  popularity_score: 65,
                  economic_footprint_score: 72,
                  rankings: [],
                  model_pricing: [],
                },
                {
                  id: "z-ai-glm-5",
                  slug: "z-ai-glm-5",
                  name: "GLM-5",
                  provider: "Z.ai",
                  category: "multimodal",
                  release_date: "2026-03-29",
                  is_open_weights: false,
                  license: null,
                  license_name: null,
                  context_window: 202752,
                  balanced_rank: 5,
                  quality_score: 77,
                  capability_score: 78,
                  adoption_score: 68,
                  popularity_score: 61,
                  economic_footprint_score: 70,
                  rankings: [],
                  model_pricing: [],
                },
                {
                  id: "minimax-minimax-m2-7",
                  slug: "minimax-minimax-m2-7",
                  name: "MiniMax M2.7",
                  provider: "MiniMax",
                  category: "llm",
                  release_date: "2026-03-20",
                  is_open_weights: true,
                  license: "open_source",
                  license_name: "Apache 2.0",
                  context_window: 131072,
                  balanced_rank: 6,
                  quality_score: 74,
                  capability_score: 75,
                  adoption_score: 63,
                  popularity_score: 60,
                  economic_footprint_score: 68,
                  rankings: [],
                  model_pricing: [],
                },
              ])
            ),
          };
        }

        if (table === "benchmark_scores" || table === "elo_ratings") {
          return {
            select: vi.fn(() => ({
              in: vi.fn(async () => ({ data: [], error: null })),
            })),
          };
        }

        if (table === "model_news") {
          return {
            select: vi.fn(() => ({
              overlaps: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(async () => ({ data: [], error: null })),
                })),
              })),
            })),
          };
        }

        throw new Error(`Unexpected table ${table}`);
      }),
    } as never);

    const response = await GET(
      new NextRequest("https://aimarketcap.tech/api/models?limit=10")
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.map((model: { slug: string }) => model.slug)).not.toContain(
      "community-model-latest"
    );
    expect(body.data[0]).toHaveProperty("benchmark_tracking");
    expect(body.total).toBe(5);
  });

  it("keeps exact niche search results when there are not enough readiness-qualified matches", async () => {
    const query = createQuery([
      {
        id: "wrapper",
        slug: "community-model-latest",
        name: "Community Model Latest",
        provider: "Community Hub",
        category: "llm",
        release_date: null,
        is_open_weights: false,
        license: null,
        license_name: null,
        context_window: 32768,
        balanced_rank: 1,
        rankings: [],
        model_pricing: [],
      },
    ]);
    const selectModels = vi.fn(() => query);

    vi.mocked(createClient).mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === "models") {
          return { select: selectModels };
        }
        if (table === "benchmark_scores" || table === "elo_ratings") {
          return {
            select: vi.fn(() => ({
              in: vi.fn(async () => ({ data: [], error: null })),
            })),
          };
        }
        if (table === "model_news") {
          return {
            select: vi.fn(() => ({
              overlaps: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(async () => ({ data: [], error: null })),
                })),
              })),
            })),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    } as never);

    const response = await GET(
      new NextRequest("https://aimarketcap.tech/api/models?q=community%20model&limit=10")
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].slug).toBe("community-model-latest");
    expect(selectModels).toHaveBeenNthCalledWith(1, expect.stringMatching(/^id,slug,name,/));
    expect(selectModels).toHaveBeenNthCalledWith(2, "*, rankings(*), model_pricing(*)");
    expect(query.or).toHaveBeenCalledWith(
      expect.stringContaining("slug.ilike.%community-model%")
    );
  });
});
