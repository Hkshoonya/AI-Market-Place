import { afterEach, describe, expect, it, vi } from "vitest";

import adapter, { __testables } from "./gaia-benchmark";
import { resolveMatchedAliasFamilyModelIds } from "../model-alias-resolver";

vi.mock("../model-alias-resolver", () => ({
  fetchAllActiveAliasModels: vi.fn(async () => [{ id: "a" }, { id: "b" }]),
  buildModelAliasIndex: vi.fn(),
  resolveMatchedAliasFamilyModelIds: vi.fn(),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("gaia-benchmark helpers", () => {
  it("keeps the strongest single-model family row and skips composite systems", () => {
    const candidates = __testables.extractCandidateScores([
      {
        model: "HF Agents + GPT-4o",
        model_family: "GPT-4o",
        score: 0.44,
        score_level1: 0.58,
        score_level2: 0.43,
        score_level3: 0.19,
        date: "2024-06-26",
      },
      {
        model: "Another GPT-4o system",
        model_family: "GPT-4o",
        score: 0.51,
        score_level1: 0.61,
        score_level2: 0.49,
        score_level3: 0.22,
        date: "2024-12-01",
      },
      {
        model: "Composite system",
        model_family: "Claude Sonnet 3.5, GPT-4o, o1",
        score: 0.9,
        date: "2025-01-01",
      },
    ]);

    expect(candidates).toEqual([
      expect.objectContaining({
        family: "GPT-4o",
        submissionName: "Another GPT-4o system",
        normalizedScore: 51,
        date: "2024-12-01",
        levelBreakdown: {
          level1: 0.61,
          level2: 0.49,
          level3: 0.22,
        },
      }),
    ]);
  });

  it("rejects generic provider-family labels that are too broad to map safely", () => {
    expect(__testables.looksLikeTrackableFamily("Gemini")).toBe(false);
    expect(__testables.looksLikeTrackableFamily("Claude")).toBe(false);
    expect(__testables.looksLikeTrackableFamily("GPT-4o")).toBe(true);
    expect(__testables.looksLikeTrackableFamily("Gemini 2.5 Pro")).toBe(true);
  });

  it("preserves source dates and batches unique winning scores and traceability", async () => {
    const rows = [
      { model: "submission one", model_family: "GPT-4o", score: 0.9, date: "2025-01-01" },
      { model: "submission two", model_family: "GPT 4o", score: 0.7, date: "2025-02-01" },
      { model: "submission three", model_family: "Gemini 2.5 Pro", score: 0.5, date: "2025-03-01" },
      { model: "invalid", model_family: "GPT-4.1", score: 101, date: "2025-04-01" },
      { model: "missing date", model_family: "GPT-4.1", score: 0.5 },
    ];
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ num_rows_total: rows.length, rows: rows.map((row) => ({ row })) })
    ));
    vi.mocked(resolveMatchedAliasFamilyModelIds).mockImplementation(
      (_index, _models, names) => names[0] === "Gemini 2.5 Pro" ? ["b"] : ["a"]
    );
    const upsert = vi.fn().mockResolvedValue({ error: null });
    const supabase = { from: (table: string) => table === "benchmarks"
      ? { select: () => ({ eq: () => ({ single: async () => ({ data: { id: 1 } }) }) }) }
      : { upsert: (data: unknown, options: unknown) => upsert(table, data, options) },
    };
    const result = await adapter.sync({ supabase: supabase as never, config: {}, secrets: {}, lastSyncAt: null });

    expect(result).toMatchObject({ success: true, recordsCreated: 2 });
    expect(resolveMatchedAliasFamilyModelIds).toHaveBeenCalledWith(undefined, expect.any(Array), ["GPT-4o"]);
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[0][1]).toEqual([
      expect.objectContaining({ model_id: "a", score: 90, evaluation_date: "2025-01-01" }),
      expect.objectContaining({ model_id: "b", score: 50, evaluation_date: "2025-03-01" }),
    ]);
    expect(upsert.mock.calls[1][1]).toHaveLength(2);
  });
});
