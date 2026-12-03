/**
 * Shared utilities for data source adapters:
 * - fetchWithRetry: fetch with exponential backoff
 * - createRateLimitedFetch: fetch with delay between calls
 * - upsertBatch: batch upsert into Supabase
 * - makeSlug: generate URL-safe slugs
 * - resolveSecrets: resolve env var names to values
 */

import type { SyncError } from "./types";
import type { TypedSupabaseClient } from "@/types/database";
import { getCanonicalProviderName } from "@/lib/constants/providers";
import { getDefaultPublicSurfaceReadinessBlockers } from "@/lib/models/public-surface-readiness";
import { stripPublicRankingInputs } from "@/lib/models/public-ranking-inputs";
import { getPublicSourceTrustTier, isLowTrustPublicSourceTier } from "@/lib/models/public-source-trust";
import { stripPublicSignalInputs } from "@/lib/models/public-signal-inputs";
import { hasLifecycleWarningLanguage } from "@/lib/models/public-ranking-confidence";
import { buildKnownModelMetaPatch } from "@/lib/models/known-model-meta";
import {
  getTrustedBenchmarkHfUrl,
  getTrustedBenchmarkWebsiteUrl,
  inferTrustedBenchmarkLocatorHints,
} from "@/lib/data-sources/shared/benchmark-coverage";

// --------------- Retry & Fetch ---------------

interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
}

export interface RetryableOperationOptions {
  maxRetries?: number;
  baseDelayMs?: number;
}

/**
 * Fetch with exponential backoff retry.
 * Retries on 429, 500, 502, 503, 504 status codes.
 */
export async function fetchWithRetry(
  url: string,
  init?: RequestInit,
  options?: RetryOptions
): Promise<Response> {
  const { maxRetries = 3, baseDelayMs = 1000, signal } = options ?? {};

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal });

      // Don't retry client errors (except 429)
      if (
        res.ok ||
        (res.status >= 400 && res.status < 500 && res.status !== 429)
      ) {
        return res;
      }

      // Retry on server errors and rate limits
      if (attempt < maxRetries) {
        const retryAfter = res.headers.get("retry-after");
        const delayMs = retryAfter
          ? parseInt(retryAfter) * 1000
          : baseDelayMs * Math.pow(2, attempt);
        await sleep(delayMs);
        continue;
      }

      return res; // Return last failed response
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= maxRetries) throw err;
      await sleep(baseDelayMs * Math.pow(2, attempt));
    }
  }

  throw new Error("fetchWithRetry: exhausted retries");
}

/**
 * Create a rate-limited fetch function with a minimum delay between calls.
 */
export function createRateLimitedFetch(delayMs: number) {
  let lastCall = 0;

  return async (
    url: string,
    init?: RequestInit,
    signal?: AbortSignal
  ): Promise<Response> => {
    const now = Date.now();
    const elapsed = now - lastCall;
    if (elapsed < delayMs) {
      await sleep(delayMs - elapsed);
    }
    lastCall = Date.now();
    return fetchWithRetry(url, { ...init, signal }, { signal });
  };
}

// --------------- Supabase Helpers ---------------

function canRetryUpsertByRow(code: string | undefined): boolean {
  // Invalid values, constraint violations, and duplicate conflict targets can be row-local.
  return code === "21000" || /^(22|23)[0-9A-Z]{3}$/.test(code ?? "");
}

/**
 * Batch upsert records into a Supabase table.
 * Uses ON CONFLICT to handle duplicates.
 */
