// Organic rank checking via DataForSEO Google SERPs (server only; costs
// real money, including one verification page per task). One SERP fetch per
// keyword+location covers EVERY watched domain at once: the top-100 result
// list is matched against all of them, so cost scales with keywords, not
// with the number of sites.

import { SupabaseClient } from "@supabase/supabase-js";
import { dataForSeoConfigured } from "./volumes";

export { dataForSeoConfigured };

export interface TrackedKeyword {
  id: string;
  keyword: string;
  location_name: string;
}

/** Below this many organic results a SERP is considered degenerate — some
 * postcode-district geo-targets make Google return a thin, filtered SERP
 * (Facebook/directory-dominated) that hides watched sites a town-level
 * SERP shows. Collection re-checks such keywords from the town. */
export const THIN_SERP_THRESHOLD = 50;

export interface WatchedDomain {
  domain: string; // normalised: lowercase, no protocol/www/path
  siteId: string | null; // sites.id when GSC-connected
}

export interface TopResult {
  position: number;
  domain: string;
  url: string;
  title: string;
}

/** "https://www.Example.co.uk/page" -> "example.co.uk" */
export function normaliseDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    .split("?")[0];
}

export interface UkLocationIndex {
  /** lowercased full location_name -> the canonical spelling */
  byName: Map<string, string>;
  /** lowercased first segment ("bickley") -> canonical full names */
  byTown: Map<string, string[]>;
}

/**
 * Every location DataForSEO will accept for a UK Google search, indexed by
 * full name ("Bickley,England,United Kingdom") and by first segment.
 *
 * This matters more than it looks: DataForSEO matches location_name
 * EXACTLY. A name it doesn't know fails the check outright, and a name it
 * knows but that means somewhere else (there are two Richmonds) silently
 * returns the wrong town's SERP. Resolving against this list before a
 * keyword is ever stored is what keeps "where was this searched from?"
 * answerable. The lookup is free. Returns null when it fails, so callers
 * can carry on without validation rather than block an import.
 */
