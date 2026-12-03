import { afterEach, expect, it, vi } from "vitest";
import adapter from "./civitai";
import { upsertBatch } from "../utils";

vi.mock("../utils", async (original) => ({
  ...(await original<typeof import("../utils")>()), upsertBatch: vi.fn(),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const checkpoint = { id: 123, name: "Checkpoint", type: "Checkpoint", nsfw: false, availability: "Public" };
function testContext(known: string[] = []) {
  return {
    supabase: { from: () => ({ select: () => ({
      in: async () => ({ data: known.map((slug) => ({ slug })), error: null }),
    }) }) } as never,
    config: { nsfw: true, types: "LORA" }, secrets: {}, lastSyncAt: null,
  };
}

it("imports only verified safe public checkpoints without guessing weight or license terms", async () => {
  const network = vi.fn().mockResolvedValue(Response.json({ items: [
    checkpoint,
    { ...checkpoint, id: 124, nsfw: true },
    { ...checkpoint, id: 125, nsfw: undefined },
    { ...checkpoint, id: 126, type: "LORA" },
    { ...checkpoint, id: 127, availability: "Private" },
  ] }));
  vi.stubGlobal("fetch", network);
  vi.mocked(upsertBatch).mockResolvedValue({ created: 1, errors: [] });
  const context = testContext();
  const result = await adapter.sync(context);
  const url = new URL(String(network.mock.calls[0][0]));
  expect(url.searchParams.get("nsfw")).toBe("false");
  expect(url.searchParams.get("types")).toBe("Checkpoint");
  expect(result).toMatchObject({ success: true, recordsProcessed: 5, recordsCreated: 1, metadata: { skipped: 4 } });
  expect(upsertBatch).toHaveBeenCalledExactlyOnceWith(context.supabase, "models", [
    expect.objectContaining({
      slug: "civitai-123-checkpoint", license: "custom", is_open_weights: null,
      website_url: "https://civitai.com/models/123",
    }),
  ], "slug");
});

it("does not mark a response with no verified checkpoints as a successful import", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ items: [{ ...checkpoint, nsfw: true }] })));
  expect(await adapter.sync(testContext())).toMatchObject({ success: false, recordsCreated: 0 });
  expect(upsertBatch).not.toHaveBeenCalled();
});

it("preserves classifications already on a tracked Civitai model", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ items: [checkpoint] })));
  vi.mocked(upsertBatch).mockResolvedValue({ created: 1, errors: [] });
  const result = await adapter.sync(testContext(["civitai-123-checkpoint"]));
  expect(result.success).toBe(true);
  const row = vi.mocked(upsertBatch).mock.calls[0][2][0];
  expect(row).not.toHaveProperty("license");
  expect(row).not.toHaveProperty("license_name");
  expect(row).not.toHaveProperty("is_open_weights");
});
