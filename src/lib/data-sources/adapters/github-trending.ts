import { z } from "zod";
import type { DataSourceAdapter, HealthCheckResult, SyncError } from "../types";
import { registerAdapter } from "../registry";
import { fetchWithRetry } from "../utils";

const GITHUB_SEARCH_API = "https://api.github.com/search/repositories";
const REPO_BATCH_SIZE = 20;
const SearchResponseSchema = z.object({ items: z.array(z.unknown()).max(100) });
const RepositorySchema = z.object({
  full_name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i),
  stargazers_count: z.number().int().nonnegative(),
});

const adapter: DataSourceAdapter = {
  id: "github-trending",
  name: "GitHub Trending",
  outputTypes: ["models"],
  defaultConfig: { language: "python", topic: "machine-learning", minStars: 100, maxResults: 50 },
  requiredSecrets: [],

  async sync(ctx) {
    const topic = typeof ctx.config.topic === "string" ? ctx.config.topic : "machine-learning";
    const language = typeof ctx.config.language === "string" ? ctx.config.language : "python";
    const minStars = typeof ctx.config.minStars === "number" ? ctx.config.minStars : 100;
    const maxResults = typeof ctx.config.maxResults === "number" && Number.isSafeInteger(ctx.config.maxResults)
      ? Math.max(1, Math.min(100, ctx.config.maxResults)) : 50;
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const url = new URL(GITHUB_SEARCH_API);
    url.search = new URLSearchParams({
      q: `topic:${topic} language:${language} stars:>=${minStars} pushed:>${since}`,
      sort: "stars", order: "desc", per_page: String(maxResults),
    }).toString();

    const errors: SyncError[] = [];
    let recordsProcessed = 0;
    let recordsUpdated = 0;
    try {
      const response = await fetchWithRetry(url.toString(), {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "AI-Market-Cap-Bot" },
      }, { signal: ctx.signal });
      if (!response.ok) throw new Error(`GitHub search returned HTTP ${response.status}`);
      const { items } = SearchResponseSchema.parse(await response.json());
      const repositories = new Map<string, number>();
      for (const item of items) {
        const parsed = RepositorySchema.safeParse(item);
        if (parsed.success) repositories.set(parsed.data.full_name, parsed.data.stargazers_count);
      }
      if (items.length > 0 && repositories.size === 0) throw new Error("GitHub search returned no valid repositories");
      recordsProcessed = repositories.size;
      const entries = [...repositories];

      // Repository popularity is evidence about a linked repo, not model identity,
      // licensing or downloadable weights. Do not create or reclassify models here.
      for (let i = 0; i < entries.length; i += REPO_BATCH_SIZE) {
        ctx.signal?.throwIfAborted();
        const starsByUrl = new Map<string, number>();
        for (const [repo, stars] of entries.slice(i, i + REPO_BATCH_SIZE)) {
          for (const suffix of ["", "/", ".git"]) starsByUrl.set(`https://github.com/${repo}${suffix}`, stars);
        }
        const lookup = ctx.supabase.from("models").select("id,github_url,github_stars")
          .eq("status", "active").in("github_url", [...starsByUrl.keys()]);
        if (ctx.signal) lookup.abortSignal(ctx.signal);
        const { data, error } = await lookup;
        if (error) throw new Error("Unable to look up linked GitHub models");
        for (const model of data ?? []) {
          const githubUrl = model.github_url;
          if (!githubUrl) continue;
          const stars = starsByUrl.get(githubUrl);
          if (stars === undefined || stars === model.github_stars) continue;
          ctx.signal?.throwIfAborted();
          const update = ctx.supabase.from("models").update({ github_stars: stars })
            .eq("id", model.id).eq("github_url", githubUrl);
          if (ctx.signal) update.abortSignal(ctx.signal);
          const { error: updateError } = await update;
          if (updateError) errors.push({ message: "Unable to update linked GitHub metrics" });
          else recordsUpdated++;
        }
      }
    } catch (error) {
      errors.push({ message: error instanceof Error ? error.message : String(error) });
    }
    return { success: errors.length === 0, recordsProcessed, recordsCreated: 0, recordsUpdated, errors };
  },

  async healthCheck(): Promise<HealthCheckResult> {
    const start = Date.now();
    try {
      const response = await fetch(`${GITHUB_SEARCH_API}?q=topic:machine-learning&per_page=1`, {
        headers: { "User-Agent": "AI-Market-Cap-Bot" },
        signal: AbortSignal.timeout(5000),
      });
      return { healthy: response.ok, latencyMs: Date.now() - start };
    } catch {
      return { healthy: false, latencyMs: Date.now() - start, message: "GitHub search unavailable" };
    }
  },
};

registerAdapter(adapter);
export default adapter;