export async function fetchUkLocations(): Promise<UkLocationIndex | null> {
  try {
    const auth = Buffer.from(
      `${process.env.DATAFORSEO_LOGIN}:${process.env.DATAFORSEO_PASSWORD}`,
    ).toString("base64");
    const res = await fetch("https://api.dataforseo.com/v3/serp/google/locations/GB", {
      headers: { Authorization: `Basic ${auth}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const byName = new Map<string, string>();
    const byTown = new Map<string, string[]>();
    for (const l of data.tasks?.[0]?.result ?? []) {
      const name = typeof l.location_name === "string" ? l.location_name.trim() : "";
      if (!name) continue;
      byName.set(name.toLowerCase(), name);
      const town = name.split(",")[0].trim().toLowerCase();
      const list = byTown.get(town);
      if (list) list.push(name);
      else byTown.set(town, [name]);
    }
    return byName.size > 0 ? { byName, byTown } : null;
  } catch {
    return null;
  }
}

export interface ResolvedLocation {
  /** What to store and send to DataForSEO — canonical when resolved. */
  name: string;
  /** true = a real DataForSEO location, false = it will fail, null = unchecked. */
  valid: boolean | null;
  /** Populated when the name matched several places, so the UI can offer them. */
  alternatives: string[];
}

/**
 * Turns what somebody typed ("Bickley", "BR1", "Bromley,England,United
 * Kingdom") into a location_name DataForSEO accepts. An exact match wins; a
 * place named without its region resolves when it is unambiguous in the UK;
 * anything matching several places is reported as ambiguous rather than
 * guessed at, because guessing means searching from the wrong town.
 */
export function resolveLocation(
  index: UkLocationIndex | null,
  wanted: string,
): ResolvedLocation {
  const raw = wanted.trim();
  if (!index) return { name: raw, valid: null, alternatives: [] };
  if (!raw) return { name: raw, valid: false, alternatives: [] };

  const exact = index.byName.get(raw.toLowerCase());
  if (exact) return { name: exact, valid: true, alternatives: [] };

  // No region, or the wrong one. Boroughs and cities are listed under their
  // formal names only ("London Borough of Lewisham"), so try those spellings
  // — but only after the plain name, and never when the plain name already
  // matched several places.
  const town = raw.split(",")[0].trim().toLowerCase();
  const formal = [
    "london borough of",
    "royal borough of",
    "metropolitan borough of",
    "borough of",
    "city of",
  ];
  for (const key of [town, ...formal.map((p) => `${p} ${town}`)]) {
    const matches = index.byTown.get(key) ?? [];
    if (matches.length === 1) return { name: matches[0], valid: true, alternatives: [] };
    if (matches.length > 1) return { name: raw, valid: false, alternatives: matches.slice(0, 6) };
  }
  return { name: raw, valid: false, alternatives: [] };
}

// ── Outcode lookup (postcodes.io) + best-effort town resolution ────────────

interface OutcodeInfo {
  adminDistricts: string[];
  region: string | null;
}

const outcodeCache = new Map<string, OutcodeInfo | null>();

/** Council area(s) and region for a postcode district ("SE19" -> Croydon…),
 * from postcodes.io (free, no key). Cached per instance; null on failure. */
async function lookupOutcode(outcode: string): Promise<OutcodeInfo | null> {
  const key = outcode.trim().toUpperCase();
  if (outcodeCache.has(key)) return outcodeCache.get(key)!;
  let info: OutcodeInfo | null = null;
  try {
    const res = await fetch(`https://api.postcodes.io/outcodes/${encodeURIComponent(key)}`);
    if (res.ok) {
      const data = (await res.json()) as {
        result?: { admin_district?: (string | null)[]; region?: (string | null)[] | string | null };
      };
      const r = data.result;
      if (r) {
        const region = Array.isArray(r.region) ? r.region.find(Boolean) ?? null : (r.region ?? null);
        info = {
          adminDistricts: (r.admin_district ?? []).filter((d): d is string => Boolean(d)),
          region,
        };
      }
    }
  } catch {
    // network failure — resolution just falls back to the plain-name path
  }
  outcodeCache.set(key, info);
  return info;
}

const placeCache = new Map<string, string[]>();

/** The borough/council the TOWN itself belongs to, from the OS place
 * records (postcodes.io /places) — more accurate than the district's
 * first-listed council when a district straddles several (SE19 touches
 * four; Upper Norwood is Croydon's). `hints` (the outcode's councils and
 * region) narrow same-named places. Cached per instance. */
async function lookupPlaceBoroughs(town: string, hints: string[]): Promise<string[]> {
  const key = `${town.toLowerCase()}|${hints.join("|")}`;
  if (placeCache.has(key)) return placeCache.get(key)!;
  let out: string[] = [];
  try {
    const res = await fetch(`https://api.postcodes.io/places?q=${encodeURIComponent(town)}&limit=10`);
    if (res.ok) {
      const data = (await res.json()) as {
        result?: { name_1?: string; county_unitary?: string | null; district_borough?: string | null; region?: string | null }[];
      };
      const exact = (data.result ?? []).filter(
        (p) => (p.name_1 ?? "").toLowerCase() === town.toLowerCase(),
      );
      const hinted = hints.length
        ? exact.filter((p) =>
            [p.county_unitary, p.district_borough, p.region]
              .filter((v): v is string => Boolean(v))
              .some((v) => hints.some((h) => v.toLowerCase().includes(h) || h.includes(v.toLowerCase()))),
          )
        : exact;
      // With hints, a place that matches NONE of them is the wrong place
      // entirely (the only "Bankside" on record is in Falkirk) — better no
      // candidate at all, so callers fall back to the postcode's own
      // councils, than a confident answer from the wrong end of the country.
      out = [
        ...new Set(
          (hints.length ? hinted : exact).flatMap((p) =>
            [p.district_borough, p.county_unitary].filter((v): v is string => Boolean(v)),
          ),
        ),
      ];
    }
  } catch {
    // place lookup is best-effort; callers fall through to outcode councils
  }
  placeCache.set(key, out);
  return out;
}

/** Metropolitan/ceremonial counties the OS place records report as a town's
 * county. They resolve in the geo catalogue (e.g. "Greater London") but are
 * region-sized — never the borough-level vantage callers are asking for. */
const REGION_COUNTIES = new Set([
  "greater london",
  "greater manchester",
  "west midlands",
  "merseyside",
  "west yorkshire",
  "south yorkshire",
  "tyne and wear",
]);

/** Resolves a council/borough NAME to its canonical catalogue entry. Plain
 * names often collide ("Bromley" is also a hamlet) and resolveLocation
 * deliberately refuses ambiguous plain names, so the formal spellings the
 * catalogue actually lists ("London Borough of Bromley") are tried too.
 * Region-sized counties are refused outright. */
function resolveCouncil(index: UkLocationIndex | null, name: string): string | null {
  const n = name.trim();
  if (!n || REGION_COUNTIES.has(n.toLowerCase())) return null;
  const forms = [
    n,
    `London Borough of ${n}`,
    `Royal Borough of ${n}`,
    `City of ${n}`,
    ...(n.includes(" and ") ? n.split(" and ").map((s) => s.trim()) : []),
  ];
  for (const f of forms) {
    const r = resolveLocation(index, f);
    if (r.valid) return r.name;
  }
  return null;
}

/**
 * Resolves a town to the most realistic geo-target available, using the
 * domain's postcode district to break ties and to stand in for towns the
 * location list doesn't know:
 *   1. the town itself (borough forms resolve automatically);
 *   2. an AMBIGUOUS town: the alternative whose region matches the
 *      district's council/region (Richmond + TW9 -> the Greater London one);
 *   3. an UNLISTED town: the borough the town's own place record names
 *      (Upper Norwood -> Croydon), then the district's councils in order.
 * Returns null when nothing resolves — callers keep the district.
 */
export async function resolveTownForDistrict(
  index: UkLocationIndex | null,
  town: string,
  outcode: string | null,
): Promise<string | null> {
  const first = resolveLocation(index, town);
  if (first.valid) return first.name;
  const info = outcode ? await lookupOutcode(outcode) : null;
  const hints = info
    ? [...info.adminDistricts, info.region ?? ""].filter(Boolean).map((h) => h.toLowerCase())
    : [];
  if (first.alternatives.length > 0 && hints.length > 0) {
    const matches = first.alternatives.filter((alt) => {
      const rest = alt.toLowerCase().split(",").slice(1).join(",");
      return hints.some((h) => rest.includes(h));
    });
    if (matches.length === 1) return matches[0];
  }
  for (const borough of await lookupPlaceBoroughs(town, hints)) {
    const r = resolveCouncil(index, borough);
    if (r) return r;
  }
  if (info) {
    for (const council of info.adminDistricts) {
      const r = resolveCouncil(index, council);
      if (r) return r;
    }
  }
  return null;
}

/**
 * Resolves a location to its BOROUGH/council geo-target: the town's own
 * borough from the OS place records first (accurate when a district
 * straddles several councils), then the district's councils in order.
 * Borough targets are the reliability sweet spot — big, high-confidence
 * geo-targets Google always serves a full SERP for, and a fixed vantage
 * that never shifts between runs the way per-town fallbacks can.
 * Returns the canonical DataForSEO name, or null when nothing resolves.
 */
export async function resolveBoroughForLocation(
  index: UkLocationIndex | null,
  town: string | null,
  outcode: string | null,
): Promise<string | null> {
  const info = outcode ? await lookupOutcode(outcode) : null;
  const hints = info
    ? [...info.adminDistricts, info.region ?? ""].filter(Boolean).map((h) => h.toLowerCase())
    : [];
  const candidates: string[] = [];
  if (town) candidates.push(...(await lookupPlaceBoroughs(town, hints)));
  if (info) candidates.push(...info.adminDistricts);
  for (const cand of candidates) {
    const r = resolveCouncil(index, cand);
    if (r) return r;
  }
  return null;
}

interface SerpItem {
  type: string;
  rank_group: number;
  domain?: string;
  url?: string;
  title?: string;
}

// DataForSEO compares the first page against Google Web and restores
// affected organic results before returning the SERP.
function organicTask(keyword: string, locationName: string) {
  return {
    keyword,
    location_name: locationName,
    language_name: "English",
    depth: 100,
    device: "mobile",
    os: "android",
    resolve_poisoned_results: true,
  };
}

function organicItems(result: unknown): SerpItem[] {
  const items: unknown = Array.isArray(result) ? result[0]?.items : null;
  if (!Array.isArray(items) || !items.length) {
    throw new Error("DataForSEO returned no SERP items");
  }
  const organic: SerpItem[] = [];
  for (const item of items) {
    if (typeof item?.type !== "string") throw new Error("Invalid DataForSEO result type");
    if (item.type !== "organic") continue;
    if (typeof item.domain !== "string" || !item.domain.trim() ||
        !Number.isInteger(item.rank_group) || item.rank_group < 1) {
      throw new Error("Invalid DataForSEO organic result");
    }
    if (item.rank_group <= 100) organic.push(item);
  }
  return organic.sort((a, b) => a.rank_group - b.rank_group);
}

/** Transient DataForSEO hiccups (40100-range "internal SE error", 50000+
 * internal errors, HTTP 5xx, network drops) are retried with backoff —
 * they usually succeed on the next attempt and failed tasks aren't charged.
 * Permanent errors (bad location name, auth) throw immediately. */
async function fetchSerp(keyword: string, locationName: string): Promise<SerpItem[]> {
  const auth = Buffer.from(
    `${process.env.DATAFORSEO_LOGIN}:${process.env.DATAFORSEO_PASSWORD}`,
  ).toString("base64");
  let lastTransient: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500 * attempt));
    let res: Response;
    try {
      res = await fetch("https://api.dataforseo.com/v3/serp/google/organic/live/regular", {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
        body: JSON.stringify([organicTask(keyword, locationName)]),
      });
    } catch (e) {
      lastTransient = e instanceof Error ? e : new Error("network error");
      continue;
    }
    if (!res.ok) {
      const error = new Error(`DataForSEO HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      if (res.status >= 500) {
        lastTransient = error;
        continue;
      }
      throw error;
    }
    const data = await res.json();
    const task = data.tasks?.[0];
    if (task?.status_code !== 20000) {
      const code = Number(task?.status_code ?? 0);
      const error = new Error(`DataForSEO task ${code}: ${task?.status_message}`);
      if ((code >= 40100 && code < 40200) || code >= 50000) {
        lastTransient = error;
        continue;
      }
      throw error;
    }
    return organicItems(task.result);
  }
  throw lastTransient ?? new Error("SERP fetch failed");
}

async function recordCheckError(
  service: SupabaseClient,
  orgId: string,
  keywordId: string,
  error: string,
): Promise<void> {
  await service
    .from("serp_checks")
    .upsert(
      { organisation_id: orgId, keyword_id: keywordId, error: error.slice(0, 300), top_results: [] },
      { onConflict: "keyword_id,check_date" },
    );
}

/** Stores one keyword's SERP: a serp_checks row (top-10 context) plus one
 * serp_rankings row per watched domain in the organic top 100 (best position
 * wins if a domain appears more than once). */
async function storeSerpResult(
  service: SupabaseClient,
  orgId: string,
  keywordId: string,
  locationName: string,
  organic: SerpItem[],
  watched: WatchedDomain[],
): Promise<number> {
  const topResults: TopResult[] = organic.slice(0, 10).map((i) => ({
    position: i.rank_group,
    domain: normaliseDomain(i.domain!),
    url: i.url ?? "",
    title: i.title ?? "",
  }));

  const byDomain = new Map(watched.map((w) => [w.domain, w]));
  const best = new Map<string, { position: number; url: string; siteId: string | null }>();
  for (const item of organic) {
    const domain = normaliseDomain(item.domain!);
    const watch = byDomain.get(domain);
    if (!watch) continue;
    const existing = best.get(domain);
    if (!existing || item.rank_group < existing.position) {
      best.set(domain, { position: item.rank_group, url: item.url ?? "", siteId: watch.siteId });
    }
  }

  const checkRow: Record<string, unknown> = {
    organisation_id: orgId,
    keyword_id: keywordId,
    error: null,
    organic_count: organic.length,
    search_location: locationName || null,
    top_results: topResults,
  };
  let { error } = await service
    .from("serp_checks")
    .upsert(checkRow, { onConflict: "keyword_id,check_date" });
  if (error && /organic_count|search_location/.test(error.message)) {
    const { organic_count: _oc, search_location: _sl, ...stripped } = checkRow;
    ({ error } = await service.from("serp_checks").upsert(stripped, { onConflict: "keyword_id,check_date" }));
  }
  if (error) console.error("serp store: checks upsert failed:", error.message);
  // Replace today's rankings for this keyword so re-runs stay consistent.
  await service
    .from("serp_rankings")
    .delete()
    .eq("keyword_id", keywordId)
    .eq("check_date", new Date().toISOString().slice(0, 10));
  if (best.size > 0) {
    await service.from("serp_rankings").insert(
      [...best.entries()].map(([domain, r]) => ({
        organisation_id: orgId,
        keyword_id: keywordId,
        domain,
        site_id: r.siteId,
        position: r.position,
        url: r.url,
      })),
    );
  }
  return best.size;
}

/** Live-mode check (premium endpoint). Kept as a fallback; the button and
 * cron use the ~3x cheaper task queue below. */
export async function checkKeyword(
  service: SupabaseClient,
  orgId: string,
  keyword: TrackedKeyword,
  watched: WatchedDomain[],
): Promise<{ ranked: number; error: string | null }> {
  let items: SerpItem[];
  try {
    items = await fetchSerp(keyword.keyword, keyword.location_name);
  } catch (e) {
    const error = e instanceof Error ? e.message.slice(0, 300) : "SERP fetch failed";
    await recordCheckError(service, orgId, keyword.id, error);
    return { ranked: 0, error };
  }
  const ranked = await storeSerpResult(service, orgId, keyword.id, keyword.location_name, items, watched);
  return { ranked, error: null };
}

// ── Standard task queue (post now, collect minutes later — ~3x cheaper) ───

const TASK_POST_BATCH = 100; // endpoint max per request
const QUEUE_PAGE = 1000;

function dfsAuth(): string {
  return Buffer.from(
    `${process.env.DATAFORSEO_LOGIN}:${process.env.DATAFORSEO_PASSWORD}`,
  ).toString("base64");
}

/** Posts SERP tasks for the given keywords and records them in
 * serp_task_queue. Returns how many were accepted. */
export async function postSerpTasks(
  service: SupabaseClient,
  orgId: string,
  keywords: TrackedKeyword[],
): Promise<number> {
  let posted = 0;
  for (let i = 0; i < keywords.length; i += TASK_POST_BATCH) {
    const batch = keywords.slice(i, i + TASK_POST_BATCH);
    // Transient endpoint failures retry with backoff — a single hiccup must
    // not kill a 2,000-keyword run halfway through posting.
    let data: { tasks?: { status_code?: number; status_message?: string; id?: string; data?: { tag?: string } }[] } | null = null;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 3 && !data; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1500 * attempt));
      try {
        const res = await fetch("https://api.dataforseo.com/v3/serp/google/organic/task_post", {
          method: "POST",
          headers: { Authorization: `Basic ${dfsAuth()}`, "Content-Type": "application/json" },
          body: JSON.stringify(
            batch.map((k) => ({
              ...organicTask(k.keyword, k.location_name),
              priority: 1,
              tag: k.id,
            })),
          ),
        });
        if (!res.ok) {
          lastError = new Error(`DataForSEO task_post HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
          if (res.status === 429 || res.status >= 500) continue; // transient
          throw lastError; // permanent (auth, bad request)
        }
        data = await res.json();
      } catch (e) {
        if (e === lastError) throw e;
        lastError = e instanceof Error ? e : new Error("task_post network failure");
      }
    }
    if (!data) throw lastError ?? new Error("DataForSEO task_post failed");
    const rows: { organisation_id: string; keyword_id: string; task_id: string }[] = [];
    for (const t of data.tasks ?? []) {
      const keywordId = t.data?.tag as string | undefined;
      if (!keywordId) continue;
      if (t.status_code === 20100 && t.id) {
        rows.push({ organisation_id: orgId, keyword_id: keywordId, task_id: t.id as string });
      } else {
        await recordCheckError(service, orgId, keywordId, `task_post ${t.status_code}: ${t.status_message}`);
      }
    }
    if (rows.length > 0) {
      const { error } = await service
        .from("serp_task_queue")
        .upsert(rows, { onConflict: "keyword_id,check_date" });
      // A failed queue write orphans the tasks at DataForSEO — collection
      // recovers them by tag, but log it loudly.
      if (error) console.error("serp post: queue upsert failed:", error.message);
      posted += rows.length;
    }
  }
  return posted;
}

