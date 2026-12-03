import { NextRequest, NextResponse } from "next/server";
import { createStatelessClient as createClient } from "@/lib/supabase/stateless";
import type { Database } from "@/types/database";
import { checkPaywall, paywallErrorResponse } from "@/lib/middleware/api-paywall";
import { handleApiError } from "@/lib/api-error";
import { dedupePublicModelFamilies } from "@/lib/models/public-families";
import { preferDefaultPublicSurfaceReady } from "@/lib/models/public-surface-readiness";
import { buildBenchmarkTrackingSummaryMap } from "@/lib/models/benchmark-tracking-bulk";

export const dynamic = "force-dynamic";
const MODEL_READ_TIMEOUT_MS = 8_000;
const PUBLIC_CANDIDATE_COLUMNS = "id,slug,name,provider,category,status,description,short_description,architecture,context_window,release_date,hf_model_id,hf_downloads,hf_likes,hf_trending_score,website_url,license,license_name,is_open_weights,is_api_available,overall_rank,quality_score,capability_score,popularity_score,adoption_score,economic_footprint_score";

function catalogUnavailable() {
  return NextResponse.json({ error: "Model catalog is temporarily unavailable" }, {
    status: 503,
    headers: { "Cache-Control": "private, no-store", "Retry-After": "30" },
  });
}

function modelQueryError(error: { code?: string }, status: number, signal: AbortSignal) {
  if (signal.aborted || [502, 503, 504, 521, 522, 524, 544].includes(status) ||
    error.code === "57014" || error.code === "PGRST003") return catalogUnavailable();
  return handleApiError(error, "api/models");
}

function buildModelSearchFilter(rawSearch: string) {
  const normalized = rawSearch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const variants = Array.from(
    new Set(
      [
        rawSearch.replace(/[^a-zA-Z0-9 -]/g, "").trim(),
        tokens.join(" "),
        tokens.join("-"),
        tokens.join(""),
      ].filter((variant) => variant.length >= 2)
    )
  );

  return ["name", "slug", "provider", "description", "short_description"]
    .flatMap((field) => variants.map((variant) => `${field}.ilike.%${variant}%`))
    .join(",");
}

export async function GET(request: NextRequest) {
  let signal: AbortSignal | undefined;
  try {
    // Paywall check
    const pw = await checkPaywall(request);
    if (!pw.allowed) return paywallErrorResponse(pw);

    const readSignal = AbortSignal.any([request.signal, AbortSignal.timeout(MODEL_READ_TIMEOUT_MS)]);
    signal = readSignal;
    const supabase = createClient<Database>(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        global: {
          fetch: (input, init) => fetch(input, {
            ...init,
            signal: init?.signal ? AbortSignal.any([readSignal, init.signal]) : readSignal,
          }),
        },
      }
    );
    const { searchParams } = new URL(request.url);
    const catalogView = searchParams.get("view") === "catalog";
    if (catalogView && !pw.planSlug) {
      return NextResponse.json({ error: "Catalog access requires a data API key. Create an Explorer key to get started." }, { status: 401 });
    }
    const category = searchParams.get("category");
    const sort = searchParams.get("sort") || "rank";
    const requestedPage = Number.parseInt(searchParams.get("page") || "1", 10);
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const requestedLimit = Number.parseInt(searchParams.get("limit") || "20", 10);
    const limit = Math.min(
      Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 20,
      pw.maxPageSize ?? 100
    );
    if (!Number.isSafeInteger(page) || (page - 1) * limit > 1_000_000) {
      return NextResponse.json({ error: "Page is out of range" }, { status: 400 });
    }
    const search = searchParams.get("q");
    const openOnly = searchParams.get("open") === "true";

    let query = (catalogView
      ? supabase.from("models").select("*", { count: "exact" })
      : supabase.from("models").select(PUBLIC_CANDIDATE_COLUMNS))
      .eq("status", "active");

    if (category) query = query.eq("category", category as import("@/types/database").ModelCategory);
    if (openOnly) query = query.eq("is_open_weights", true);
    if (search) {
      const searchFilter = buildModelSearchFilter(search);
      if (searchFilter) query = query.or(searchFilter);
    }

    // Sorting
    const sortMap: Record<string, { column: string; ascending: boolean }> = {
      rank: { column: "balanced_rank", ascending: true },
      capability: { column: "capability_rank", ascending: true },
      usage: { column: "usage_rank", ascending: true },
      expert: { column: "expert_rank", ascending: true },
      popular: { column: "popularity_score", ascending: false },
      newest: { column: "release_date", ascending: false },
      downloads: { column: "hf_downloads", ascending: false },
      quality: { column: "quality_score", ascending: false },
    };

    const sortConfig = sortMap[sort] || sortMap.rank;
    query = query.order(sortConfig.column, {
      ascending: sortConfig.ascending,
      nullsFirst: false,
    });

    if (catalogView) {
      const offset = (page - 1) * limit;
      const { data, count, error, status } = await query.order("id", { ascending: true }).range(offset, offset + limit - 1);
      if (error) return modelQueryError(error, status, readSignal);
      return NextResponse.json({
        data: (data ?? []).map((model) => ({ ...model, fts: undefined })),
        total: count ?? 0, page, limit, totalPages: Math.ceil((count ?? 0) / limit),
        view: "catalog",
        coverage: "Active catalog records, including variants and models with incomplete data. Missing scores are not zero scores.",
        access: { plan: pw.planSlug, quotaRemaining: pw.quotaRemaining, quotaLimit: pw.quotaLimit },
      }, { headers: { "Cache-Control": "private, no-store", Vary: "Authorization, Cookie" } });
    }

    query = query.range(0, 1999);

    const { data, error, status } = await query;

    if (error) {
      return modelQueryError(error, status, readSignal);
    }

    const filteredData = preferDefaultPublicSurfaceReady(
      data ?? [],
      search ? Math.min(limit, 3) : Math.min(limit, 5)
    );
    const uniqueModels = dedupePublicModelFamilies(filteredData);
    const total = uniqueModels.length;
    const pagedCandidateModels = uniqueModels.slice((page - 1) * limit, page * limit);
    const pagedModelIds = pagedCandidateModels.map((model) => String(model.id));
    const { data: pagedModelDetails, error: pagedModelDetailsError, status: pagedModelDetailsStatus } =
      pagedModelIds.length > 0
        ? await supabase
            .from("models")
            .select("*, rankings(*), model_pricing(*)")
            .in("id", pagedModelIds)
        : { data: [], error: null, status: 200 };

    if (pagedModelDetailsError) {
      return modelQueryError(pagedModelDetailsError, pagedModelDetailsStatus, readSignal);
    }

    const pagedModelDetailsById = new Map(
      (pagedModelDetails ?? []).map((model) => [String(model.id), model])
    );
    const pagedModels = pagedCandidateModels.flatMap((candidate) => {
      const details = pagedModelDetailsById.get(String(candidate.id));
      return details ? [details] : [];
    });
    const benchmarkTracking = await buildBenchmarkTrackingSummaryMap(
      supabase as never,
      pagedModels.map((model) => ({
        id: String(model.id),
        slug: String(model.slug),
        provider: String(model.provider),
        category:
          typeof model.category === "string" || model.category === null
            ? model.category
            : null,
      }))
    );

    return NextResponse.json({
      data: pagedModels.map((model) => ({
        ...model,
        fts: undefined,
        benchmark_tracking: readSignal.aborted ? null : benchmarkTracking.get(String(model.id)) ?? null,
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    if (signal?.aborted) return catalogUnavailable();
    return handleApiError(err, "api/models");
  }
}