export async function upsertBatch(
  supabase: TypedSupabaseClient,
  table: string,
  records: Record<string, unknown>[],
  conflictColumn: string,
  batchSize = 100
): Promise<{ created: number; errors: SyncError[] }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any;
  let totalCreated = 0;
  const errors: SyncError[] = [];
  const sanitizedRecords = records.map((record) =>
    sanitizeRecordForJson(normalizeProviderFields(table, record))
  );
  // PostgREST merges the union of bulk-payload columns, filling a missing key
  // with null. Uniform shapes keep intentional nulls from leaking into sparse rows.
  const batches = buildUniformColumnBatches(sanitizedRecords, batchSize);
  let recordsAttempted = 0;

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];
    const batchStart = recordsAttempted;
    recordsAttempted += batch.length;

    const { error, count } = await sb
      .from(table)
      .upsert(batch, { onConflict: conflictColumn, count: "exact" });

    if (error) {
      const canRetryByRow = canRetryUpsertByRow(error.code);
      if (!canRetryByRow || batch.length === 1) {
        errors.push({
          message: `Upsert batch ${batchIndex + 1} failed: ${error.message}`,
          context: `table=${table}, batchStart=${batchStart}, batchSize=${batch.length}`,
        });
        if (!canRetryByRow) break;
        continue;
      }

      for (let rowIndex = 0; rowIndex < batch.length; rowIndex++) {
        const record = batch[rowIndex];
        const { error: rowError, count: rowCount } = await sb
          .from(table)
          .upsert([record], { onConflict: conflictColumn, count: "exact" });

        if (rowError) {
          const rowIdentifier =
            (typeof record.source_id === "string" && record.source_id) ||
            (typeof record.slug === "string" && record.slug) ||
            (typeof record.id === "string" && record.id) ||
            `${batchStart + rowIndex}`;

          errors.push({
            message: `Upsert row failed after batch fallback: ${rowError.message}`,
            context:
              `table=${table}, batchStart=${batchStart}, batchSize=${batch.length}, rowIndex=${rowIndex}, row=${rowIdentifier}`,
          });
          if (!canRetryUpsertByRow(rowError.code)) {
            return { created: totalCreated, errors };
          }
        } else {
          totalCreated += rowCount ?? 1;
        }
      }
    } else {
      totalCreated += count ?? batch.length;
    }
  }

  return { created: totalCreated, errors };
}

function buildUniformColumnBatches(
  records: Record<string, unknown>[],
  batchSize: number
): Record<string, unknown>[][] {
  const recordsByColumns = new Map<string, Record<string, unknown>[]>();

  for (const record of records) {
    const columnSignature = JSON.stringify(Object.keys(record).sort());
    const group = recordsByColumns.get(columnSignature);
    if (group) {
      group.push(record);
    } else {
      recordsByColumns.set(columnSignature, [record]);
    }
  }

  const batches: Record<string, unknown>[][] = [];
  for (const group of recordsByColumns.values()) {
    for (let index = 0; index < group.length; index += batchSize) {
      batches.push(group.slice(index, index + batchSize));
    }
  }

  return batches;
}

function sanitizeStringForJson(value: string): string {
  const withoutNulls = value.replace(/\u0000/g, "");

  // Round-tripping through UTF-8 coerces lone surrogate code units into the
  // replacement character, which keeps Postgres jsonb parsing happy.
  return new TextDecoder().decode(new TextEncoder().encode(withoutNulls));
}

function sanitizeJsonValue<T>(value: T): T {
  if (typeof value === "string") {
    return sanitizeStringForJson(value) as T;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeJsonValue(entry)) as T;
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitizeJsonValue(entry)])
    ) as T;
  }

  return value;
}

function sanitizeRecordForJson(
  record: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(sanitizeJsonValue(record)).filter(
      ([, value]) => value !== undefined
    )
  );
}

function normalizeProviderFields(
  table: string,
  record: Record<string, unknown>
): Record<string, unknown> {
  if (table !== "models" && table !== "model_news") {
    return record;
  }

  const normalized = { ...record };

  if (typeof normalized.provider === "string" && normalized.provider.trim()) {
    normalized.provider = getCanonicalProviderName(normalized.provider);
  }

  if (
    typeof normalized.related_provider === "string" &&
    normalized.related_provider.trim()
  ) {
    normalized.related_provider = getCanonicalProviderName(normalized.related_provider);
  }

  if (table === "models") {
    return normalizeModelRankingInputs(normalized);
  }

  return normalized;
}