interface QueueRow {
  id: string;
  keyword_id: string;
  task_id: string;
  posted_at: string;
}

/**
 * Collects finished tasks for one organisation: asks DataForSEO which tasks
 * are ready, fetches those results, stores them, and clears the queue rows.
 * Rows older than 20 minutes are polled directly (covers tasks whose "ready"
 * notification was consumed by an earlier crashed run); rows older than 24h
 * are expired.
 *
 * `keywordIds` enables ORPHAN RECOVERY: every task is posted with the
 * keyword id as its tag, so finished tasks whose queue row was lost (e.g. a
 * failed queue write) are still claimed and stored. Returns progress counts.
 */
export async function collectSerpResults(
  service: SupabaseClient,
  orgId: string,
  watched: WatchedDomain[],
  maxTasks = 40,
  keywordIds?: Set<string>,
): Promise<{ collected: number; failed: number; remaining: number }> {
  const queue: QueueRow[] = [];
  for (let from = 0; ; from += QUEUE_PAGE) {
    const { data } = await service
      .from("serp_task_queue")
      .select("id, keyword_id, task_id, posted_at")
      .eq("organisation_id", orgId)
      .order("posted_at")
      .range(from, from + QUEUE_PAGE - 1);
    queue.push(...((data ?? []) as QueueRow[]));
    if (!data || data.length < QUEUE_PAGE) break;
  }
  if (queue.length === 0 && !keywordIds?.size) return { collected: 0, failed: 0, remaining: 0 };
  const byTaskId = new Map(queue.map((q) => [q.task_id, q]));

  // Which of our tasks are ready? Includes orphans recognised by tag.
  const readyRes = await fetch("https://api.dataforseo.com/v3/serp/google/organic/tasks_ready", {
    headers: { Authorization: `Basic ${dfsAuth()}` },
  });
  const readyIds: string[] = [];
  const nowIso = new Date().toISOString();
  if (readyRes.ok) {
    const readyData = await readyRes.json();
    for (const r of readyData.tasks?.[0]?.result ?? []) {
      const id = r.id as string | undefined;
      if (!id) continue;
      if (byTaskId.has(id)) {
        readyIds.push(id);
      } else if (r.tag && keywordIds?.has(r.tag as string)) {
        // Orphan: finished task tagged with one of our keywords but no queue
        // row — synthesise one in memory so it's collected and stored.
        byTaskId.set(id, { id: "", keyword_id: r.tag as string, task_id: id, posted_at: nowIso });
        readyIds.push(id);
      }
    }
  }
  // Stale rows: poll directly in case their "ready" entry was already consumed.
  const now = Date.now();
  const readySet = new Set(readyIds);
  const stale = queue.filter(
    (q) => !readySet.has(q.task_id) && now - new Date(q.posted_at).getTime() > 20 * 60000,
  );
  const toFetch = [...readyIds, ...stale.map((s) => s.task_id)].slice(0, maxTasks);

  // Fetch results in parallel, then write everything in a handful of BATCHED
  // database calls — this is what lets one pass swallow hundreds of results
  // without hitting Worker subrequest limits.
  const successes: { row: QueueRow; items: SerpItem[]; postedLocation: string }[] = [];
  const failures: { row: QueueRow; message: string }[] = [];
  const PARALLEL = 10;
  for (let i = 0; i < toFetch.length; i += PARALLEL) {
    await Promise.all(
      toFetch.slice(i, i + PARALLEL).map(async (taskId) => {
        const row = byTaskId.get(taskId)!;
        const res = await fetch(
          `https://api.dataforseo.com/v3/serp/google/organic/task_get/regular/${taskId}`,
          { headers: { Authorization: `Basic ${dfsAuth()}` } },
        );
        if (!res.ok) return; // transient — try again next collect
        const data = await res.json();
        const task = data.tasks?.[0];
        const code = Number(task?.status_code ?? 0);
        if (code === 20000) {
          let items: SerpItem[];
          try {
            items = organicItems(task.result);
          } catch (error) {
            failures.push({ row, message: error instanceof Error ? error.message : "Invalid SERP" });
            return;
          }
          successes.push({
            row,
            items,
            // Where this SERP was fetched from — differs from the keyword's
            // stored location when this task was a thin-SERP fallback.
            postedLocation: typeof task.data?.location_name === "string" ? task.data.location_name : "",
          });
        } else if (code === 20100 || code === 40601 || code === 40602 || code === 40603) {
          // Still queued/processing (or briefly unfindable) — expire after 24h.
          if (now - new Date(row.posted_at).getTime() > 24 * 3600000) {
            failures.push({ row, message: `task expired (${code}: ${task?.status_message})` });
          }
        } else {
          failures.push({ row, message: `DataForSEO task ${code}: ${task?.status_message}` });
        }
      }),
    );
  }

  // One result per keyword (a double-posted keyword yields two tasks with
  // the same tag; the extra queue rows are still cleaned up below).
  const seenKeyword = new Set<string>();
  const uniqueSuccesses = successes.filter(
    (s) => !seenKeyword.has(s.row.keyword_id) && (seenKeyword.add(s.row.keyword_id), true),
  );
  const uniqueFailures = failures.filter(
    (f) => !seenKeyword.has(f.row.keyword_id) && (seenKeyword.add(f.row.keyword_id), true),
  );

  // ── Thin-SERP fallback ──────────────────────────────────────────────
  // A degenerate district SERP (a fraction of the requested depth) hides
  // watched sites that a town-level SERP shows. When a keyword's OWN
  // location produced a thin SERP and its district maps to a town that
  // DataForSEO knows, the keyword is re-posted from the town; that result
  // replaces this one through the same-day upsert. A fallback result is
  // never itself re-posted (its posted location differs from the stored
  // one), so a keyword costs at most one extra check per day.
  const fallbackKeywords = new Set<string>();
  // Keyword rows for everything collected — the thin-SERP fallback needs
  // them, and so does persisting a healthy fallback location below.
  const kwById = new Map<string, TrackedKeyword>();
  try {
    const allIds = uniqueSuccesses.map((s) => s.row.keyword_id);
    for (let i = 0; i < allIds.length; i += 100) {
      const { data } = await service
        .from("tracked_keywords")
        .select("id, keyword, location_name")
        .in("id", allIds.slice(i, i + 100));
      for (const k of (data ?? []) as TrackedKeyword[]) kwById.set(k.id, k);
    }
  } catch (e) {
    console.error("serp collect: keyword rows load failed:", e instanceof Error ? e.message : e);
  }
  const thinPrimary = uniqueSuccesses.filter((s) => s.items.length < THIN_SERP_THRESHOLD);
  if (thinPrimary.length > 0 && kwById.size > 0) {
    try {
      // District -> every campaign town that shares it. A keyword on a
      // SHARED district still falls back when its own town is readable from
      // the keyword text ("locksmith plaistow" on BR1 -> Plaistow); only
      // keywords naming no town (or several) keep the district result.
      const townsByDistrict = new Map<string, string[]>();
      for (let from = 0; ; from += QUEUE_PAGE) {
        const { data } = await service
          .from("tracked_domains")
          .select("location, serp_location")
          .eq("organisation_id", orgId)
          .order("id")
          .range(from, from + QUEUE_PAGE - 1);
        for (const d of (data ?? []) as { location: string | null; serp_location: string | null }[]) {
          const pc = d.serp_location?.split(",")[0].trim().toLowerCase();
          const town = d.location?.trim();
          if (!pc || !town || !/^[a-z]{1,2}\d{1,2}[a-z]?$/.test(pc)) continue;
          const list = townsByDistrict.get(pc) ?? [];
          if (!list.some((t) => t.toLowerCase() === town.toLowerCase())) list.push(town);
          townsByDistrict.set(pc, list);
        }
        if (!data || data.length < QUEUE_PAGE) break;
      }
      const locations = await fetchUkLocations();
      const toFallback: TrackedKeyword[] = [];
      for (const s of thinPrimary) {
        const kw = kwById.get(s.row.keyword_id);
        if (!kw) continue;
        if (s.postedLocation && s.postedLocation !== kw.location_name) continue; // already the fallback
        const district = kw.location_name.split(",")[0].trim().toLowerCase();
        if (!/^[a-z]{1,2}\d{1,2}[a-z]?$/.test(district)) continue; // not a district checkpoint
        const towns = townsByDistrict.get(district) ?? [];
        let town: string | null = towns.length === 1 ? towns[0] : null;
        if (!town && towns.length > 1) {
          const text = kw.keyword.toLowerCase();
          const matches = towns.filter((t) => text.includes(t.toLowerCase()));
          if (matches.length === 1) town = matches[0];
        }
        if (!town) continue;
        const name = await resolveTownForDistrict(locations, town, district);
        if (!name || name === kw.location_name) continue;
        toFallback.push({ id: kw.id, keyword: kw.keyword, location_name: name });
      }
      if (toFallback.length > 0) {
        await postSerpTasks(service, orgId, toFallback);
        for (const k of toFallback) fallbackKeywords.add(k.id);
        console.log(`serp collect: thin SERPs — re-posted ${toFallback.length} keyword(s) from town-level locations`);
      }
    } catch (e) {
      // The thin result is stored either way; the fallback is best-effort.
      console.error("serp collect: thin-SERP fallback failed:", e instanceof Error ? e.message : e);
    }
  }

  const byDomain = new Map(watched.map((w) => [w.domain, w]));
  const today = new Date().toISOString().slice(0, 10);
  const checkRows: Record<string, unknown>[] = [];
  const rankingRows: Record<string, unknown>[] = [];
  for (const { row, items: organic, postedLocation } of uniqueSuccesses) {
    checkRows.push({
      organisation_id: orgId,
      keyword_id: row.keyword_id,
      error: null,
      organic_count: organic.length,
      search_location: postedLocation || null,
      top_results: organic.slice(0, 10).map((i) => ({
        position: i.rank_group,
        domain: normaliseDomain(i.domain!),
        url: i.url ?? "",
        title: i.title ?? "",
      })),
    });
    const best = new Map<string, { position: number; url: string; siteId: string | null }>();
    for (const item of organic) {
      const domain = normaliseDomain(item.domain!);
      const watch = byDomain.get(domain);
      if (!watch) continue;
      const existing = best.get(domain);
      if (!existing || item.rank_group < existing.position) {
        best.set(domain, { position: item.rank_group, url: item.url ?? "", siteId: watch.siteId });
      }
    }
    for (const [domain, r] of best) {
      rankingRows.push({
        organisation_id: orgId,
        keyword_id: row.keyword_id,
        domain,
        site_id: r.siteId,
        position: r.position,
        url: r.url,
      });
    }
  }
  for (const { row, message } of uniqueFailures) {
    checkRows.push({
      organisation_id: orgId,
      keyword_id: row.keyword_id,
      error: message.slice(0, 300),
      organic_count: null,
      search_location: null,
      top_results: [],
    });
  }

  // If a checks write fails, keep those queue rows so the results are
  // re-fetched next pass instead of being lost between the two writes.
  const CHUNK = 100; // keep .in() URLs and payloads comfortable

  // Append-only flux log (serp_check_attempts migration). serp_checks is
  // unique per keyword/day, so a same-day re-check OVERWRITES the previous
  // observation — and Google has been seen serving a #1 and a not-in-top-100
  // SERP for the same request minutes apart. This keeps every roll of that
  // dice. Best-effort: a missing table or failed insert never affects
  // collection.
  {
    const rankedByKw = new Map<string, { d: string; p: number }[]>();
    for (const r of rankingRows) {
      const id = r.keyword_id as string;
      const list = rankedByKw.get(id) ?? [];
      if (list.length < 30) list.push({ d: r.domain as string, p: r.position as number });
      rankedByKw.set(id, list);
    }
    const attemptRows = uniqueSuccesses.map((s) => ({
      organisation_id: orgId,
      keyword_id: s.row.keyword_id,
      posted_location: s.postedLocation || null,
      device: "mobile",
      organic_count: s.items.length,
      rankings_count: rankedByKw.get(s.row.keyword_id)?.length ?? 0,
      rankings: rankedByKw.get(s.row.keyword_id) ?? [],
      task_id: s.row.task_id,
    }));
    for (let i = 0; i < attemptRows.length; i += CHUNK) {
      // Unique on task_id: a collection retry (queue rows kept after a
      // failed write) re-collects the same task, and must not double-log it.
      const { error: attErr } = await service
        .from("serp_check_attempts")
        .upsert(attemptRows.slice(i, i + CHUNK), { onConflict: "task_id", ignoreDuplicates: true });
      if (attErr) {
        console.error("serp collect: attempts log skipped:", attErr.message);
        break;
      }
    }
  }
  const unwritten = new Set<string>();
  for (let i = 0; i < checkRows.length; i += CHUNK) {
    const slice = checkRows.slice(i, i + CHUNK);
    let { error } = await service
      .from("serp_checks")
      .upsert(slice, { onConflict: "keyword_id,check_date" });
    if (error && /organic_count|search_location/.test(error.message)) {
      // serp_check_quality migration not applied yet — store the checks
      // without the quality fields rather than dropping the results.
      console.error("serp collect: serp_check_quality columns missing — apply the migration; storing without them");
      const stripped = slice.map((r) => {
        const { organic_count: _oc, search_location: _sl, ...rest } = r;
        return rest;
      });
      ({ error } = await service.from("serp_checks").upsert(stripped, { onConflict: "keyword_id,check_date" }));
    }
    if (error) {
      console.error("serp collect: checks upsert failed:", error.message);
      for (const r of slice) unwritten.add(r.keyword_id as string);
    }
  }
  const successIds = uniqueSuccesses
    .map((s) => s.row.keyword_id)
    .filter((id) => !unwritten.has(id));
  for (let i = 0; i < successIds.length; i += CHUNK) {
    await service
      .from("serp_rankings")
      .delete()
      .in("keyword_id", successIds.slice(i, i + CHUNK))
      .eq("check_date", today);
  }
  const writableRankings = rankingRows.filter((r) => !unwritten.has(r.keyword_id as string));
  const rankingsFailed = new Set<string>();
  for (let i = 0; i < writableRankings.length; i += CHUNK) {
    const slice = writableRankings.slice(i, i + CHUNK);
    const { error } = await service.from("serp_rankings").insert(slice);
    if (error) {
      console.error("serp collect: rankings insert failed:", error.message);
      for (const r of slice) rankingsFailed.add(r.keyword_id as string);
    }
  }
  // A check whose rankings failed to write reads as "nothing ranks" — worse
  // than no check at all, and it blocks a re-run for the rest of the day.
  // Undo those checks and keep their queue rows so next pass redoes them.
  if (rankingsFailed.size > 0) {
    const ids = [...rankingsFailed];
    for (let i = 0; i < ids.length; i += CHUNK) {
      await service
        .from("serp_checks")
        .delete()
        .in("keyword_id", ids.slice(i, i + CHUNK))
        .eq("check_date", today);
    }
  }
  // A healthy result fetched from a FALLBACK location becomes the keyword's
  // stored location: future runs then check the town directly — one check,
  // the SERP real searchers see — instead of re-paying a thin district
  // check plus a fallback every run. STRICTLY district -> town: a healthy
  // district result collected after a mid-flight migration must never
  // overwrite a town target back to its district. A unique collision (the
  // same keyword already tracked at that location) just keeps the old one.
  const isDistrictLocation = (s: string) => /^[a-z]{1,2}\d{1,2}[a-z]?$/i.test(s.split(",")[0].trim());
  let persisted = 0;
  for (const s of uniqueSuccesses) {
    if (unwritten.has(s.row.keyword_id) || rankingsFailed.has(s.row.keyword_id)) continue;
    const kw = kwById.get(s.row.keyword_id);
    if (!kw || !s.postedLocation || s.postedLocation === kw.location_name) continue;
    if (!isDistrictLocation(kw.location_name) || isDistrictLocation(s.postedLocation)) continue;
    if (s.items.length < THIN_SERP_THRESHOLD) continue;
    const { error } = await service
      .from("tracked_keywords")
      .update({ location_name: s.postedLocation, location_valid: true })
      .eq("id", s.row.keyword_id);
    if (!error) persisted++;
  }
  if (persisted > 0) {
    console.log(`serp collect: persisted ${persisted} fallback location(s) onto their keywords`);
  }

  // Clear ALL processed queue rows (including a double-post's extra row);
  // synthetic orphan rows have no database id to delete. A keyword whose
  // fallback was just posted keeps its queue row — the upsert re-pointed it
  // at the new task, and deleting it would orphan that task.
  const doneRowIds = [...successes, ...failures]
    .filter(
      (s) =>
        s.row.id &&
        !unwritten.has(s.row.keyword_id) &&
        !rankingsFailed.has(s.row.keyword_id) &&
        !fallbackKeywords.has(s.row.keyword_id),
    )
    .map((s) => s.row.id);
  for (let i = 0; i < doneRowIds.length; i += CHUNK) {
    await service.from("serp_task_queue").delete().in("id", doneRowIds.slice(i, i + CHUNK));
  }

  const collected = successIds.filter((id) => !rankingsFailed.has(id)).length;
  const failedWritten = uniqueFailures.filter((f) => !unwritten.has(f.row.keyword_id)).length;
  const remaining = Math.max(0, queue.length - doneRowIds.length);
  console.log(
    `serp collect: queue=${queue.length} ready=${readyIds.length} stale=${stale.length} fetched=${toFetch.length} collected=${collected} failed=${failedWritten} remaining=${remaining}`,
  );
  return { collected, failed: failedWritten, remaining };
}

