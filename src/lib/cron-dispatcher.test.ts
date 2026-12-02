import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import dispatcher from "../../cloudflare/cron-dispatcher/src/index";

const env = { TARGET_BASE_URL: "https://catalog.example", CRON_SECRET: "test-secret" };
const scheduledTime = "2026-12-02T03:15:00.000Z";

async function runScheduled(at = scheduledTime) {
  const ctx = { waitUntil: vi.fn<(task: Promise<unknown>) => void>() };
  await dispatcher.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.parse(at) }, env, ctx);
  await ctx.waitUntil.mock.calls[0][0];
}

describe("cron dispatcher preflight", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not contact the target when no jobs are due", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    await runScheduled("2026-12-02T03:45:00.000Z");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("recovers from a transient preflight failure, dispatching only the original scheduled job once", async () => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ cron: { mode: "external" } }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }));
    const result = runScheduled();
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://catalog.example/api/health?scope=dispatch",
      "https://catalog.example/api/health?scope=dispatch",
      "https://catalog.example/api/cron/dispatch",
    ]);
    const dispatch = fetch.mock.calls[2][1];
    expect(dispatch).toMatchObject({ method: "POST", redirect: "manual", signal: expect.any(AbortSignal) });
    expect(JSON.parse(String(dispatch?.body))).toEqual({
      name: "Tier 4 Sync", path: "/api/cron/sync?tier=4", scheduledTime,
    });
  });

  it("does not dispatch after a second transient failure", async () => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("network error"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const rejection = expect(runScheduled()).rejects.toThrow("Cron preflight failed with HTTP 503");
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry authorization failures or skip the external-mode guard", async () => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ cron: { mode: "internal" } }));
    await expect(runScheduled()).rejects.toThrow("Cron preflight failed with HTTP 401");
    await runScheduled();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("surfaces a failed dispatch acceptance without retrying the mutation", async () => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ cron: { mode: "external" } }))
      .mockRejectedValueOnce(new TypeError("dispatch response lost"));
    await expect(runScheduled()).rejects.toThrow("Cron dispatch acceptance failed for 1 job(s)");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
