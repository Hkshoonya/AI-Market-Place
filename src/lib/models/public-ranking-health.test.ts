import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { computePublicRankingHealth } from "./public-ranking-health";

describe("computePublicRankingHealth", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-06T17:00:00Z"));
  });
  afterEach(() => vi.restoreAllMocks());

  it("flags lifecycle-warning rows that still survive in the public ranking pool", () => {
    const health = computePublicRankingHealth([
      {
        id: "previous-opus",
        slug: "anthropic-claude-opus-4-6",
        name: "Claude Opus 4.6",
        provider: "Anthropic",
        category: "multimodal",
        overall_rank: 14,
        release_date: "2025-12-12",
        capability_score: 80.2,
        quality_score: 60.3,
        adoption_score: 55.4,
        popularity_score: 47.8,
        economic_footprint_score: 53.6,
        benchmark_scores: [{ source: "livebench" }],
        description:
          "Previous flagship Claude Opus release retained for compatibility after later Claude Opus launches. Superseded by Opus 5.",
      },
      {
        id: "current-opus",
        slug: "anthropic-claude-opus-5",
        name: "Claude Opus 5",
        provider: "Anthropic",
        category: "multimodal",
        overall_rank: 312,
        release_date: "2026-07-24",
        capability_score: 49.2,
        quality_score: 44.8,
        adoption_score: 61.6,
        popularity_score: 39,
        economic_footprint_score: 0,
        description:
          "Anthropic's current flagship Opus model for complex agentic work, advanced coding, and demanding reasoning.",
      },
    ]);

    expect(health.healthy).toBe(false);
    expect(health.lifecycleRowsInPool.map((row) => row.slug)).toContain(
      "anthropic-claude-opus-4-6"
    );
  });

  it("stays healthy when the pool surfaces current leadership rows without lifecycle warnings", () => {
    const health = computePublicRankingHealth([
      {
        id: "gemini-3-1-pro",
        slug: "google-gemini-3-1-pro",
        name: "Gemini 3.1 Pro",
        provider: "Google",
        category: "multimodal",
        overall_rank: 5,
        release_date: "2026-02-19",
        capability_score: 92,
        quality_score: 90,
        adoption_score: 66,
        popularity_score: 70,
        economic_footprint_score: 61,
        benchmark_scores: [
          { source: "livebench" },
          { source: "terminal-bench" },
          { source: "aider" },
          { source: "webarena" },
        ],
        description:
          "Updated Gemini 3.1 flagship model that improves on Gemini 2.5 Pro with stronger state-of-the-art performance and broad availability.",
      },
      {
        id: "gpt-5-4",
        slug: "openai-gpt-5-4",
        name: "GPT-5.4",
        provider: "OpenAI",
        category: "llm",
        overall_rank: 2,
        release_date: "2026-03-21",
        capability_score: 93,
        quality_score: 91,
        adoption_score: 72,
        popularity_score: 74,
        economic_footprint_score: 68,
        benchmark_scores: [
          { source: "artificial-analysis" },
          { source: "terminal-bench" },
          { source: "aider" },
          { source: "tau-bench" },
        ],
        description:
          "OpenAI's latest flagship model for reasoning, coding, and long-context agent workflows.",
      },
    ]);

    expect(health.healthy).toBe(true);
    expect(health.lifecycleRowsInPool).toHaveLength(0);
    expect(health.missingRecentLeadership).toHaveLength(0);
  });

  it("flags preview rows that still survive in the public ranking pool", () => {
    const health = computePublicRankingHealth([
      {
        id: "gemini-preview",
        slug: "google-gemini-3-1-pro-preview",
        name: "Gemini 3.1 Pro Preview",
        provider: "Google",
        category: "multimodal",
        overall_rank: 15,
        release_date: "2026-02-19",
        capability_score: 92,
        quality_score: 90,
        adoption_score: 66,
        popularity_score: 70,
        economic_footprint_score: 61,
        benchmark_scores: [{ source: "livebench" }],
        description: "Preview build of Gemini 3.1 Pro.",
      },
      {
        id: "gpt-standard",
        slug: "openai-gpt-5-4",
        name: "GPT-5.4",
        provider: "OpenAI",
        category: "llm",
        overall_rank: 2,
        release_date: "2026-03-21",
        capability_score: 93,
        quality_score: 91,
        adoption_score: 72,
        popularity_score: 74,
        economic_footprint_score: 68,
        benchmark_scores: [{ source: "artificial-analysis" }],
        description: "OpenAI's latest flagship model.",
      },
    ]);

    expect(health.healthy).toBe(false);
    expect(health.previewRowsInPool.map((row) => row.slug)).toContain(
      "google-gemini-3-1-pro-preview"
    );
  });

  it("flags stale rows that still survive in the public ranking pool", () => {
    const health = computePublicRankingHealth([
      {
        id: "stale-gpt-4o",
        slug: "openai-gpt-4o-2024-05-13",
        name: "GPT-4o",
        provider: "OpenAI",
        category: "multimodal",
        overall_rank: 23,
        release_date: "2024-05-13",
        capability_score: 88,
        quality_score: 82,
        adoption_score: 74,
        popularity_score: 70,
        economic_footprint_score: 65,
        benchmark_scores: [{ source: "livebench" }],
      },
      {
        id: "current-opus",
        slug: "anthropic-claude-opus-5",
        name: "Claude Opus 5",
        provider: "Anthropic",
        category: "multimodal",
        overall_rank: 199,
        release_date: "2026-07-24",
        capability_score: 68.9,
        quality_score: 57.3,
        adoption_score: 53.8,
        popularity_score: 40.7,
        economic_footprint_score: 57.7,
        benchmark_scores: [{ source: "livebench" }],
        description:
          "Anthropic's current flagship Opus model for complex agentic work, advanced coding, and demanding reasoning.",
      },
    ]);

    expect(health.healthy).toBe(false);
    expect(health.staleRowsInPool.map((row) => row.slug)).toContain(
      "openai-gpt-4o-2024-05-13"
    );
  });

  it("flags recent leadership rows that still have thin trusted benchmark coverage", () => {
    const health = computePublicRankingHealth([
      {
        id: "opus-5",
        slug: "anthropic-claude-opus-5",
        name: "Claude Opus 5",
        provider: "Anthropic",
        category: "multimodal",
        overall_rank: 200,
        release_date: "2026-07-24",
        capability_score: 68.9,
        quality_score: 57.3,
        adoption_score: 53.8,
        popularity_score: 40.7,
        economic_footprint_score: 57.7,
        benchmark_scores: [
          { source: "livecodebench" },
          { source: "gaia-benchmark" },
        ],
        description:
          "Anthropic's current flagship Opus model for complex agentic work, advanced coding, and demanding reasoning.",
      },
      {
        id: "grok-4",
        slug: "x-ai-grok-4",
        name: "Grok 4",
        provider: "xAI",
        category: "llm",
        overall_rank: 29,
        release_date: "2025-08-20",
        capability_score: 84.7,
        quality_score: 66.1,
        adoption_score: 65,
        popularity_score: 46.9,
        economic_footprint_score: 66.9,
        benchmark_scores: [
          { source: "artificial-analysis" },
          { source: "terminal-bench" },
          { source: "aider" },
          { source: "livecodebench" },
          { source: "gaia-benchmark" },
        ],
        description:
          "Frontier Grok model built for demanding enterprise reasoning, coding, and agentic task execution.",
      },
    ]);

    expect(health.healthy).toBe(false);
    expect(
      health.undercoveredRecentLeadership.map((row) => ({
        slug: row.slug,
        benchmarkCount: row.benchmarkCount,
      }))
    ).toContainEqual({
      slug: "anthropic-claude-opus-5",
      benchmarkCount: 2,
    });
  });

  it("does not expect thin benchmark coverage from source-thin Grok 4.20 rows", () => {
    const health = computePublicRankingHealth([
      {
        id: "grok-4-20",
        slug: "x-ai-grok-4-20",
        name: "Grok 4.20",
        provider: "xAI",
        category: "multimodal",
        overall_rank: 18,
        release_date: "2026-03-31",
        capability_score: 85.1,
        quality_score: 72.4,
        adoption_score: 62.1,
        popularity_score: 55.3,
        economic_footprint_score: 61.2,
        benchmark_scores: [],
        description:
          "xAI's latest flagship Grok 4.20 release for multimodal assistant, reasoning, and coding workflows.",
      },
      {
        id: "gpt-5-4",
        slug: "openai-gpt-5-4",
        name: "GPT-5.4",
        provider: "OpenAI",
        category: "llm",
        overall_rank: 2,
        release_date: "2026-03-21",
        capability_score: 93,
        quality_score: 91,
        adoption_score: 72,
        popularity_score: 74,
        economic_footprint_score: 68,
        benchmark_scores: [
          { source: "artificial-analysis" },
          { source: "terminal-bench" },
          { source: "aider" },
          { source: "tau-bench" },
        ],
        description:
          "OpenAI's latest flagship model for reasoning, coding, and long-context agent workflows.",
      },
    ]);

    expect(health.undercoveredRecentLeadership.map((row) => row.slug)).not.toContain(
      "x-ai-grok-4-20"
    );
  });
});
