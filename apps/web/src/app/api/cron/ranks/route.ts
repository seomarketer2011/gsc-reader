import { NextRequest, NextResponse } from "next/server";
import { collectSerpResults, dataForSeoConfigured, getWatchedDomains } from "@/lib/engine/serp";
import { postMissingLocations } from "@/lib/engine/rank-followups";
import { getServiceClient } from "@/lib/supabase/server";

export const maxDuration = 300;

// Collect existing campaign runs and retry temporary provider failures at the
// originally requested location. Only explicitly configured follow-up campaigns post new tasks here.
const PAGE = 1000;

export async function POST(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("x-cron-secret") !== secret) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const service = getServiceClient();
  if (!service) return NextResponse.json({ error: "service key missing" }, { status: 500 });
  if (!dataForSeoConfigured()) return NextResponse.json({ skipped: "DataForSEO not configured" });

  // Only organisations with something actually in flight.
  const orgIds = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data } = await service
      .from("serp_task_queue")
      .select("organisation_id")
      .order("organisation_id")
      .range(from, from + PAGE - 1);
    for (const row of data ?? []) orgIds.add(row.organisation_id as string);
    if (!data || data.length < PAGE) break;
  }
  const { data: settings, error } = await service.from("rank_location_followups")
    .select("result_campaign, campaigns!rank_location_followups_result_campaign_fkey(organisation_id)");
  const destinations = new Map<string, string[]>();
  for (const row of settings ?? []) {
    const dest = row.campaigns as unknown as { organisation_id: string } | null;
    if (!dest) continue;
    const id = dest.organisation_id;
    orgIds.add(id);
    destinations.set(id, [...(destinations.get(id) ?? []), row.result_campaign]);
  }
  if (error) console.error("Loading alternate-location settings:", error.message);

  const summary: Record<string, string> = {};
  for (const orgId of orgIds) {
    try {
      const watched = await getWatchedDomains(service, orgId);
      // Keyword ids enable tag-based orphan recovery during collection.
      const keywordIdRows = await fetchAll<{ id: string }>(service, "tracked_keywords", "id", orgId);
      const { collected, failed, remaining } = await collectSerpResults(
        service,
        orgId,
        watched,
        250,
        new Set(keywordIdRows.map((r) => r.id)),
      );
      // Collect first, including orphaned submissions, before reserving new spend.
      let posted = 0;
      for (const destination of destinations.get(orgId) ?? []) {
        posted += await postMissingLocations(service, orgId, destination);
      }
      if (collected || failed || remaining || posted) {
        summary[orgId.slice(0, 8)] = `collected ${collected}, failed ${failed}, in-flight ${remaining}, alternate locations posted ${posted}`;
      }
    } catch (e) {
      summary[orgId.slice(0, 8)] = `ERROR: ${e instanceof Error ? e.message.slice(0, 150) : "failed"}`;
    }
  }
  // Surfaces in `wrangler tail` so cron behaviour is observable.
  console.log("cron ranks:", JSON.stringify(summary));
  return NextResponse.json({ summary });
}

async function fetchAll<T>(
  service: NonNullable<ReturnType<typeof getServiceClient>>,
  table: string,
  columns: string,
  orgId: string,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data } = await service
      .from(table)
      .select(columns)
      .eq("organisation_id", orgId)
      .order("organisation_id")
      .range(from, from + PAGE - 1);
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE) return out;
  }
}
