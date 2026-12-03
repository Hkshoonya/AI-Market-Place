import { afterEach, expect, it, vi } from "vitest";
import adapter from "./github-trending";

afterEach(() => vi.unstubAllGlobals());

it("updates only metrics on models with a matching repository URL", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ items: [
    { full_name: "Publisher/model", stargazers_count: 200 },
    { full_name: "Another/repository", stargazers_count: 5000 },
    { full_name: "bad host/path?param=1", stargazers_count: 5000 },
  ] })));
  const lookup = vi.fn().mockResolvedValue({ data: [
    { id: "match", github_url: "https://github.com/Publisher/model", github_stars: 199 },
    { id: "unchanged", github_url: "https://github.com/Publisher/model/", github_stars: 200 },
    { id: "wrong-host", github_url: "https://github.com.example/Publisher/model", github_stars: 199 },
  ], error: null });
  const linkGuard = vi.fn().mockResolvedValue({ error: null });
  const updateId = vi.fn().mockReturnValue({ eq: linkGuard });
  const update = vi.fn().mockReturnValue({ eq: updateId });
  const upsert = vi.fn();
  const supabase = { from: vi.fn().mockReturnValue({
    select: () => ({ eq: () => ({ in: lookup }) }), update, upsert,
  }) };
  const result = await adapter.sync({ supabase: supabase as never, config: {}, secrets: {}, lastSyncAt: null });

  expect(result).toMatchObject({ success: true, recordsProcessed: 2, recordsCreated: 0, recordsUpdated: 1 });
  expect(lookup).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledExactlyOnceWith({ github_stars: 200 });
  expect(updateId).toHaveBeenCalledExactlyOnceWith("id", "match");
  expect(linkGuard).toHaveBeenCalledExactlyOnceWith("github_url", "https://github.com/Publisher/model");
  expect(upsert).not.toHaveBeenCalled();
});