export function normalizeModelRankingInputs(
  record: Record<string, unknown>
): Record<string, unknown> {
  const knownMetaPatch = buildKnownModelMetaPatch({
    slug: typeof record.slug === "string" ? record.slug : null,
    provider: typeof record.provider === "string" ? record.provider : null,
    name: typeof record.name === "string" ? record.name : null,
    category: typeof record.category === "string" ? record.category : null,
    status: typeof record.status === "string" ? record.status : null,
    release_date:
      typeof record.release_date === "string" ? record.release_date : null,
    context_window:
      typeof record.context_window === "number" ? record.context_window : null,
    is_api_available:
      typeof record.is_api_available === "boolean" ? record.is_api_available : null,
    is_open_weights:
      typeof record.is_open_weights === "boolean" ? record.is_open_weights : null,
    license: typeof record.license === "string" ? record.license : null,
    license_name:
      typeof record.license_name === "string" ? record.license_name : null,
    hf_model_id:
      typeof record.hf_model_id === "string" ? record.hf_model_id : null,
    website_url:
      typeof record.website_url === "string" ? record.website_url : null,
  });
  const mergedRecord = {
    ...record,
    ...knownMetaPatch,
  };
  const inferredLocators = inferTrustedBenchmarkLocatorHints({
    slug: typeof mergedRecord.slug === "string" ? mergedRecord.slug : "",
    provider:
      typeof mergedRecord.provider === "string" ? mergedRecord.provider : "",
    category:
      typeof mergedRecord.category === "string" ? mergedRecord.category : null,
    hf_model_id:
      typeof mergedRecord.hf_model_id === "string"
        ? mergedRecord.hf_model_id
        : null,
    website_url:
      typeof mergedRecord.website_url === "string"
        ? mergedRecord.website_url
        : null,
    name: typeof mergedRecord.name === "string" ? mergedRecord.name : null,
  });
  const trustedBenchmarkHfUrl = getTrustedBenchmarkHfUrl({
    slug: typeof mergedRecord.slug === "string" ? mergedRecord.slug : "",
    provider:
      typeof mergedRecord.provider === "string" ? mergedRecord.provider : "",
    category:
      typeof mergedRecord.category === "string" ? mergedRecord.category : null,
    hf_model_id:
      (typeof mergedRecord.hf_model_id === "string"
        ? mergedRecord.hf_model_id
        : null) ?? inferredLocators.hf_model_id,
    website_url:
      typeof mergedRecord.website_url === "string"
        ? mergedRecord.website_url
        : null,
    name: typeof mergedRecord.name === "string" ? mergedRecord.name : null,
  });
  const trustedBenchmarkLocators = {
    hf_model_id: trustedBenchmarkHfUrl
      ? inferredLocators.hf_model_id
      : null,
    website_url: getTrustedBenchmarkWebsiteUrl({
      slug: typeof mergedRecord.slug === "string" ? mergedRecord.slug : "",
      provider:
        typeof mergedRecord.provider === "string" ? mergedRecord.provider : "",
      category:
        typeof mergedRecord.category === "string" ? mergedRecord.category : null,
      hf_model_id:
        typeof mergedRecord.hf_model_id === "string"
          ? mergedRecord.hf_model_id
          : null,
      website_url:
        typeof mergedRecord.website_url === "string"
          ? mergedRecord.website_url
          : null,
      name: typeof mergedRecord.name === "string" ? mergedRecord.name : null,
    }),
  };
  const normalizedModel = {
    slug: typeof mergedRecord.slug === "string" ? mergedRecord.slug : null,
    provider:
      typeof mergedRecord.provider === "string" ? mergedRecord.provider : null,
    hf_model_id:
      (typeof mergedRecord.hf_model_id === "string"
        ? mergedRecord.hf_model_id
        : null) ??
      trustedBenchmarkLocators.hf_model_id,
    website_url:
      (typeof mergedRecord.website_url === "string"
        ? mergedRecord.website_url
        : null) ??
      trustedBenchmarkLocators.website_url,
    name: typeof mergedRecord.name === "string" ? mergedRecord.name : null,
    category:
      typeof mergedRecord.category === "string" ? mergedRecord.category : null,
    release_date:
      typeof mergedRecord.release_date === "string"
        ? mergedRecord.release_date
        : null,
    is_open_weights:
      typeof mergedRecord.is_open_weights === "boolean"
        ? mergedRecord.is_open_weights
        : null,
    license:
      typeof mergedRecord.license === "string" ? mergedRecord.license : null,
    license_name:
      typeof mergedRecord.license_name === "string"
        ? mergedRecord.license_name
        : null,
    context_window:
      typeof mergedRecord.context_window === "number"
        ? mergedRecord.context_window
        : null,
    overall_rank:
      typeof mergedRecord.overall_rank === "number"
        ? mergedRecord.overall_rank
        : null,
    capability_score:
      typeof mergedRecord.capability_score === "number"
        ? mergedRecord.capability_score
        : null,
    quality_score:
      typeof mergedRecord.quality_score === "number"
        ? mergedRecord.quality_score
        : null,
    adoption_score:
      typeof mergedRecord.adoption_score === "number"
        ? mergedRecord.adoption_score
        : null,
    popularity_score:
      typeof mergedRecord.popularity_score === "number"
        ? mergedRecord.popularity_score
        : null,
    economic_footprint_score:
      typeof mergedRecord.economic_footprint_score === "number"
        ? mergedRecord.economic_footprint_score
        : null,
    hf_downloads:
      typeof mergedRecord.hf_downloads === "number"
        ? mergedRecord.hf_downloads
        : null,
    hf_likes:
      typeof mergedRecord.hf_likes === "number" ? mergedRecord.hf_likes : null,
    hf_trending_score:
      typeof mergedRecord.hf_trending_score === "number"
        ? mergedRecord.hf_trending_score
        : null,
  };
  let normalizedRecord = {
    ...mergedRecord,
    hf_model_id: normalizedModel.hf_model_id,
    website_url: normalizedModel.website_url,
  };
  const blockers = getDefaultPublicSurfaceReadinessBlockers(normalizedModel);
  const trustTier = getPublicSourceTrustTier(normalizedModel);

  if (isLowTrustPublicSourceTier(trustTier)) {
    normalizedRecord = stripPublicSignalInputs(normalizedRecord);
  }

  if (
    hasLifecycleWarningLanguage({
      description:
        typeof record.description === "string" ? record.description : null,
      short_description:
        typeof record.short_description === "string"
          ? record.short_description
          : null,
    })
  ) {
    return stripPublicRankingInputs(normalizedRecord);
  }

  if (blockers.length === 0) {
    return normalizedRecord;
  }

  if (
    !blockers.some((blocker) =>
      [
        "missing_name",
        "missing_category",
        "missing_release_date",
        "missing_open_weight_license",
        "missing_context_window",
        "packaging_variant",
        "wrapper_variant",
        "weak_signals",
      ].includes(blocker)
    )
  ) {
    return normalizedRecord;
  }

  return stripPublicRankingInputs(normalizedRecord);
}

