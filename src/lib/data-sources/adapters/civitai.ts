import type {
  DataSourceAdapter,
  SyncContext,
  SyncResult,
  HealthCheckResult,
} from "../types";
import { z } from "zod";
import { registerAdapter } from "../registry";
import { fetchWithRetry, makeSlug, upsertBatch } from "../utils";

/**
 * Civitai Adapter — Community diffusion model hub
 *
 * API: GET https://civitai.com/api/v1/models
 * Returns checkpoints, LoRAs, and other diffusion model assets.
 */

const CIVITAI_API = "https://civitai.com/api/v1/models";
const SLUG_BATCH_SIZE = 20;

const ResponseSchema = z.object({ items: z.array(z.unknown()).max(100) });
const PublicCheckpointSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().trim().min(1).max(200),
  description: z.string().nullish(),
  type: z.literal("Checkpoint"),
  nsfw: z.literal(false),
  availability: z.literal("Public"),
  creator: z.object({ username: z.string().trim().min(1) }).nullish(),
  stats: z.object({
    downloadCount: z.number().int().nonnegative().optional(),
    favoriteCount: z.number().int().nonnegative().optional(),
  }).nullish(),
  modelVersions: z.array(z.object({
    baseModel: z.string().nullish(),
    createdAt: z.string().nullish(),
  })).nullish(),
});

const adapter: DataSourceAdapter = {
  id: "civitai",
  name: "Civitai",
  outputTypes: ["models"],
  defaultConfig: {
    limit: 100,
    sort: "Newest",
    types: "Checkpoint",
    nsfw: false,
  },
  requiredSecrets: ["CIVITAI_API_KEY"],

  async sync(ctx: SyncContext): Promise<SyncResult> {
    const limit = typeof ctx.config.limit === "number" && Number.isSafeInteger(ctx.config.limit)
      ? Math.max(1, Math.min(100, ctx.config.limit)) : 100;
    const sort = (ctx.config.sort as string) ?? "Newest";
    const errors: { message: string; context?: string }[] = [];

    const params = new URLSearchParams({
      limit: String(limit),
      sort,
      types: "Checkpoint",
      nsfw: "false",
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (ctx.secrets.CIVITAI_API_KEY) {
      headers["Authorization"] = `Bearer ${ctx.secrets.CIVITAI_API_KEY}`;
    }

    let recordsProcessed = 0;
    let recordsCreated = 0;
    let skipped = 0;

    try {
      const res = await fetchWithRetry(
        `${CIVITAI_API}?${params.toString()}`,
        { headers },
        { signal: ctx.signal }
      );

      if (!res.ok) {
        return {
          success: false,
          recordsProcessed: 0,
          recordsCreated: 0,
          recordsUpdated: 0,
          errors: [{ message: `Civitai API returned ${res.status}` }],
        };
      }

      const { items } = ResponseSchema.parse(await res.json());
      const models = items.flatMap((item) => {
        const parsed = PublicCheckpointSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      });
      recordsProcessed = items.length;
      skipped = items.length - models.length;
      if (!models.length) throw new Error("Civitai returned no verified public non-NSFW checkpoints");

      const records = models.map((m) => {
        const latestVersion = m.modelVersions?.[0];
        const baseModel = latestVersion?.baseModel ?? "";

        return {
          slug: makeSlug(`civitai-${m.id}-${m.name}`),
          name: m.name,
          provider: m.creator?.username ?? "civitai",
          category: "image_generation" as const,
          status: "active",
          description: (m.description ?? "").replace(/<[^>]*>/g, "").slice(0, 500),
          hf_downloads: m.stats?.downloadCount ?? 0,
          hf_likes: m.stats?.favoriteCount ?? 0,
          is_api_available: false,
          website_url: `https://civitai.com/models/${m.id}`,
          architecture: baseModel || null,
          release_date: latestVersion?.createdAt?.split("T")[0] ?? null,
          data_refreshed_at: new Date().toISOString(),
          supported_languages: [],
          modalities: ["text-to-image"],
          capabilities: {},
        };
      });

      const knownSlugs = new Set<string>();
      for (let offset = 0; offset < records.length; offset += SLUG_BATCH_SIZE) {
        const slugs = records.slice(offset, offset + SLUG_BATCH_SIZE).map((row) => row.slug);
        const lookup = ctx.supabase.from("models").select("slug").in("slug", slugs);
        if (ctx.signal) lookup.abortSignal(ctx.signal);
        const { data, error } = await lookup;
        if (error) throw new Error("Unable to look up existing Civitai checkpoints");
        for (const row of data ?? []) knownSlugs.add(row.slug);
      }
      if (records.length > 0) {
        // Start new entries as unverified. Leave existing license and weight
        // classifications untouched; some may have been verified independently.
        const payload = records.map((row) => knownSlugs.has(row.slug) ? row : {
          ...row, license: "custom", license_name: "Model-specific Civitai terms", is_open_weights: null,
        });
        const { created, errors: ue } = await upsertBatch(
          ctx.supabase,
          "models",
          payload,
          "slug"
        );
        recordsCreated = created;
        errors.push(...ue);
      }
    } catch (err) {
      errors.push({ message: err instanceof Error ? err.message : String(err) });
    }

    return {
      success: errors.length === 0,
      recordsProcessed,
      recordsCreated,
      recordsUpdated: 0,
      errors,
      metadata: { skipped },
    };
  },

  async healthCheck(): Promise<HealthCheckResult> {
    const start = Date.now();
    try {
      const res = await fetch(`${CIVITAI_API}?limit=1&types=Checkpoint&nsfw=false`, {
        signal: AbortSignal.timeout(5000),
      });
      return { healthy: res.ok, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        healthy: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : "Failed",
      };
    }
  },
};

registerAdapter(adapter);
export default adapter;