/** Union of GSC-connected sites and the plain watch-list, deduped by domain. */
export async function getWatchedDomains(
  service: SupabaseClient,
  orgId: string,
): Promise<WatchedDomain[]> {
  const [sitesRes, watchRes] = await Promise.all([
    service.from("sites").select("id, domain").eq("organisation_id", orgId),
    service.from("tracked_domains").select("domain").eq("organisation_id", orgId),
  ]);
  // A failed query MUST abort the caller. Collecting against a silently
  // empty watch list stores every keyword as "checked, nothing ranks" —
  // wrong data that blocks re-checking for the rest of the day. No watch
  // list, no collection; the task queue keeps the results for next pass.
  if (sitesRes.error) throw new Error(`watched domains: sites query failed: ${sitesRes.error.message}`);
  if (watchRes.error) throw new Error(`watched domains: tracked_domains query failed: ${watchRes.error.message}`);
  const { data: sites } = sitesRes;
  const { data: watch } = watchRes;
  const out = new Map<string, WatchedDomain>();
  for (const s of sites ?? []) {
    out.set(normaliseDomain(s.domain as string), {
      domain: normaliseDomain(s.domain as string),
      siteId: s.id as string,
    });
  }
  for (const w of watch ?? []) {
    const domain = normaliseDomain(w.domain as string);
    if (!out.has(domain)) out.set(domain, { domain, siteId: null });
  }
  return [...out.values()];
}