function isTransientOperationError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);

  return /\b(502|503|504|bad gateway|gateway timeout|timeout|temporar)/i.test(
    message
  );
}

export async function retryOperation<T>(
  operation: () => Promise<T>,
  options?: RetryableOperationOptions
): Promise<T> {
  const { maxRetries = 2, baseDelayMs = 400 } = options ?? {};

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxRetries || !isTransientOperationError(error)) {
        throw error;
      }
      await sleep(baseDelayMs * Math.pow(2, attempt));
    }
  }

  throw new Error("retryOperation: exhausted retries");
}

// --------------- String Helpers ---------------

/** Generate a URL-safe slug from any string */
export function makeSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/\//g, "-")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

// --------------- Env / Secrets ---------------

/**
 * Resolve env var names to their values.
 *
 * Returns a structured result so callers can decide how to handle missing
 * secrets rather than silently running without them.
 *
 * @returns `{ secrets }` — map of key → value for present vars
 *          `{ missing }` — list of keys that were absent or empty
 */
export function resolveSecrets(envKeys: string[]): {
  secrets: Record<string, string>;
  missing: string[];
} {
  const secrets: Record<string, string> = {};
  const missing: string[] = [];
  for (const key of envKeys) {
    const value = process.env[key];
    if (value) {
      secrets[key] = value;
    } else {
      missing.push(key);
    }
  }
  return { secrets, missing };
}

// --------------- Failure Classification ---------------

const PERMANENT_FAILURE_PATTERNS = [
  /private or gated/i,
  /does not exist/i,
  /\bnot found\b/i,
  /dataset .* private/i,
  /repository .* private/i,
];

/** Classify upstream failures that are unlikely to self-heal without source changes. */
export function isPermanentHttpFailure(status: number, body = ""): boolean {
  if (status === 404 || status === 410 || status === 451) return true;
  if ((status === 401 || status === 403) && PERMANENT_FAILURE_PATTERNS.some((pattern) => pattern.test(body))) {
    return true;
  }
  return PERMANENT_FAILURE_PATTERNS.some((pattern) => pattern.test(body));
}

/** True when any adapter error explicitly marks the upstream failure as permanent. */
export function hasPermanentSyncError(errors: SyncError[]): boolean {
  return errors.some((error) => error.context === "permanent_upstream_failure");
}

// --------------- Time Helpers ---------------

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Check if a source needs syncing based on last_sync_at and interval */
export function needsSync(
  lastSyncAt: string | null,
  intervalHours: number,
  scheduleToleranceMinutes = 0,
  now = Date.now()
): boolean {
  if (!lastSyncAt) return true;
  const lastSync = new Date(lastSyncAt).getTime();
  if (!Number.isFinite(lastSync)) return true;

  const intervalMs = intervalHours * 60 * 60 * 1000;
  const toleranceMs = Math.min(
    intervalMs,
    Math.max(0, scheduleToleranceMinutes) * 60 * 1000
  );
  return now - lastSync >= intervalMs - toleranceMs;
}
