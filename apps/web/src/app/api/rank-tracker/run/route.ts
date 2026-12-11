import { postMissingLocations } from "@/lib/engine/rank-followups";
import { NextResponse } from "next/server";
import {
  collectSerpResults,
  dataForSeoConfigured,
  getWatchedDomains,
  postSerpTasks,
} from "@/lib/engine/serp";
import { getServerClient, getServiceClient } from "@/lib/supabase/server";

export const maxDuration = 300;

// Queue-based run for ONE campaign: the first call posts that campaign's
// unchecked keywords to DataForSEO's task queue (seconds, ~3x cheaper than
// live mode); subsequent calls collect finished results until the queue
// drains. Only the campaign's keywords are ever posted, so checking a
// five-keyword client never pays for the rest of the organisation.
// Collection stays organisation-wide — anything already in flight from
// another campaign is banked too rather than left to the cron.
const PAGE = 1000;

async function fetchAllRows<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error?: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw new Error(`Rank run: ${error.message}`);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) return out;
  }
}

export async function POST(request: Request) {
  const supabase = await getServerClient();
  const user = supabase ? (await supabase.auth.getUser()).data.user : null;
  if (!user) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });

  // The campaign is the unit of work, and it carries its own organisation.
  // Read through the caller's client so RLS does the authorisation: a
  // campaign in an organisation they don't belong to simply isn't returned.
  //
  // Do NOT cross-check against a separately-looked-up "current" org.
  // organisation_users is read with limit(1) and no ordering, so a user in
  // more than one organisation can get a different row here than the page
  // did — which showed up as "campaign not found" on a campaign plainly
  // visible on screen.
  const body = (await request.json().catch(() => ({}))) as { campaignId?: string };
  const campaignId = String(body.campaignId ?? "");
  if (!campaignId) return NextResponse.json({ error: "campaign required" }, { status: 400 });
  const { data: campaign } = await supabase!
    .from("campaigns")
    .select("id, organisation_id")
    .eq("id", campaignId)
    .maybeSingle();
  if (!campaign) return NextResponse.json({ error: "campaign not found" }, { status: 404 });
  const orgId = campaign.organisation_id as string;

  const service = getServiceClient();
  if (!service) return NextResponse.json({ error: "service key missing" }, { status: 500 });
  if (!dataForSeoConfigured()) {
    return NextResponse.json({ error: "DataForSEO credentials are not configured" }, { status: 500 });
  }

  const { data: followup, error: policyError } = await service.from("rank_location_followups")
    .select("result_campaign").eq("result_campaign", campaignId).maybeSingle();
  if (policyError) return NextResponse.json({ error: "Cannot verify this campaign's search-location settings" }, { status: 503 });
  if (followup) {
    const watched = await getWatchedDomains(service, orgId);
    const ids = await fetchAllRows<{ id: string }>((from, to) => service.from("tracked_keywords")
      .select("id").eq("campaign_id", campaignId).order("id").range(from, to));
    await collectSerpResults(service, orgId, watched, 150, new Set(ids.map((k) => k.id)));
    const posted = await postMissingLocations(service, orgId, campaignId);
    const rows = await fetchAllRows<{ serp_checks: { error: string | null }[]; serp_task_queue: { id: string }[] }>(
      (from, to) => service.from("tracked_keywords").select("serp_checks(error),serp_task_queue(id)")
        .eq("campaign_id", campaignId).order("id").range(from, to),
    );
    const checked = rows.filter((row) => row.serp_checks.length > 0).length;
    const processing = rows.filter((row) => row.serp_task_queue.length > 0).length;
    return NextResponse.json({ checked, total: rows.length, processing, posted,
      failed: rows.filter((row) => row.serp_checks.length && row.serp_checks.every((c) => c.error)).length,
      done: posted === 0 && processing === 0,
      notice: `Saved ${checked} alternate-location results · ${processing} in flight.` });
  }

  const today = new Date().toISOString().slice(0, 10);
  const [keywords, checkedToday, queuedToday] = await Promise.all([
    fetchAllRows<{ id: string; keyword: string; location_name: string }>((from, to) =>
      service
        .from("tracked_keywords")
        .select("id, keyword, location_name")
        .eq("campaign_id", campaignId)
        .order("id")
        .range(from, to),
    ),
    fetchAllRows<{ keyword_id: string }>((from, to) =>
      service
        .from("serp_checks")
        .select("keyword_id")
        .eq("organisation_id", orgId)
        .eq("check_date", today)
        .order("keyword_id")
        .range(from, to),
    ),
    fetchAllRows<{ keyword_id: string }>((from, to) =>
      service
        .from("serp_task_queue")
        .select("keyword_id")
        .eq("organisation_id", orgId)
        .order("keyword_id")
        .range(from, to),
    ),
  ]);
  const total = keywords.length;
  if (total === 0) return NextResponse.json({ done: true, checked: 0, total: 0, processing: 0 });

  const excluded = new Set([
    ...checkedToday.map((c) => c.keyword_id),
    ...queuedToday.map((q) => q.keyword_id),
  ]);
  const toPost = keywords.filter((k) => !excluded.has(k.id));
  // Posting is best-effort per call: every poll recomputes what is still
  // unposted and sends the remainder, so an interrupted batch resumes on
  // the next poll instead of killing the run with a bodyless 500.
  let posted = 0;
  let postError: string | null = null;
  if (toPost.length > 0) {
    try {
      posted = await postSerpTasks(service, orgId, toPost);
    } catch (e) {
      postError = e instanceof Error ? e.message.slice(0, 200) : "posting failed";
      console.error("rank run: posting interrupted:", postError);
    }
  }

  const mine = new Set(keywords.map((k) => k.id));
  const watched = await getWatchedDomains(service, orgId);
  await collectSerpResults(service, orgId, watched, 150, mine);

  // Progress is this campaign's, not the organisation's: a sweep running for
  // another campaign must not keep this button spinning (or, worse, make it
  // report "done" off someone else's numbers).
  const [checkedNow, stillQueued] = await Promise.all([
    fetchAllRows<{ keyword_id: string; error: string | null }>((from, to) =>
      service
        .from("serp_checks")
        .select("keyword_id, error")
        .eq("organisation_id", orgId)
        .eq("check_date", today)
        .order("keyword_id")
        .range(from, to),
    ),
    fetchAllRows<{ keyword_id: string }>((from, to) =>
      service
        .from("serp_task_queue")
        .select("keyword_id")
        .eq("organisation_id", orgId)
        .order("keyword_id")
        .range(from, to),
    ),
  ]);
  const checkedCount = checkedNow.filter((r) => mine.has(r.keyword_id)).length;
  const processing = stillQueued.filter((r) => mine.has(r.keyword_id)).length;

  return NextResponse.json({
    done: processing === 0 && toPost.length - posted === 0 && checkedCount >= total,
    checked: checkedCount,
    failed: checkedNow.filter((r) => mine.has(r.keyword_id) && r.error).length,
    total,
    posted,
    processing,
    ...(postError ? { warning: `posting interrupted (${postError}) — resuming on the next poll` } : {}),
  });
}