// ── Second-source verification (Serper.dev) ────────────────────────────────

/**
 * Fetches the top 20 organic results for one keyword from Serper.dev —
 * an independent fetch path from the primary DataForSEO checks, which
 * makes it a cheap second opinion on "home site not ranking" verdicts
 * (false ABSENCE is the primary tracker's only real failure mode; a found
 * position can't be hallucinated). Two paginated requests of 10 (Google no
 * longer honours num=100), ~2 credits. Returns organic results with
 * positions offset across pages, or null when the key is missing or the
 * fetch fails — verification is always best-effort.
 */
export async function serperTop20(
  keyword: string,
  locationName: string,
): Promise<{ position: number; domain: string; url: string }[] | null> {
  const key = process.env.SERPER_API_KEY;
  if (!key) return null;
  const out: { position: number; domain: string; url: string }[] = [];
  for (let page = 1; page <= 2; page++) {
    try {
      const res = await fetch("https://google.serper.dev/search", {
        method: "POST",
        headers: { "X-API-KEY": key, "Content-Type": "application/json" },
        body: JSON.stringify({
          q: keyword,
          location: locationName.replace(/,England,United Kingdom$/, ", England, United Kingdom"),
          gl: "gb",
          hl: "en",
          num: 10,
          page,
          device: "mobile",
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { organic?: { position?: number; link?: string }[] };
      if (!Array.isArray(data.organic)) return null;
      for (const o of data.organic) {
        if (!o.link || typeof o.position !== "number" || !Number.isInteger(o.position) || o.position < 1) return null;
        let domain = "";
        try {
          domain = normaliseDomain(new URL(o.link).hostname);
        } catch {
          return null;
        }
        out.push({ position: (page - 1) * 10 + o.position, domain, url: o.link });
      }
    } catch {
      return null;
    }
  }
  return out;
}
