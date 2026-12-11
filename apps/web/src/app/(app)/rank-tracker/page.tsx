import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { Badge, Card, EmptyState, PageHeader, StatTile } from "@/components/ui";
import { PendingButton } from "@/components/PendingButton";
import { RankCheckButton } from "@/components/RankCheckButton";
import { getServerClient } from "@/lib/supabase/server";
import { getVolumes } from "@/lib/engine/volumes";
import {
  fetchUkLocations,
  normaliseDomain,
  resolveBoroughForLocation,
  resolveLocation,
  resolveTownForDistrict,
  serperTop20,
  THIN_SERP_THRESHOLD,
  TopResult,
} from "@/lib/engine/serp";
import { SupabaseClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

const PAGE = 1000; // Supabase caps a single select at 1000 rows
// Cards rendered per page-load; more via the "Show more" link. Kept modest
// because every card is real DOM — hundreds froze the browser.
const DISPLAY_STEP = 100;
// Below this many keywords it is far cheaper to ask for exactly a campaign's
// keywords than to pull the organisation's whole history and filter it in
// memory. Kept low because the ids travel in the request URL — a small
// campaign (the common case) costs one tiny query instead of paging tens of
// thousands of rows; bigger ones fall back to the org-wide fetch.
const SCOPED_MAX = 100;

async function fetchAllRows<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data } = await build(from, from + PAGE - 1);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) return out;
  }
}

async function caller(): Promise<{ supabase: SupabaseClient; orgId: string } | null> {
  const supabase = await getServerClient();
  if (!supabase) return null;
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) return null;
  const { data: membership } = await supabase
    .from("organisation_users")
    .select("organisation_id")
    .eq("user_id", userData.user.id)
    .limit(1)
    .maybeSingle();
  return membership ? { supabase, orgId: membership.organisation_id as string } : null;
}

/**
 * Campaign id from a form, resolved to the campaign's OWN organisation.
 *
 * Deliberately not matched against a separately-looked-up "current" org:
 * organisation_users is read with limit(1) and no ordering, so a user who
 * belongs to more than one organisation can get a different answer on two
 * requests — and every campaign write would then silently do nothing. The
 * campaign row carries the organisation, and RLS only returns campaigns in
 * organisations the caller belongs to, so reading it is both simpler and
 * the stricter check.
 */
async function callerCampaign(
  formData: FormData,
): Promise<{ supabase: SupabaseClient; orgId: string; campaignId: string } | null> {
  const supabase = await getServerClient();
  const campaignId = String(formData.get("campaign") ?? "");
  if (!supabase || !campaignId) return null;
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) return null;
  const { data } = await supabase
    .from("campaigns")
    .select("id, organisation_id")
    .eq("id", campaignId)
    .maybeSingle();
  return data
    ? { supabase, orgId: data.organisation_id as string, campaignId }
    : null;
}

/** District (lowercased) -> the campaign towns (lowercased) sharing it. */
function buildDistrictTowns(
  domains: { location: string | null; serp_location: string | null }[],
): Map<string, string[]> {
  const towns = new Map<string, Set<string>>();
  for (const d of domains) {
    const pc = d.serp_location?.split(",")[0].trim().toLowerCase();
    const town = d.location?.trim().toLowerCase();
    if (!pc || !town || !/^[a-z]{1,2}\d{1,2}[a-z]?$/.test(pc)) continue;
    const set = towns.get(pc) ?? new Set<string>();
    set.add(town);
    towns.set(pc, set);
  }
  return new Map([...towns.entries()].map(([pc, s]) => [pc, [...s]]));
}

/** True when a keyword sits on a district shared by several towns AND its
 * own town cannot be read from the keyword text — the collection fallback
 * then has no safe town to use, so a thin result is final. Keywords naming
 * exactly one of the district's towns fall back per keyword and stay
 * re-checkable. */
function unsplittableOnDistrict(
  districtTowns: Map<string, string[]>,
  keyword: string,
  locationName: string,
): boolean {
  const district = locationName.split(",")[0].trim().toLowerCase();
  const towns = districtTowns.get(district);
  if (!towns || towns.length <= 1) return false;
  const text = keyword.toLowerCase();
  return towns.filter((t) => text.includes(t)).length !== 1;
}

const titleCase = (s: string) =>
  s
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w))
    .join(" ");

/** Campaigns are the tracker's unit of work: each owns its own domains and
 * keywords, and a check runs one campaign only. Same table as the site
 * groups on /sites, so a group can double as a tracker campaign. */
async function createCampaign(formData: FormData) {
  "use server";
  const c = await caller();
  const name = String(formData.get("name") ?? "").trim().slice(0, 80);
  if (!c || !name) return;
  // Idempotent by name, like site groups: a double submit selects the
  // existing campaign rather than failing on the unique index.
  const { data: existing } = await c.supabase
    .from("campaigns")
    .select("id")
    .eq("organisation_id", c.orgId)
    .eq("name", name)
    .maybeSingle();
  let id = existing?.id as string | undefined;
  if (!id) {
    const { data } = await c.supabase
      .from("campaigns")
      .insert({ organisation_id: c.orgId, name })
      .select("id")
      .single();
    id = data?.id as string | undefined;
  }
  revalidatePath("/", "layout"); // campaigns also feed the global View selector
  if (id) redirect(`/rank-tracker?campaign=${id}`);
}

async function renameCampaign(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  const name = String(formData.get("name") ?? "").trim().slice(0, 80);
  if (!c || !name) return;
  await c.supabase.from("campaigns").update({ name }).eq("id", c.campaignId);
  revalidatePath("/", "layout");
}

/** Deletes the campaign and, by cascade, its domains, keywords and their
 * ranking history. The page falls back to the first remaining campaign. */
async function deleteCampaign(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  await c.supabase.from("campaigns").delete().eq("id", c.campaignId);
  revalidatePath("/", "layout");
  redirect("/rank-tracker");
}

/**
 * Lines of "domain", "domain <sep> town", or "domain <sep> town <sep>
 * check-from". The town feeds keyword wording; the optional check-from is
 * where DataForSEO simulates the searcher (postcode district like "BR1", or
 * any location it recognises). <sep> is a tab or comma; a plain space works
 * for the two-column form (towns may contain spaces).
 */
async function addDomains(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const rows: { domain: string; location: string | null; serp: string | null }[] = [];
  for (const rawLine of String(formData.get("domains") ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let domainRaw: string, town: string, serp: string;
    if (/[\t,]/.test(line)) {
      const parts = line.split(/[\t,]/).map((p) => p.trim());
      [domainRaw, town = "", serp = ""] = parts;
    } else {
      const match = line.match(/^(\S+)\s*(.*)$/);
      domainRaw = match?.[1] ?? "";
      town = (match?.[2] ?? "").trim();
      serp = "";
    }
    const domain = normaliseDomain(domainRaw);
    if (!domain.includes(".")) continue;
    // Postcode districts ("br1" -> "BR1") uppercase; anything else title-case.
    const serpFormatted = !serp
      ? null
      : /^[a-z]{1,2}\d{1,2}[a-z]?$/i.test(serp)
        ? serp.toUpperCase()
        : titleCase(serp);
    rows.push({ domain, location: town ? titleCase(town) : null, serp: serpFormatted });
  }
  if (rows.length === 0) return;
  const byDomain = new Map(rows.map((r) => [r.domain, r]));
  // Resolve each checkpoint against DataForSEO's UK location list (free call)
  // and store the canonical full name it gave back — so what gets searched is
  // settled here, at import time, rather than guessed at when a paid check
  // runs. Towns that only exist as "London Borough of X" resolve themselves.
  const locations = await fetchUkLocations();
  await c.supabase.from("tracked_domains").upsert(
    [...byDomain.values()].map((r) => {
      const checkpoint = r.serp ?? r.location;
      const resolved = checkpoint ? resolveLocation(locations, checkpoint) : null;
      return {
        organisation_id: c.orgId,
        campaign_id: c.campaignId,
        domain: r.domain,
        location: r.location,
        // Canonical when it resolved, otherwise exactly what was typed, so
        // the row still shows what needs correcting.
        serp_location: resolved ? resolved.name : r.serp,
        location_valid: resolved ? resolved.valid : null,
      };
    }),
    { onConflict: "campaign_id,domain" },
  );
  revalidatePath("/rank-tracker");
}

/** Expands keyword patterns across every town in this campaign. "{location}"
 * in a pattern becomes the town name; every generated keyword is checked FROM
 * its town. Patterns without the placeholder (e.g. "locksmith near me") are
 * generated once per town too — that's the point of local checking. */
async function generateKeywords(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const patterns = String(formData.get("patterns") ?? "")
    .split("\n")
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 30);
  const suffix = String(formData.get("suffix") ?? "").trim() || "England,United Kingdom";
  if (patterns.length === 0) return;

  const domains = await fetchAllRows<{ domain: string; location: string | null; serp_location: string | null }>((from, to) =>
    c.supabase
      .from("tracked_domains")
      .select("domain, location, serp_location")
      .eq("campaign_id", c.campaignId)
      .not("location", "is", null)
      .order("id")
      .range(from, to),
  );
  // Keyword wording comes from the town; the SERP is fetched from the town's
  // checkpoint (serp_location — e.g. "BR1") when one was imported. Keyed on
  // town+checkpoint so two places sharing a name (Plaistow BR1 vs Plaistow
  // E13) each get their own keyword set, checked from their own area.
  const pairs = new Map<string, { town: string; checkpoint: string; pc: string | null }>();
  for (const d of domains) {
    const town = (d.location as string).trim();
    if (!town) continue;
    const checkpoint = d.serp_location?.trim() || town;
    // District for "{postcode}" branding: the checkpoint when it is one,
    // otherwise the district embedded in the domain name (sw18locksmith…) —
    // checkpoints migrate to town level, but the brand keeps its district.
    const fromCheckpoint = checkpoint.split(",")[0].trim().toLowerCase();
    const pc = /^[a-z]{1,2}\d{1,2}[a-z]?$/.test(fromCheckpoint)
      ? fromCheckpoint
      : (d.domain.toLowerCase().match(/^([a-z]{1,2}\d{1,2})(?=[a-z])/)?.[1] ?? null);
    const key = `${town.toLowerCase()}|${checkpoint.toLowerCase()}`;
    if (!pairs.has(key)) pairs.set(key, { town, checkpoint, pc });
  }

  const rows: {
    organisation_id: string;
    campaign_id: string;
    keyword: string;
    location_name: string;
    location_valid: boolean | null;
  }[] = [];
  const base = { organisation_id: c.orgId, campaign_id: c.campaignId };
  const locations = await fetchUkLocations();
  if (pairs.size === 0) {
    const resolved = resolveLocation(locations, "United Kingdom");
    for (const p of patterns) {
      if (p.includes("{location}") || p.includes("{postcode}")) continue; // nothing to fill it with
      rows.push({
        ...base,
        keyword: p,
        location_name: resolved.name,
        location_valid: resolved.valid,
      });
    }
  } else {
    for (const { town, checkpoint, pc } of pairs.values()) {
      // Imported checkpoints are already canonical full names; anything else
      // gets the suffix and is resolved here, so every keyword is stored with
      // the exact location its SERP will be fetched from.
      const resolved = resolveLocation(
        locations,
        checkpoint.includes(",") ? checkpoint : `${checkpoint},${suffix}`,
      );
      // "{postcode}" fills with the domain's district ("cr8") — how the
      // network's brand names are built ("cr8 locksmith purley"). Domains
      // with no district anywhere skip such patterns: no brand to word.
      for (const p of patterns) {
        if (p.includes("{postcode}") && !pc) continue;
        rows.push({
          ...base,
          keyword: p
            .replaceAll("{postcode}", pc ?? "")
            .replaceAll("{location}", town.toLowerCase())
            .replace(/\s+/g, " ")
            .trim(),
          location_name: resolved.name,
          location_valid: resolved.valid,
        });
      }
    }
  }
  const seen = new Set<string>();
  const unique = rows.filter((r) => {
    const key = `${r.keyword}|${r.location_name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (let i = 0; i < unique.length; i += PAGE) {
    await c.supabase.from("tracked_keywords").upsert(unique.slice(i, i + PAGE), {
      onConflict: "campaign_id,keyword,location_name",
      ignoreDuplicates: true,
    });
  }
  revalidatePath("/rank-tracker");
}

async function addKeywords(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const location = String(formData.get("location") ?? "").trim() || "United Kingdom";
  const lines = String(formData.get("keywords") ?? "")
    .split("\n")
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
  if (lines.length === 0) return;
  // Hand-typed locations get the same resolution as imported ones — this is
  // the path a single-site campaign uses, and an unrecognised location here
  // would fail every check in it.
  const resolved = resolveLocation(await fetchUkLocations(), location);
  await c.supabase.from("tracked_keywords").upsert(
    [...new Set(lines)].map((keyword) => ({
      organisation_id: c.orgId,
      campaign_id: c.campaignId,
      keyword,
      location_name: resolved.name,
      location_valid: resolved.valid,
    })),
    { onConflict: "campaign_id,keyword,location_name", ignoreDuplicates: true },
  );
  revalidatePath("/rank-tracker");
}

/**
 * Re-resolves every location already in this campaign against DataForSEO's
 * current list — the answer to "are my existing keywords searching from the
 * right place?" without re-importing anything. Domains go first because
 * keyword locations are derived from their checkpoints, so both end up on
 * the same canonical spelling and home-site matching stays intact.
 */
async function revalidateLocations(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const locations = await fetchUkLocations();
  if (!locations) return; // lookup unavailable — leave everything untouched

  const domains = await fetchAllRows<{ location: string | null; serp_location: string | null }>(
    (from, to) =>
      c.supabase
        .from("tracked_domains")
        .select("location, serp_location")
        .eq("campaign_id", c.campaignId)
        .order("id")
        .range(from, to),
  );
  // Rows carrying a checkpoint, grouped by it; then rows that have only a
  // town, which resolve into a checkpoint for the first time.
  const withCheckpoint = new Set(
    domains.map((d) => d.serp_location?.trim()).filter((v): v is string => Boolean(v)),
  );
  for (const checkpoint of withCheckpoint) {
    const r = resolveLocation(locations, checkpoint);
    await c.supabase
      .from("tracked_domains")
      .update({ serp_location: r.name, location_valid: r.valid })
      .eq("campaign_id", c.campaignId)
      .eq("serp_location", checkpoint);
  }
  const townOnly = new Set(
    domains
      .filter((d) => !d.serp_location?.trim())
      .map((d) => d.location?.trim())
      .filter((v): v is string => Boolean(v)),
  );
  for (const town of townOnly) {
    const r = resolveLocation(locations, town);
    await c.supabase
      .from("tracked_domains")
      .update({ serp_location: r.name, location_valid: r.valid })
      .eq("campaign_id", c.campaignId)
      .is("serp_location", null)
      .eq("location", town);
  }

  const keywords = await fetchAllRows<{ location_name: string }>((from, to) =>
    c.supabase
      .from("tracked_keywords")
      .select("location_name")
      .eq("campaign_id", c.campaignId)
      .order("id")
      .range(from, to),
  );
  for (const location of new Set(keywords.map((k) => k.location_name))) {
    const r = resolveLocation(locations, location);
    const { error } = await c.supabase
      .from("tracked_keywords")
      .update({ location_name: r.name, location_valid: r.valid })
      .eq("campaign_id", c.campaignId)
      .eq("location_name", location);
    // Two spellings can resolve to the same canonical name, which collides
    // with (campaign_id, keyword, location_name). Record the verdict without
    // the rename and leave the duplicates for the operator to remove.
    if (error) {
      await c.supabase
        .from("tracked_keywords")
        .update({ location_valid: r.valid })
        .eq("campaign_id", c.campaignId)
        .eq("location_name", location);
    }
  }
  revalidatePath("/rank-tracker");
}

/** Switches every postcode-district checkpoint in this campaign to its
 * town's own geo-target (borough forms resolve automatically) and moves the
 * keywords with it. District targets give Google a low-confidence location
 * and often draw a degraded, directory-only SERP no real user sees;
 * town-level targets match what people in the area actually get. Towns that
 * don't resolve (missing or ambiguous in DataForSEO's list) keep their
 * district — the thin-SERP fallback still covers those. */
async function migrateCheckpointsToTowns(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const locations = await fetchUkLocations();
  if (!locations) return; // lookup unavailable — change nothing
  const domains = await fetchAllRows<{ id: string; location: string | null; serp_location: string | null }>(
    (from, to) =>
      c.supabase
        .from("tracked_domains")
        .select("id, location, serp_location")
        .eq("campaign_id", c.campaignId)
        .order("id")
        .range(from, to),
  );
  const isDistrict = (s: string) => /^[a-z]{1,2}\d{1,2}[a-z]?$/i.test(s.split(",")[0].trim());
  // A checkpoint shared by two DIFFERENT towns cannot migrate: both towns'
  // keywords carry the same stored location, so a rename cannot split them.
  const townsByCheckpoint = new Map<string, Set<string>>();
  for (const d of domains) {
    const town = d.location?.trim().toLowerCase();
    const current = d.serp_location?.trim();
    if (!town || !current) continue;
    const set = townsByCheckpoint.get(current) ?? new Set<string>();
    set.add(town);
    townsByCheckpoint.set(current, set);
  }
  const renames = new Map<string, string>(); // old canonical checkpoint -> new
  let migrated = 0;
  let unchanged = 0;
  for (const d of domains) {
    const town = d.location?.trim();
    const current = d.serp_location?.trim();
    if (!town || !current || !isDistrict(current) || (townsByCheckpoint.get(current)?.size ?? 0) > 1) {
      unchanged++;
      continue;
    }
    const resolvedName = renames.has(current)
      ? renames.get(current)!
      : await resolveTownForDistrict(locations, town, current.split(",")[0].trim());
    if (!resolvedName || resolvedName === current) {
      unchanged++;
      continue;
    }
    await c.supabase
      .from("tracked_domains")
      .update({ serp_location: resolvedName, location_valid: true })
      .eq("id", d.id);
    renames.set(current, resolvedName);
    migrated++;
  }
  for (const [oldName, newName] of renames) {
    const { error } = await c.supabase
      .from("tracked_keywords")
      .update({ location_name: newName, location_valid: true })
      .eq("campaign_id", c.campaignId)
      .eq("location_name", oldName);
    if (error) {
      // A keyword already exists at the new location — move rows one by one
      // and leave any duplicate at its old location rather than lose history.
      const rows = await fetchAllRows<{ id: string }>((from, to) =>
        c.supabase
          .from("tracked_keywords")
          .select("id")
          .eq("campaign_id", c.campaignId)
          .eq("location_name", oldName)
          .order("id")
          .range(from, to),
      );
      for (const r of rows) {
        await c.supabase
          .from("tracked_keywords")
          .update({ location_name: newName, location_valid: true })
          .eq("id", r.id);
      }
    }
  }
  // Phase 2 — SHARED districts migrate per KEYWORD: each generated keyword
  // names its own town, so it gets that town's geo-target individually
  // while siblings on the same district get theirs. Keywords naming no
  // town (or several) keep the district.
  const districtTowns2 = buildDistrictTowns(domains);
  const kwRows2 = await fetchAllRows<{ id: string; keyword: string; location_name: string }>(
    (from, to) =>
      c.supabase
        .from("tracked_keywords")
        .select("id, keyword, location_name")
        .eq("campaign_id", c.campaignId)
        .order("id")
        .range(from, to),
  );
  const resolveCache = new Map<string, string | null>();
  const renameGroups = new Map<string, string[]>();
  for (const k of kwRows2) {
    const district = k.location_name.split(",")[0].trim().toLowerCase();
    if (!/^[a-z]{1,2}\d{1,2}[a-z]?$/.test(district)) continue;
    const towns = districtTowns2.get(district) ?? [];
    let town: string | null = towns.length === 1 ? towns[0] : null;
    if (!town && towns.length > 1) {
      const text = k.keyword.toLowerCase();
      const m = towns.filter((t) => text.includes(t));
      const maxLen = Math.max(0, ...m.map((t) => t.length));
      const mm = m.filter((t) => t.length === maxLen);
      if (mm.length === 1) town = mm[0];
    }
    if (!town) continue;
    const cacheKey = `${district}|${town}`;
    if (!resolveCache.has(cacheKey)) {
      resolveCache.set(cacheKey, await resolveTownForDistrict(locations, town, district));
    }
    const name = resolveCache.get(cacheKey);
    if (!name || name === k.location_name) continue;
    const list = renameGroups.get(name) ?? [];
    list.push(k.id);
    renameGroups.set(name, list);
  }
  let kwMigrated = 0;
  for (const [name, ids] of renameGroups) {
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const { error } = await c.supabase
        .from("tracked_keywords")
        .update({ location_name: name, location_valid: true })
        .in("id", chunk);
      if (!error) {
        kwMigrated += chunk.length;
        continue;
      }
      // A unique collision inside the chunk — move what moves, row by row.
      for (const id of chunk) {
        const { error: e2 } = await c.supabase
          .from("tracked_keywords")
          .update({ location_name: name, location_valid: true })
          .eq("id", id);
        if (!e2) kwMigrated++;
      }
    }
  }
  revalidatePath("/rank-tracker");
  redirect(
    `/rank-tracker?campaign=${c.campaignId}&migrated=${migrated}&kwmigrated=${kwMigrated}&unchanged=${unchanged}`,
  );
}

/**
 * Pins every checkpoint and keyword to its BOROUGH geo-target. Boroughs are
 * the measurement sweet spot: big, high-confidence targets Google always
 * serves a full SERP for, and one fixed vantage per area that never shifts
 * between runs the way per-town fallbacks can — so run-to-run movement is
 * rank movement, not vantage movement. Keywords whose town cannot be
 * resolved to exactly one borough (ambiguous names shared by two boroughs)
 * keep their current location and the thin-SERP fallback. Idempotent.
 */
async function pinToBoroughs(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const locations = await fetchUkLocations();
  if (!locations) return; // lookup unavailable — change nothing
  const isDistrict = (s: string) => /^[a-z]{1,2}\d{1,2}[a-z]?$/i.test(s.split(",")[0].trim());
  const domains = await fetchAllRows<{
    id: string;
    domain: string;
    location: string | null;
    serp_location: string | null;
  }>((from, to) =>
    c.supabase
      .from("tracked_domains")
      .select("id, domain, location, serp_location")
      .eq("campaign_id", c.campaignId)
      .order("id")
      .range(from, to),
  );
  const cache = new Map<string, string | null>();
  // Borough first; when the catalogue has no entry for the borough itself
  // (Hillingdon, Havering…), the town's own disambiguated entry
  // ("Northwood,Greater London") — never region-wide Greater London.
  const targetOf = async (town: string | null, outcode: string | null) => {
    const key = `${(town ?? "").toLowerCase()}|${(outcode ?? "").toLowerCase()}`;
    if (!cache.has(key)) {
      let t = await resolveBoroughForLocation(locations, town, outcode);
      if (!t && town) t = await resolveTownForDistrict(locations, town, outcode);
      cache.set(key, t);
    }
    return cache.get(key)!;
  };
  // Each domain's measurement target, from its town plus its postcode
  // district (the checkpoint when it is one, the domain-name prefix
  // otherwise). Keywords then INHERIT their home domain's target, so a
  // keyword always measures from where its own site lives.
  let domMoved = 0;
  const txtDoms: { townLower: string; target: string }[] = [];
  for (const d of domains) {
    const town = d.location?.split(",")[0].trim() || null;
    const cp = d.serp_location?.split(",")[0].trim();
    const outcode =
      cp && isDistrict(cp) ? cp : (d.domain.toLowerCase().match(/^([a-z]{1,2}\d{1,2})(?=[a-z])/)?.[1] ?? null);
    const target = await targetOf(town, outcode);
    if (!target) continue;
    if (town) txtDoms.push({ townLower: town.toLowerCase(), target });
    if ((d.serp_location ?? "") !== target) {
      await c.supabase
        .from("tracked_domains")
        .update({ serp_location: target, location_valid: true })
        .eq("id", d.id);
      domMoved++;
    }
  }
  const kws = await fetchAllRows<{ id: string; keyword: string; location_name: string }>(
    (from, to) =>
      c.supabase
        .from("tracked_keywords")
        .select("id, keyword, location_name")
        .eq("campaign_id", c.campaignId)
        .order("id")
        .range(from, to),
  );
  const renameIds = new Map<string, string[]>(); // target location -> keyword ids
  let kwSkipped = 0;
  let kwPinned = 0;
  for (const k of kws) {
    // The keyword's home: the longest campaign town named in its text
    // ("pinner green" beats "pinner"). Its measurement location is that
    // domain's — identical by construction, never independently resolved.
    const text = k.keyword.toLowerCase();
    const named = txtDoms.filter((d) => text.includes(d.townLower));
    const maxLen = Math.max(0, ...named.map((d) => d.townLower.length));
    const targets = new Set(named.filter((d) => d.townLower.length === maxLen).map((d) => d.target));
    let target: string | null = targets.size === 1 ? [...targets][0] : null;
    // Two same-named towns (the two Plaistows) stay put; a district
    // location still upgrades from its own outcode.
    const cur = k.location_name.split(",")[0].trim();
    if (!target && isDistrict(cur)) target = await targetOf(null, cur.toLowerCase());
    if (!target) {
      kwSkipped++;
      continue;
    }
    if (k.location_name === target) continue; // already pinned
    const list = renameIds.get(target) ?? [];
    list.push(k.id);
    renameIds.set(target, list);
  }
  for (const [target, ids] of renameIds) {
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const { error } = await c.supabase
        .from("tracked_keywords")
        .update({ location_name: target, location_valid: true })
        .in("id", chunk);
      if (!error) {
        kwPinned += chunk.length;
        continue;
      }
      // A unique collision somewhere in the chunk — move rows one by one and
      // leave any duplicate at its old location rather than lose history.
      for (const id of chunk) {
        const { error: e2 } = await c.supabase
          .from("tracked_keywords")
          .update({ location_name: target, location_valid: true })
          .eq("id", id);
        if (!e2) kwPinned++;
        else kwSkipped++;
      }
    }
  }
  revalidatePath("/rank-tracker");
  redirect(
    `/rank-tracker?campaign=${c.campaignId}&pinned=${domMoved}&kwpinned=${kwPinned}&kwskipped=${kwSkipped}`,
  );
}

async function deleteKeyword(formData: FormData) {
  "use server";
  const c = await caller();
  const id = String(formData.get("id") ?? "");
  if (!c || !id) return;
  await c.supabase.from("tracked_keywords").delete().eq("id", id);
  revalidatePath("/rank-tracker");
}

async function deleteAllKeywords(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  await c.supabase.from("tracked_keywords").delete().eq("campaign_id", c.campaignId);
  revalidatePath("/rank-tracker");
}

/** Unlocks this campaign's failed checks for today so "Check rankings now"
 * retries them. serp_checks hangs off keywords, so the campaign filter is a
 * keyword-id list — chunked to keep the request URL sane. */
async function retryFailedChecks(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const today = new Date().toISOString().slice(0, 10);
  const keywordIds = await fetchAllRows<{ id: string }>((from, to) =>
    c.supabase
      .from("tracked_keywords")
      .select("id")
      .eq("campaign_id", c.campaignId)
      .order("id")
      .range(from, to),
  );
  for (let i = 0; i < keywordIds.length; i += 100) {
    await c.supabase
      .from("serp_checks")
      .delete()
      .eq("check_date", today)
      .not("error", "is", null)
      .in(
        "keyword_id",
        keywordIds.slice(i, i + 100).map((k) => k.id),
      );
  }
  revalidatePath("/rank-tracker");
}

/** Deletes today's ranking-less checks for this campaign so "Check rankings
 * now" redoes them — the recovery for a collection pass whose watch-list
 * lookup or rankings write failed, which stores every keyword as "checked,
 * nothing ranks" with no error to retry by. For a campaign that watches
 * domains, re-checking a genuinely all-absent SERP merely reconfirms it. */
async function recheckMissingRankings(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const today = new Date().toISOString().slice(0, 10);
  const keywordRows = await fetchAllRows<{ id: string; keyword: string; location_name: string }>((from, to) =>
    c.supabase
      .from("tracked_keywords")
      .select("id, keyword, location_name")
      .eq("campaign_id", c.campaignId)
      .order("id")
      .range(from, to),
  );
  const kwRowById = new Map(keywordRows.map((k) => [k.id, k]));
  const rrDomains = await fetchAllRows<{ location: string | null; serp_location: string | null }>(
    (from, to) =>
      c.supabase
        .from("tracked_domains")
        .select("location, serp_location")
        .eq("campaign_id", c.campaignId)
        .order("id")
        .range(from, to),
  );
  const districtTownsRR = buildDistrictTowns(rrDomains);
  for (let i = 0; i < keywordRows.length; i += 50) {
    const slice = keywordRows.slice(i, i + 50).map((k) => k.id);
    const [checks, ranked] = await Promise.all([
      fetchAllRows<{ keyword_id: string; organic_count: number | null; search_location: string | null }>((from, to) =>
        c.supabase
          .from("serp_checks")
          .select("keyword_id, organic_count, search_location")
          .eq("check_date", today)
          .is("error", null)
          .in("keyword_id", slice)
          .order("keyword_id")
          .range(from, to),
      ),
      fetchAllRows<{ keyword_id: string }>((from, to) =>
        c.supabase
          .from("serp_rankings")
          .select("keyword_id")
          .eq("check_date", today)
          .in("keyword_id", slice)
          .order("id")
          .range(from, to),
      ),
    ]);
    const has = new Set(ranked.map((r) => r.keyword_id));
    const doomed = checks
      .filter((r) => {
        if (has.has(r.keyword_id)) return false;
        // This button is a DELIBERATE re-roll: live probes show Google can
        // serve a full-size SERP that still misses sites another serve
        // ranks #1, so healthy-looking zeros are re-checkable on an
        // explicit press. Only fallback-measured and unsplittable keywords
        // stay final — re-posting those just repeats the same dance.
        const kwRow = kwRowById.get(r.keyword_id);
        const loc = kwRow?.location_name ?? "";
        const final =
          Boolean(r.search_location && r.search_location !== loc) ||
          unsplittableOnDistrict(districtTownsRR, kwRow?.keyword ?? "", loc);
        return !final;
      })
      .map((r) => r.keyword_id);
    if (doomed.length > 0) {
      await c.supabase
        .from("serp_checks")
        .delete()
        .eq("check_date", today)
        .in("keyword_id", doomed);
    }
  }
  revalidatePath("/rank-tracker");
}

/** Deletes TODAY's checks for keywords whose home-town site recorded no
 * ranking, so "Check rankings now" redoes them the same day — e.g. straight
 * after a checkpoint migration, rather than waiting for tomorrow's run.
 * Home matching mirrors the dashboard: the domain(s) sharing the keyword's
 * checkpoint, narrowed to the exact town when the keyword names one. */
async function recheckHomeMissing(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const today = new Date().toISOString().slice(0, 10);
  const [domains, keywords] = await Promise.all([
    fetchAllRows<{ domain: string; location: string | null; serp_location: string | null }>((from, to) =>
      c.supabase
        .from("tracked_domains")
        .select("domain, location, serp_location")
        .eq("campaign_id", c.campaignId)
        .order("id")
        .range(from, to),
    ),
    fetchAllRows<{ id: string; keyword: string; location_name: string }>((from, to) =>
      c.supabase
        .from("tracked_keywords")
        .select("id, keyword, location_name")
        .eq("campaign_id", c.campaignId)
        .order("id")
        .range(from, to),
    ),
  ]);
  const candidates = domains
    .map((d) => ({
      domain: normaliseDomain(d.domain),
      homeKey: (d.serp_location ?? d.location)?.split(",")[0].trim().toLowerCase() || null,
      townLower: d.location?.trim().toLowerCase() ?? null,
    }))
    .filter((d) => d.homeKey);
  const districtTownsHM = buildDistrictTowns(domains);

  const doomed: string[] = [];
  for (let i = 0; i < keywords.length; i += 50) {
    const slice = keywords.slice(i, i + 50);
    const ids = slice.map((k) => k.id);
    const [checks, ranked] = await Promise.all([
      fetchAllRows<{ keyword_id: string; organic_count: number | null; search_location: string | null }>((from, to) =>
        c.supabase
          .from("serp_checks")
          .select("keyword_id, organic_count, search_location")
          .eq("check_date", today)
          .is("error", null)
          .in("keyword_id", ids)
          .order("keyword_id")
          .range(from, to),
      ),
      fetchAllRows<{ keyword_id: string; domain: string }>((from, to) =>
        c.supabase
          .from("serp_rankings")
          .select("keyword_id, domain")
          .eq("check_date", today)
          .in("keyword_id", ids)
          .order("id")
          .range(from, to),
      ),
    ]);
    const checkedToday = new Map(checks.map((r) => [r.keyword_id, r]));
    const rankedBy = new Map<string, Set<string>>();
    for (const r of ranked) {
      const set = rankedBy.get(r.keyword_id) ?? new Set<string>();
      set.add(r.domain);
      rankedBy.set(r.keyword_id, set);
    }
    for (const k of slice) {
      const check = checkedToday.get(k.id);
      if (!check) continue;
      // Deliberate re-roll: healthy-looking serves can still miss sites
      // another serve ranks #1, so only fallback-measured and unsplittable
      // keywords are final here (see recheckMissingRankings).
      const final =
        Boolean(check.search_location && check.search_location !== k.location_name) ||
        unsplittableOnDistrict(districtTownsHM, k.keyword, k.location_name);
      if (final) continue;
      const town = k.location_name.split(",")[0].trim().toLowerCase();
      let atCheckpoint = candidates.filter((d) => d.homeKey === town || d.townLower === town);
      if (atCheckpoint.length === 0) {
        const textAll = candidates.filter((d) => d.townLower && k.keyword.includes(d.townLower));
        const maxLen = Math.max(0, ...textAll.map((d) => d.townLower!.length));
        atCheckpoint = textAll.filter((d) => d.townLower!.length === maxLen);
      }
      let textMatches = atCheckpoint.filter((d) => d.townLower && k.keyword.includes(d.townLower));
      const tmMax = Math.max(0, ...textMatches.map((d) => d.townLower!.length));
      textMatches = textMatches.filter((d) => d.townLower!.length === tmMax);
      const homeSet = (textMatches.length > 0 ? textMatches : atCheckpoint).map((d) => d.domain);
      if (homeSet.length === 0) continue; // no home site to be missing
      const rankedSet = rankedBy.get(k.id);
      if (rankedSet && homeSet.some((d) => rankedSet.has(d))) continue; // home ranks
      doomed.push(k.id);
    }
  }
  for (let i = 0; i < doomed.length; i += 100) {
    await c.supabase
      .from("serp_checks")
      .delete()
      .eq("check_date", today)
      .in("keyword_id", doomed.slice(i, i + 100));
  }
  revalidatePath("/rank-tracker");
}

/** Deletes TODAY's checks that were measured from a DIFFERENT location than
 * the keyword is now pinned to — e.g. straight after a borough re-pin — so
 * "Check rankings now" redoes just those the same day instead of waiting for
 * tomorrow's run. Everything already measured from its pinned location keeps
 * today's check and is not re-charged. The thin-SERP fallback also records a
 * differing search_location, so fallback results are re-checked too: after a
 * re-pin that is the point — one fresh check from the newly pinned vantage. */
async function recheckRelocated(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const today = new Date().toISOString().slice(0, 10);
  const kwRows = await fetchAllRows<{ id: string; location_name: string }>((from, to) =>
    c.supabase
      .from("tracked_keywords")
      .select("id, location_name")
      .eq("campaign_id", c.campaignId)
      .order("id")
      .range(from, to),
  );
  const locById = new Map(kwRows.map((k) => [k.id, k.location_name]));
  for (let i = 0; i < kwRows.length; i += 50) {
    const slice = kwRows.slice(i, i + 50).map((k) => k.id);
    const checks = await fetchAllRows<{ keyword_id: string; search_location: string | null }>(
      (from, to) =>
        c.supabase
          .from("serp_checks")
          .select("keyword_id, search_location")
          .eq("check_date", today)
          .is("error", null)
          .in("keyword_id", slice)
          .order("keyword_id")
          .range(from, to),
    );
    const doomed = checks
      .filter((r) => r.search_location && r.search_location !== locById.get(r.keyword_id))
      .map((r) => r.keyword_id);
    if (doomed.length > 0) {
      await c.supabase
        .from("serp_checks")
        .delete()
        .eq("check_date", today)
        .in("keyword_id", doomed);
    }
  }
  revalidatePath("/rank-tracker");
}

/** Second-source verification: for keywords whose home site recorded no
 * ranking TODAY, fetches the top 20 from Serper.dev — an independent fetch
 * path from the primary checks — and stores what it saw as a serper-tagged
 * attempt row. False ABSENCE is the primary tracker's only real failure
 * mode (a found position cannot be hallucinated), so verifying just the
 * negatives covers the possible errors, at ~2 Serper credits each. Up to
 * 100 keywords per press (Worker subrequest budget) — press again for the
 * rest. Never changes the primary check; the dashboard shows both reads. */
async function verifySecondSource(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const today = new Date().toISOString().slice(0, 10);
  const [domains, keywords] = await Promise.all([
    fetchAllRows<{ domain: string; location: string | null; serp_location: string | null }>(
      (from, to) =>
        c.supabase
          .from("tracked_domains")
          .select("domain, location, serp_location")
          .eq("campaign_id", c.campaignId)
          .order("id")
          .range(from, to),
    ),
    fetchAllRows<{ id: string; keyword: string; location_name: string }>((from, to) =>
      c.supabase
        .from("tracked_keywords")
        .select("id, keyword, location_name")
        .eq("campaign_id", c.campaignId)
        .order("id")
        .range(from, to),
    ),
  ]);
  const candidates = domains
    .map((d) => ({
      domain: normaliseDomain(d.domain),
      homeKey: (d.serp_location ?? d.location)?.split(",")[0].trim().toLowerCase() || null,
      townLower: d.location?.trim().toLowerCase() ?? null,
    }))
    .filter((d) => d.homeKey);
  const watchedSet = new Set(domains.map((d) => normaliseDomain(d.domain)));
  const already = new Set(
    (
      await fetchAllRows<{ keyword_id: string }>((from, to) =>
        c.supabase
          .from("serp_check_attempts")
          .select("keyword_id")
          .eq("organisation_id", c.orgId)
          .eq("check_date", today)
          .like("task_id", "serper:%")
          .order("id")
          .range(from, to),
      )
    ).map((r) => r.keyword_id),
  );
  let verified = 0;
  const CAP = 100;
  outer: for (let i = 0; i < keywords.length; i += 50) {
    const slice = keywords.slice(i, i + 50);
    const ids = slice.map((k) => k.id);
    const [checks, ranked] = await Promise.all([
      fetchAllRows<{ keyword_id: string; search_location: string | null }>((from, to) =>
        c.supabase
          .from("serp_checks")
          .select("keyword_id, search_location")
          .eq("check_date", today)
          .is("error", null)
          .in("keyword_id", ids)
          .order("keyword_id")
          .range(from, to),
      ),
      fetchAllRows<{ keyword_id: string; domain: string }>((from, to) =>
        c.supabase
          .from("serp_rankings")
          .select("keyword_id, domain")
          .eq("check_date", today)
          .in("keyword_id", ids)
          .order("id")
          .range(from, to),
      ),
    ]);
    const checkedToday = new Map(checks.map((r) => [r.keyword_id, r.search_location]));
    const rankedBy = new Map<string, Set<string>>();
    for (const r of ranked) {
      const set = rankedBy.get(r.keyword_id) ?? new Set<string>();
      set.add(r.domain);
      rankedBy.set(r.keyword_id, set);
    }
    for (const k of slice) {
      if (already.has(k.id) || !checkedToday.has(k.id)) continue;
      const town = k.location_name.split(",")[0].trim().toLowerCase();
      let atCheckpoint = candidates.filter((d) => d.homeKey === town || d.townLower === town);
      if (atCheckpoint.length === 0) {
        const textAll = candidates.filter((d) => d.townLower && k.keyword.includes(d.townLower));
        const maxLen = Math.max(0, ...textAll.map((d) => d.townLower!.length));
        atCheckpoint = textAll.filter((d) => d.townLower!.length === maxLen);
      }
      let textMatches = atCheckpoint.filter((d) => d.townLower && k.keyword.includes(d.townLower));
      const tmMax = Math.max(0, ...textMatches.map((d) => d.townLower!.length));
      textMatches = textMatches.filter((d) => d.townLower!.length === tmMax);
      const homeSet = (textMatches.length > 0 ? textMatches : atCheckpoint).map((d) => d.domain);
      if (homeSet.length === 0) continue;
      const rankedSet = rankedBy.get(k.id);
      if (rankedSet && homeSet.some((d) => rankedSet.has(d))) continue; // home ranks
      const searchLocation = checkedToday.get(k.id) || k.location_name;
      const results = await serperTop20(k.keyword, searchLocation);
      if (results === null) break outer; // no key, or the provider is down
      const found = results.filter((r) => watchedSet.has(r.domain));
      await c.supabase.from("serp_check_attempts").upsert(
        [
          {
            organisation_id: c.orgId,
            keyword_id: k.id,
            posted_location: searchLocation,
            device: "mobile",
            organic_count: results.length,
            rankings_count: found.length,
            rankings: found.map((r) => ({ d: r.domain, p: r.position })),
            task_id: `serper:${k.id}:${today}`,
          },
        ],
        { onConflict: "task_id", ignoreDuplicates: true },
      );
      verified++;
      if (verified >= CAP) break outer;
    }
  }
  revalidatePath("/rank-tracker");
  redirect(`/rank-tracker?campaign=${c.campaignId}&verified=${verified}`);
}

/** Fetches (and caches for 30 days) Google Ads UK search volumes for every
 * keyword in this campaign that has none yet. Chunked so request URLs stay
 * sane; only missing/stale keywords are paid for. */
async function fetchVolumesAction(formData: FormData) {
  "use server";
  const c = await callerCampaign(formData);
  if (!c) return;
  const rows = await fetchAllRows<{ keyword: string }>((from, to) =>
    c.supabase
      .from("tracked_keywords")
      .select("keyword")
      .eq("campaign_id", c.campaignId)
      .order("id")
      .range(from, to),
  );
  const unique = [...new Set(rows.map((r) => r.keyword.toLowerCase().trim()).filter(Boolean))];
  for (let i = 0; i < unique.length; i += 150) {
    await getVolumes(c.supabase, c.orgId, unique.slice(i, i + 150));
  }
  revalidatePath("/rank-tracker");
}

async function deleteDomain(formData: FormData) {
  "use server";
  const c = await caller();
  const id = String(formData.get("id") ?? "");
  if (!c || !id) return;
  await c.supabase.from("tracked_domains").delete().eq("id", id);
  revalidatePath("/rank-tracker");
}

function positionTone(position: number): "good" | "blue" | "neutral" {
  if (position <= 3) return "good";
  if (position <= 10) return "blue";
  return "neutral";
}

/** The path of the page that ranks ("/door-repairs"), "" when it is the
 * homepage — rankings are recorded per DOMAIN (best page wins), so this is
 * what tells the reader WHICH page did it. */
function urlPath(u: string): string {
  try {
    const { pathname, search } = new URL(u);
    const path = `${pathname}${search}`;
    return path === "/" ? "" : path;
  } catch {
    return "";
  }
}

export default async function RankTrackerPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const q = typeof params.q === "string" ? params.q.trim().toLowerCase() : "";
  const view = typeof params.view === "string" ? params.view : "all";
  const sort = typeof params.sort === "string" ? params.sort : "az";
  const limit = Math.min(Math.max(Number(params.limit) || DISPLAY_STEP, DISPLAY_STEP), 1000);
  const openId = typeof params.open === "string" ? params.open : "";

  const c = await caller();
  if (!c) {
    return (
      <EmptyState
        title="Sign in required"
        body="The rank tracker needs Supabase configured and a signed-in user."
      />
    );
  }

  const input =
    "rounded-md border border-edge bg-surface px-2 py-1.5 text-sm text-ink focus:outline-none focus:ring-1 focus:ring-series-1";
  const primaryBtn =
    "rounded-md bg-series-1 px-3 py-1.5 text-sm font-medium text-white hover:opacity-90";

  const { data: campaignRows } = await c.supabase
    .from("campaigns")
    .select("id, name")
    .eq("organisation_id", c.orgId)
    .order("name");
  const campaigns = (campaignRows ?? []) as { id: string; name: string }[];
  const requested = typeof params.campaign === "string" ? params.campaign : "";
  const campaign = campaigns.find((x) => x.id === requested) ?? campaigns[0] ?? null;

  const newCampaignForm = (
    <form action={createCampaign} className="flex flex-wrap items-center gap-2">
      <input
        name="name"
        required
        maxLength={80}
        placeholder="Campaign name (e.g. Bickley Locksmiths)"
        className={`${input} w-72`}
        aria-label="New campaign name"
      />
      <PendingButton pendingLabel="Creating…" className={primaryBtn}>
        Create campaign
      </PendingButton>
    </form>
  );

  if (!campaign) {
    return (
      <div>
        <PageHeader
          title="Rank tracker"
          subtitle="Organic Google positions, one campaign at a time. A campaign holds its own domains and keywords, and a check only ever runs the campaign you're looking at — so tracking one client costs one client's worth of checks."
        />
        <Card className="p-4">
          <div className="mb-2 text-sm font-medium text-ink">Create your first campaign</div>
          {newCampaignForm}
          <p className="mt-2 text-xs text-muted">
            One campaign per client, network or experiment. You can add as many as you like and
            switch between them here; each keeps its own domains, keywords and ranking history.
          </p>
        </Card>
      </div>
    );
  }
  const campaignId = campaign.id;

  const todayStr = new Date().toISOString().slice(0, 10);

  const [keywords, watchDomains, { data: sites }] = await Promise.all([
    fetchAllRows<{ id: string; keyword: string; location_name: string; location_valid: boolean | null }>(
      (from, to) =>
        c.supabase
          .from("tracked_keywords")
          .select("id, keyword, location_name, location_valid")
          .eq("campaign_id", campaignId)
          .order("keyword")
          .range(from, to),
    ),
    fetchAllRows<{ id: string; domain: string; location: string | null; serp_location: string | null; location_valid: boolean | null }>((from, to) =>
      c.supabase
        .from("tracked_domains")
        .select("id, domain, location, serp_location, location_valid")
        .eq("campaign_id", campaignId)
        .order("domain")
        .range(from, to),
    ),
    c.supabase.from("sites").select("id, domain").eq("organisation_id", c.orgId),
  ]);
  const keywordIds = new Set(keywords.map((k) => k.id));

  // Cached Google Ads UK volumes for display — reads the cache only, never
  // pays; the "Fetch search volumes" button fills gaps on demand.
  const volumeByKeyword = new Map<string, number | null>();
  {
    const texts = [...new Set(keywords.map((k) => k.keyword))];
    for (let i = 0; i < texts.length; i += 150) {
      const { data } = await c.supabase
        .from("keyword_volumes")
        .select("keyword, search_volume")
        .eq("organisation_id", c.orgId)
        .in("keyword", texts.slice(i, i + 150));
      for (const r of data ?? []) {
        volumeByKeyword.set(r.keyword as string, (r.search_volume as number | null) ?? null);
      }
    }
  }

  // Watched universe: exactly this campaign's domains. gsc marks the ones
  // that are also GSC-connected sites. homeKey matches a domain to the
  // keywords checked from its checkpoint (serp_location when set, town
  // otherwise); homeLabel is the display name.
  const gscDomains = new Set((sites ?? []).map((s) => normaliseDomain(s.domain as string)));
  const watched = new Map<
    string,
    { gsc: boolean; homeKey: string | null; homeLabel: string | null; homeTownLower: string | null }
  >();
  for (const w of watchDomains) {
    const d = normaliseDomain(w.domain);
    const homeKey = (w.serp_location ?? w.location)?.split(",")[0].trim().toLowerCase() || null;
    // "Plaistow (E13)" when the checkpoint differs from the town, so two
    // same-named places stay tellable apart in overlap chips.
    const town = w.location?.trim();
    const checkpoint = w.serp_location?.split(",")[0].trim();
    const homeLabel = town
      ? checkpoint && checkpoint.toLowerCase() !== town.toLowerCase()
        ? `${town} (${checkpoint})`
        : town
      : checkpoint || null;
    watched.set(d, {
      gsc: gscDomains.has(d),
      homeKey,
      homeLabel,
      homeTownLower: town?.toLowerCase() ?? null,
    });
  }
  const watchedTotal = watched.size;
  const gscCount = [...watched.values()].filter((w) => w.gsc).length;
  // A single-site campaign has one checkpoint; offer it as the default for
  // hand-added keywords, so they're searched from the site's own area rather
  // than the whole UK by accident.
  const checkpoints = [...new Set(watchDomains.map((w) => w.serp_location?.trim()).filter(Boolean))];
  const defaultLocation = checkpoints.length === 1 ? (checkpoints[0] as string) : "United Kingdom";

  // Every check's metadata (date + error), with NO date bound: the latest
  // run must show however long ago it ran, and movement compares against the
  // run before it even when months separate the two. Rows here are tiny —
  // top_results, a top-100 json blob per row, is deliberately left out and
  // fetched below for just the dates actually displayed. Small campaigns ask
  // for their own keywords only; big ones page the org's rows and filter,
  // which is cheaper than a very long `in` list.
  type CheckMeta = {
    keyword_id: string;
    check_date: string;
    error: string | null;
    organic_count: number | null;
    search_location: string | null;
  };
  const checks = !keywords.length
    ? []
    : keywords.length <= SCOPED_MAX
      ? await fetchAllRows<CheckMeta>((from, to) =>
          c.supabase
            .from("serp_checks")
            .select("keyword_id, check_date, error, organic_count, search_location")
            .in("keyword_id", [...keywordIds])
            .order("check_date", { ascending: false })
            .order("id")
            .range(from, to),
        )
      : (
          await fetchAllRows<CheckMeta>((from, to) =>
            c.supabase
              .from("serp_checks")
              .select("keyword_id, check_date, error, organic_count, search_location")
              .eq("organisation_id", c.orgId)
              .order("check_date", { ascending: false })
              .order("id")
              .range(from, to),
          )
        ).filter((r) => keywordIds.has(r.keyword_id));

  // In-flight tasks for THIS campaign — drives the progress banner below.
  const queued = keywords.length
    ? await fetchAllRows<{ keyword_id: string }>((from, to) =>
        c.supabase
          .from("serp_task_queue")
          .select("keyword_id")
          .eq("organisation_id", c.orgId)
          .order("keyword_id")
          .range(from, to),
      )
    : [];
  const inFlight = queued.filter((r) => keywordIds.has(r.keyword_id)).length;

  // Today's second-source verifications (Serper top-20) — written by the
  // Verify button, shown as a badge on home-missing cards. Absent table
  // (migration not applied) just reads as empty.
  const verifyRows = keywords.length
    ? await fetchAllRows<{ keyword_id: string; rankings: { d: string; p: number }[] | null }>(
        (from, to) =>
          c.supabase
            .from("serp_check_attempts")
            .select("keyword_id, rankings")
            .eq("organisation_id", c.orgId)
            .eq("check_date", todayStr)
            .like("task_id", "serper:%")
            .order("id")
            .range(from, to),
      )
    : [];
  const verifiedBy = new Map(verifyRows.map((r) => [r.keyword_id, r.rankings ?? []]));
  const collectedToday = checks.filter((r) => r.check_date === todayStr).length;

  const latestCheck = new Map<
    string,
    { date: string; error: string | null; organicCount: number | null; searchLocation: string | null; top: TopResult[] }
  >();
  const prevCheckDate = new Map<string, string>(); // keyword -> the check before the latest
  for (const row of checks) {
    if (!latestCheck.has(row.keyword_id)) {
      latestCheck.set(row.keyword_id, {
        date: row.check_date,
        error: row.error,
        organicCount: row.organic_count ?? null,
        searchLocation: row.search_location ?? null,
        top: [],
      });
    } else if (!prevCheckDate.has(row.keyword_id) && !row.error) {
      prevCheckDate.set(row.keyword_id, row.check_date);
    }
  }

  // The SERP top-100 for each keyword's LATEST check — the only place the
  // heavy top_results column is pulled, and only for the dates on display.
  const displayDates = [...new Set([...latestCheck.values()].map((v) => v.date))];
  if (displayDates.length) {
    const topRows =
      keywords.length <= SCOPED_MAX
        ? await fetchAllRows<{ keyword_id: string; check_date: string; top_results: TopResult[] }>(
            (from, to) =>
              c.supabase
                .from("serp_checks")
                .select("keyword_id, check_date, top_results")
                .in("keyword_id", [...keywordIds])
                .in("check_date", displayDates)
                .order("id")
                .range(from, to),
          )
        : (
            await fetchAllRows<{ keyword_id: string; check_date: string; top_results: TopResult[] }>(
              (from, to) =>
                c.supabase
                  .from("serp_checks")
                  .select("keyword_id, check_date, top_results")
                  .eq("organisation_id", c.orgId)
                  .in("check_date", displayDates)
                  .order("id")
                  .range(from, to),
            )
          ).filter((r) => keywordIds.has(r.keyword_id));
    for (const row of topRows) {
      const check = latestCheck.get(row.keyword_id);
      if (check && check.date === row.check_date) check.top = row.top_results ?? [];
    }
  }
  const latestDates = [
    ...new Set([...[...latestCheck.values()].map((v) => v.date), ...prevCheckDate.values()]),
  ];
  const rankings = latestDates.length
    ? (
        await fetchAllRows<{ keyword_id: string; domain: string; position: number; url: string | null; check_date: string }>(
          (from, to) => {
            const query = c.supabase
              .from("serp_rankings")
              .select("keyword_id, domain, position, url, check_date");
            return (
              keywords.length <= SCOPED_MAX
                ? query.in("keyword_id", [...keywordIds])
                : query.eq("organisation_id", c.orgId)
            )
              .in("check_date", latestDates)
              .order("id")
              .range(from, to);
          },
        )
      ).filter((r) => keywordIds.has(r.keyword_id))
    : [];
  const rankingsByKeyword = new Map<string, { domain: string; position: number; url: string }[]>();
  const prevPosition = new Map<string, number>(); // "keywordId|domain" -> previous position
  // Keywords with at least one ranking row TODAY, for any org domain. A
  // successful check today with no rankings at all is the signature of a
  // collection pass whose rankings write failed — surfaced as a repair
  // button below.
  const rankedAnyToday = new Set<string>();
  for (const r of rankings) {
    if (r.check_date === todayStr) rankedAnyToday.add(r.keyword_id);
    // Rankings are recorded for every domain the organisation watches, so a
    // sister campaign's domains show up here — this campaign only cares
    // about its own.
    if (!watched.has(r.domain)) continue;
    if (r.check_date === prevCheckDate.get(r.keyword_id)) {
      prevPosition.set(`${r.keyword_id}|${r.domain}`, r.position);
      continue;
    }
    if (r.check_date !== latestCheck.get(r.keyword_id)?.date) continue;
    const list = rankingsByKeyword.get(r.keyword_id) ?? [];
    list.push({ domain: r.domain, position: r.position, url: r.url ?? "" });
    rankingsByKeyword.set(r.keyword_id, list);
  }
  for (const list of rankingsByKeyword.values()) list.sort((a, b) => a.position - b.position);

  // Per-keyword rollup: the town's own site vs other campaign sites (overlap).
  // Home = same checkpoint as the keyword AND, when the keyword names a
  // specific town ("lock change brownswood park"), that exact town — so a
  // sister site sharing the postcode (Finsbury Park, also N4) counts as
  // overlap there, while generic keywords ("locksmith near me") keep every
  // site at that checkpoint as home.
  // Branded terms: "{postcode} locksmith {town}" for each imported domain —
  // the network's business-name pattern. Derived from the domain list, so
  // keywords generated with the {postcode} pattern are recognised without
  // any per-keyword tagging.
  const brandSet = new Set<string>();
  for (const w of watchDomains) {
    const town = w.location?.trim().toLowerCase();
    if (!town) continue;
    // The checkpoint when it is still a district; otherwise the district
    // embedded in the domain name — migrated domains keep their brand.
    const fromCp = w.serp_location?.split(",")[0].trim().toLowerCase();
    const pc =
      fromCp && /^[a-z]{1,2}\d{1,2}[a-z]?$/.test(fromCp)
        ? fromCp
        : (w.domain.toLowerCase().match(/^([a-z]{1,2}\d{1,2})(?=[a-z])/)?.[1] ?? null);
    if (pc) brandSet.add(`${pc} locksmith ${town}`);
  }

  // Districts shared by several towns in this campaign have no safe
  // town-level fallback (their keywords cannot be split between towns), so
  // a thin result from one is as good as measurement gets — final, not
  // re-checkable.
  const districtTowns = buildDistrictTowns(watchDomains);

  const townOf = (locationName: string) => locationName.split(",")[0].trim().toLowerCase();
  const summarised = keywords.map((k) => {
    const check = latestCheck.get(k.id) ?? null;
    const ranked = rankingsByKeyword.get(k.id) ?? [];
    const town = townOf(k.location_name);
    let candidates = [...watched.entries()].filter(
      ([, w]) => w.homeKey === town || w.homeTownLower === town,
    );
    if (candidates.length === 0) {
      // The keyword's location was upgraded to a borough no domain carries —
      // match by the town named in the keyword text, longest name winning
      // ("bromley common" beats "bromley").
      const textAll = [...watched.entries()].filter(
        ([, w]) => w.homeTownLower && k.keyword.includes(w.homeTownLower),
      );
      const maxLen = Math.max(0, ...textAll.map(([, w]) => w.homeTownLower!.length));
      candidates = textAll.filter(([, w]) => w.homeTownLower!.length === maxLen);
    }
    let textMatches = candidates.filter(
      ([, w]) => w.homeTownLower && k.keyword.includes(w.homeTownLower),
    );
    // Longest town name wins inside the borough too — "pinner green" must
    // not also count the plain Pinner site as home.
    const tmMax = Math.max(0, ...textMatches.map(([, w]) => w.homeTownLower!.length));
    textMatches = textMatches.filter(([, w]) => w.homeTownLower!.length === tmMax);
    const homeSet = new Set((textMatches.length > 0 ? textMatches : candidates).map(([d]) => d));
    const home = ranked.find((r) => homeSet.has(r.domain)) ?? null;
    const overlap = ranked.filter((r) => !homeSet.has(r.domain) && watched.get(r.domain)?.homeKey);
    return {
      k,
      check,
      ranked,
      town,
      hasHome: homeSet.size > 0,
      homeSet,
      home,
      overlap,
      branded: brandSet.has(k.keyword),
    };
  });

  // The text filter narrows EVERYTHING — stat tiles and view counts included —
  // so filtering to e.g. "plaistow" turns the tiles into that slice's summary.
  const qFiltered = q
    ? summarised.filter(
        (s) => s.k.keyword.includes(q) || s.k.location_name.toLowerCase().includes(q),
      )
    : summarised;

  const checkedRows = qFiltered.filter((s) => s.check && !s.check.error);
  const todayRows = checkedRows.filter((s) => s.check?.date === todayStr);
  const withHome = checkedRows.filter((s) => s.hasHome);
  const homeCheckedToday = withHome.filter((s) => s.check?.date === todayStr);
  const homeRankTiles = [3, 10].map((cutoff) => {
    const ranksWithin = (s: (typeof withHome)[number]) => !!s.home && s.home.position <= cutoff;
    return {
      cutoff,
      latest: withHome.filter(ranksWithin).length,
      today: homeCheckedToday.filter(ranksWithin).length,
    };
  });
  const homeMissing = withHome.filter((s) => !s.home).length;
  const overlapRows = checkedRows.filter((s) => s.overlap.length > 0).length;

  const visible = qFiltered.filter((s) => {
    if (view === "missing") return s.hasHome && s.check && !s.check.error && !s.home;
    if (view === "overlap") return s.overlap.length > 0;
    if (view === "failed") return Boolean(s.check?.error);
    if (view === "branded") return s.branded;
    return true;
  });
  // Order: keywords come A–Z from the query; position sorts put #1s first
  // and push unranked/unchecked rows to the bottom.
  if (sort === "best") {
    visible.sort(
      (a, b) =>
        (a.ranked[0]?.position ?? 999) - (b.ranked[0]?.position ?? 999) ||
        a.k.keyword.localeCompare(b.k.keyword),
    );
  } else if (sort === "home") {
    visible.sort(
      (a, b) =>
        (a.home?.position ?? 999) - (b.home?.position ?? 999) ||
        a.k.keyword.localeCompare(b.k.keyword),
    );
  } else if (sort === "sites") {
    visible.sort(
      (a, b) => b.ranked.length - a.ranked.length || a.k.keyword.localeCompare(b.k.keyword),
    );
  } else if (sort === "volume") {
    visible.sort(
      (a, b) =>
        (volumeByKeyword.get(b.k.keyword) ?? -1) - (volumeByKeyword.get(a.k.keyword) ?? -1) ||
        a.k.keyword.localeCompare(b.k.keyword),
    );
  }

  // Every link keeps the selected campaign — it is the page's outermost scope.
  const linkParams = (overrides: Record<string, string>) => {
    const merged: Record<string, string> = {
      campaign: campaignId,
      ...(q ? { q } : {}),
      ...(view !== "all" ? { view } : {}),
      ...(sort !== "az" ? { sort } : {}),
      ...overrides,
    };
    for (const key of Object.keys(merged)) if (!merged[key]) delete merged[key];
    const qs = new URLSearchParams(merged).toString();
    return `/rank-tracker${qs ? `?${qs}` : ""}`;
  };
  const viewLink = (v: string, label: string, count?: number) => (
    <Link
      href={linkParams({ view: v === "all" ? "" : v })}
      className={`rounded-md px-2 py-1 ${view === v ? "bg-page font-medium text-series-1" : "text-ink-2 hover:text-ink"}`}
    >
      {label}
      {count !== undefined && <span className="ml-1 tnum text-muted">{count}</span>}
    </Link>
  );
  const sortLink = (s: string, label: string) => (
    <Link
      href={linkParams({ sort: s === "az" ? "" : s })}
      className={`rounded-md px-2 py-1 ${sort === s ? "bg-page font-medium text-series-1" : "text-ink-2 hover:text-ink"}`}
    >
      {label}
    </Link>
  );

  return (
    <div>
      <PageHeader
        title="Rank tracker"
        subtitle={`${campaign.name} — one SERP check per keyword covers all ${watchedTotal} domains in this campaign at once. Checks run this campaign only, and only when you press “Check rankings now” — nothing runs on a schedule.`}
      >
        <span className="inline-flex items-center gap-2">
          {keywords.length > 0 && (
            <a
              href={`/api/rank-tracker/export${(() => {
                const p = new URLSearchParams({
                  campaign: campaignId,
                  ...(q ? { q } : {}),
                  ...(view !== "all" ? { view } : {}),
                  ...(sort !== "az" ? { sort } : {}),
                }).toString();
                return p ? `?${p}` : "";
              })()}`}
              title="Exports exactly what you're viewing — campaign, filter, view and order included"
              className="rounded-md border border-edge px-3 py-1.5 text-sm font-medium text-ink hover:bg-page"
            >
              Export CSV{q || view !== "all" ? " (filtered)" : ""}
            </a>
          )}
          <RankCheckButton key={campaignId} keywordCount={keywords.length} campaignId={campaignId} inFlight={inFlight} />
        </span>
      </PageHeader>

      {/* ── Campaign switcher ── */}
      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted">Campaign</span>
        {campaigns.map((x) => (
          <Link
            key={x.id}
            href={`/rank-tracker?campaign=${x.id}`}
            className={`rounded-md border px-2 py-1 ${
              x.id === campaignId
                ? "border-series-1 bg-page font-medium text-series-1"
                : "border-edge text-ink-2 hover:text-ink"
            }`}
          >
            {x.name}
          </Link>
        ))}
        <details className="relative">
          <summary className="cursor-pointer select-none rounded-md border border-edge px-2 py-1 text-muted hover:text-ink">
            + New
          </summary>
          <div className="absolute left-0 z-10 mt-1 w-max rounded-md border border-edge bg-surface p-3 shadow-lg">
            {newCampaignForm}
          </div>
        </details>
      </div>

      {typeof params.migrated === "string" && (
        <Card className="mb-4 border-good/40 p-3 text-sm text-ink">
          <span className="font-medium">Checkpoints migrated:</span>{" "}
          <span className="tnum">{params.migrated}</span> domains and{" "}
          <span className="tnum">
            {typeof params.kwmigrated === "string" ? params.kwmigrated : 0}
          </span>{" "}
          keywords now use town-level geo-targets ({typeof params.unchanged === "string" ? params.unchanged : 0}{" "}
          domains unchanged — already town-level, shared by several towns, or no resolvable town).
          Keywords not yet checked today pick the new locations up on the next “Check rankings
          now”; keywords already checked today re-check under them from tomorrow.
        </Card>
      )}

      {typeof params.kwpinned === "string" && (
        <Card className="mb-4 border-good/40 p-3 text-sm text-ink">
          <span className="font-medium">Pinned to boroughs:</span>{" "}
          <span className="tnum">{params.kwpinned}</span> keywords and{" "}
          <span className="tnum">{typeof params.pinned === "string" ? params.pinned : 0}</span>{" "}
          checkpoints now measure from a fixed borough geo-target
          {typeof params.kwskipped === "string" && params.kwskipped !== "0" ? (
            <>
              {" "}
              (<span className="tnum">{params.kwskipped}</span> keywords kept their location —
              town shared by two boroughs or nothing resolved)
            </>
          ) : null}
          . All future checks run as mobile searches. Press &ldquo;Check rankings now&rdquo; to
          re-baseline everything on the new measurement.
        </Card>
      )}

      {inFlight > 0 && (
        <Card className="mb-4 border-series-1/40 p-3 text-sm text-ink">
          <span className="font-medium">Rank check in progress:</span>{" "}
          <span className="tnum">
            {collectedToday} of {keywords.length} keywords collected · {inFlight} still processing
            at DataForSEO.
          </span>{" "}
          <span className="text-ink-2">
            This page refreshes while checks are queued. Each keyword shows its latest check,
            including its previous result until a new check arrives.
          </span>
        </Card>
      )}

      {(() => {
        const bad = keywords.filter((k) => k.location_valid === false);
        const unchecked = keywords.filter((k) => k.location_valid === null);
        if (bad.length === 0 && unchecked.length === 0) return null;
        const recheck = (
          <form action={revalidateLocations} className="mt-2">
            <input type="hidden" name="campaign" value={campaignId} />
            <PendingButton
              pendingLabel="Checking locations…"
              className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
            >
              Check every location against DataForSEO
            </PendingButton>
          </form>
        );
        // Nothing has been verified yet — keywords added before locations
        // were resolved on the way in. Free to check, and it settles whether
        // the campaign is pointed at the right places.
        if (bad.length === 0) {
          return (
            <Card className="mb-4 p-3 text-sm text-ink">
              <span className="font-medium">
                {unchecked.length} {unchecked.length === 1 ? "keyword hasn't" : "keywords haven't"}{" "}
                had their search location verified.
              </span>{" "}
              <span className="text-ink-2">
                They were added before locations were resolved on import. Checking is free and
                takes a second — it rewrites each one to the exact name DataForSEO uses and flags
                any it doesn&rsquo;t recognise.
              </span>
              {recheck}
            </Card>
          );
        }
        // Locations Google will never be asked from. Worth stopping for: the
        // checks fail rather than returning the wrong town, but a run spent
        // on them is a run wasted.
        const names = [...new Set(bad.map((k) => k.location_name))];
        return (
          <Card className="mb-4 border-critical/40 p-3 text-sm text-ink">
            <span className="font-medium text-critical">
              {bad.length} {bad.length === 1 ? "keyword is" : "keywords are"} set to search from a
              location DataForSEO doesn&rsquo;t recognise
            </span>{" "}
            <span className="text-ink-2">
              ({names.slice(0, 4).join(" · ")}
              {names.length > 4 ? ` · +${names.length - 4} more` : ""}) — those checks will fail.
              Re-import the domain with a postcode district as its third column (e.g.
              &ldquo;domain, Bickley, BR1&rdquo;) and generate again, or re-add the keywords with a
              location spelled the way DataForSEO lists it.
              {unchecked.length > 0 &&
                ` ${unchecked.length} more haven't been checked at all yet.`}
            </span>
            {recheck}
          </Card>
        );
      })()}

      {keywords.length > 0 && (
        <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-5">
          <StatTile
            label={q ? `Keywords matching “${q}”` : "Keywords tracked"}
            value={String(qFiltered.length)}
            detail={`${todayRows.length} checked today (UTC) · ${checkedRows.length - todayRows.length} showing earlier checks`}
          />
          {homeRankTiles.map(({ cutoff, latest, today }) => (
            <StatTile
              key={cutoff}
              label={`Home site in top ${cutoff}`}
              value={withHome.length ? `${latest} / ${withHome.length}` : "—"}
              detail={`Latest checks · Today (UTC): ${today} of ${homeCheckedToday.length}`}
            />
          ))}
          <StatTile label="Home site not ranking" value={String(homeMissing)} detail={`${homeCheckedToday.filter((s) => !s.home).length} missing in today’s checks`} />
          <StatTile label="Keywords with overlap" value={String(overlapRows)} detail={`${todayRows.filter((s) => s.overlap.length > 0).length} with overlap in today’s checks`} />
        </div>
      )}

      {keywords.length === 0 ? (
        <EmptyState
          title={`No keywords in “${campaign.name}” yet`}
          body="Import this campaign's domains with their towns below, add keyword patterns, and the full keyword list generates itself. For a single site, import the one domain and add your handful of keywords by hand."
        />
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            {viewLink("all", "All", summarised.length)}
            {viewLink("missing", "Home site missing", homeMissing)}
            {viewLink("overlap", "Overlap", overlapRows)}
            {brandSet.size > 0 && viewLink("branded", "Branded", qFiltered.filter((s) => s.branded).length)}
            {viewLink("failed", "Failed checks", summarised.filter((s) => s.check?.error).length)}
            {(() => {
              const failedToday = checks.filter((r) => r.error && r.check_date === todayStr).length;
              return failedToday > 0 ? (
                <form action={retryFailedChecks}>
                  <input type="hidden" name="campaign" value={campaignId} />
                  <PendingButton
                    pendingLabel="Unlocking…"
                    className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
                  >
                    Retry {failedToday} failed (then press Check rankings now)
                  </PendingButton>
                </form>
              ) : null;
            })()}
            {(() => {
              if (watchedTotal === 0) return null;
              // Deliberate re-roll: Google can serve a full-size SERP that
              // still misses sites another serve ranks #1 (proven by live
              // probes), so a zero is only FINAL when the fallback already
              // measured it from elsewhere, or the keyword is unsplittable.
              // Convergence is the pressing finger: genuine zeros come back
              // as zeros and the number stabilises.
              const finalToday = (s: (typeof summarised)[number]) =>
                Boolean(s.check!.searchLocation && s.check!.searchLocation !== s.k.location_name) ||
                unsplittableOnDistrict(districtTowns, s.k.keyword, s.k.location_name);
              const homeMissingToday = summarised.filter(
                (s) =>
                  s.hasHome &&
                  s.check &&
                  !s.check.error &&
                  s.check.date === todayStr &&
                  !s.home &&
                  !finalToday(s),
              ).length;
              return homeMissingToday > 0 ? (
                <form action={recheckHomeMissing}>
                  <input type="hidden" name="campaign" value={campaignId} />
                  <PendingButton
                    pendingLabel="Unlocking…"
                    className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
                  >
                    Re-check {homeMissingToday} home-missing today (then press Check rankings now)
                  </PendingButton>
                </form>
              ) : null;
            })()}
            {(() => {
              if (watchedTotal === 0) return null;
              const missing = keywords.filter((k) => {
                const check = latestCheck.get(k.id);
                if (!check || check.error || check.date !== todayStr || rankedAnyToday.has(k.id)) return false;
                // Deliberate re-roll — only fallback-measured and
                // unsplittable keywords are final (mirrors the action).
                const final =
                  Boolean(check.searchLocation && check.searchLocation !== k.location_name) ||
                  unsplittableOnDistrict(districtTowns, k.keyword, k.location_name);
                return !final;
              }).length;
              return missing > 0 ? (
                <form action={recheckMissingRankings}>
                  <input type="hidden" name="campaign" value={campaignId} />
                  <PendingButton
                    pendingLabel="Unlocking…"
                    className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
                  >
                    Re-check {missing} with no rankings recorded (then press Check rankings now)
                  </PendingButton>
                </form>
              ) : null;
            })()}
            {(() => {
              const relocated = keywords.filter((k) => {
                const check = latestCheck.get(k.id);
                return (
                  check &&
                  !check.error &&
                  check.date === todayStr &&
                  check.searchLocation &&
                  check.searchLocation !== k.location_name
                );
              }).length;
              return relocated > 0 ? (
                <form action={recheckRelocated}>
                  <input type="hidden" name="campaign" value={campaignId} />
                  <PendingButton
                    pendingLabel="Unlocking…"
                    className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
                  >
                    Re-check {relocated} measured from an old location (then press Check rankings
                    now)
                  </PendingButton>
                </form>
              ) : null;
            })()}
            {(() => {
              const unverified = summarised.filter(
                (s) =>
                  s.hasHome &&
                  s.check &&
                  !s.check.error &&
                  s.check.date === todayStr &&
                  !s.home &&
                  !verifiedBy.has(s.k.id),
              ).length;
              return unverified > 0 ? (
                <form action={verifySecondSource}>
                  <input type="hidden" name="campaign" value={campaignId} />
                  <PendingButton
                    pendingLabel="Verifying via 2nd source…"
                    className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
                  >
                    Verify {Math.min(unverified, 100)} home-missing via 2nd source
                    {unverified > 100 ? ` (${unverified} total — press again for the rest)` : ""}
                  </PendingButton>
                </form>
              ) : null;
            })()}
            {(() => {
              const missingVol = new Set(
                keywords.filter((k) => !volumeByKeyword.has(k.keyword)).map((k) => k.keyword),
              ).size;
              return missingVol > 0 ? (
                <form action={fetchVolumesAction}>
                  <input type="hidden" name="campaign" value={campaignId} />
                  <PendingButton
                    pendingLabel="Fetching volumes…"
                    className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
                  >
                    Fetch search volumes ({missingVol} keywords, pennies)
                  </PendingButton>
                </form>
              ) : null;
            })()}
            <span className="ml-auto flex items-center gap-2">
              <form method="GET" className="flex items-center gap-2">
                <input type="hidden" name="campaign" value={campaignId} />
                {view !== "all" && <input type="hidden" name="view" value={view} />}
                {sort !== "az" && <input type="hidden" name="sort" value={sort} />}
                <input
                  type="search"
                  enterKeyHint="search"
                  name="q"
                  defaultValue={q}
                  placeholder="Filter by keyword or town… (Enter to apply)"
                  className={`${input} w-64`}
                  aria-label="Filter keywords"
                />
              </form>
              {q && (
                <Link
                  href={linkParams({ q: "" })}
                  className="whitespace-nowrap rounded-md border border-edge px-2 py-1 text-sm font-medium text-ink-2 hover:text-ink"
                >
                  Clear “{q.length > 14 ? `${q.slice(0, 14)}…` : q}” ✕
                </Link>
              )}
            </span>
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted">Order by</span>
            {sortLink("az", "A–Z")}
            {sortLink("best", "Best position")}
            {sortLink("home", "Home position")}
            {sortLink("sites", "Sites ranking")}
            {volumeByKeyword.size > 0 && sortLink("volume", "Volume")}
          </div>

          <div className="space-y-3">
            {visible.slice(0, limit).map(({ k, check, ranked, hasHome, homeSet, home, overlap }, cardIndex) => {
              const rankedDomains = new Set(ranked.map((r) => r.domain));
              const notRankingCount = watchedTotal - rankedDomains.size;
              const isOpen = openId === k.id;
              const isHome = (domain: string) => homeSet.has(domain);
              return (
                <div key={k.id} id={`kw-${k.id}`}>
                <Card className="p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      {/* Position in the CURRENT view (filter + sort), so
                          "no. 47" is meaningful in context and re-numbers as
                          the filters change. */}
                      <span className="tnum mr-1.5 text-xs text-muted">{cardIndex + 1}.</span>
                      <span className="text-sm font-semibold text-ink">{k.keyword}</span>
                      <span
                        className={`ml-2 text-xs ${k.location_valid === false ? "text-critical" : "text-muted"}`}
                        title={`Google searched from ${k.location_name}`}
                      >
                        from {k.location_name}
                        {k.location_valid === false && " ⚠ not a DataForSEO location"}
                      </span>
                      {volumeByKeyword.has(k.keyword) && (
                        <span
                          className="tnum ml-2 text-xs text-muted"
                          title="Google Ads average monthly searches, UK-wide"
                        >
                          {volumeByKeyword.get(k.keyword) ?? 0}/mo
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-xs text-ink-2">
                      {check ? (
                        check.error ? (
                          <Badge tone="critical">check failed</Badge>
                        ) : (
                          <>
                            {hasHome &&
                              (home ? (
                                <Badge tone={positionTone(home.position)}>home #{home.position}</Badge>
                              ) : (
                                <Badge tone="warning">home site not ranking</Badge>
                              ))}
                            {hasHome &&
                              !home &&
                              verifiedBy.has(k.id) &&
                              (() => {
                                const hit = (verifiedBy.get(k.id) ?? [])
                                  .filter((r) => homeSet.has(r.d))
                                  .sort((a, b) => a.p - b.p)[0];
                                return hit ? (
                                  <Badge tone="good">2nd source: home #{hit.p}</Badge>
                                ) : (
                                  <span className="text-muted">2nd source: absent from returned results</span>
                                );
                              })()}
                            <span className="tnum">
                              {ranked.length} of {watchedTotal} rank
                            </span>
                            {check.organicCount !== null && check.organicCount < THIN_SERP_THRESHOLD && (
                              <Badge tone="warning">thin SERP · {check.organicCount} results</Badge>
                            )}
                            {check.searchLocation && check.searchLocation !== k.location_name && (
                              <span
                                className="text-muted"
                                title={`District SERP was too thin — this check was fetched from ${check.searchLocation}`}
                              >
                                via {check.searchLocation.split(",")[0]}
                              </span>
                            )}
                            <span className="text-muted">checked {check.date}</span>
                          </>
                        )
                      ) : (
                        <Badge tone="neutral">not checked yet</Badge>
                      )}
                      <form action={deleteKeyword}>
                        <input type="hidden" name="id" value={k.id} />
                        <PendingButton pendingLabel="…" className="text-muted hover:text-critical">
                          remove
                        </PendingButton>
                      </form>
                    </div>
                  </div>

                  {check?.error && (
                    <p className="mt-2 text-xs text-critical">
                      {check.error} — check the location matches a DataForSEO location name (e.g.
                      “Bromley,England,United Kingdom”).
                    </p>
                  )}

                  {ranked.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {(isOpen ? ranked : ranked.slice(0, 20)).map((r) => {
                        const path = urlPath(r.url);
                        return (
                        <span
                          key={r.domain}
                          title={r.url}
                          className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs ${
                            isHome(r.domain) ? "border-series-1" : "border-edge"
                          }`}
                        >
                          <Badge tone={positionTone(r.position)}>#{r.position}</Badge>
                          {(() => {
                            const prev = prevPosition.get(`${k.id}|${r.domain}`);
                            if (prev !== undefined && prev !== r.position) {
                              return prev > r.position ? (
                                <span className="tnum font-medium text-delta-good">▲{prev - r.position}</span>
                              ) : (
                                <span className="tnum font-medium text-critical">▼{r.position - prev}</span>
                              );
                            }
                            if (prev === undefined && prevCheckDate.has(k.id)) {
                              return <span className="font-medium text-series-1">new</span>;
                            }
                            return null;
                          })()}
                          <span className="text-ink-2">{r.domain}</span>
                          {path && (
                            <span className="max-w-[12rem] truncate text-muted">{path}</span>
                          )}
                          {isHome(r.domain) && <span className="font-medium text-series-1">home</span>}
                          {!isHome(r.domain) && watched.get(r.domain)?.homeLabel && (
                            <span className="text-muted">
                              from {watched.get(r.domain)!.homeLabel}
                            </span>
                          )}
                        </span>
                        );
                      })}
                      {!isOpen && ranked.length > 20 && (
                        <span className="self-center text-xs text-muted">
                          +{ranked.length - 20} more in details ↓
                        </span>
                      )}
                    </div>
                  )}
                  {overlap.length > 0 && (
                    <p className="mt-1.5 text-xs text-ink-2">
                      Overlap: {overlap.length} other campaign {overlap.length === 1 ? "site ranks" : "sites rank"} in
                      this town&rsquo;s SERP.
                    </p>
                  )}

                  {check &&
                    !check.error &&
                    (isOpen ? (
                      <div className="mt-2.5 text-xs text-ink-2">
                        {check.top.length > 0 && (
                          <ol className="mt-2 space-y-0.5">
                            {check.top.map((t) => (
                              <li key={t.position} className="truncate">
                                <span className="tnum font-medium text-ink">#{t.position}</span>{" "}
                                <span className={watched.has(t.domain) ? "font-semibold text-series-1" : ""}>
                                  {t.domain}
                                </span>
                                {urlPath(t.url) && (
                                  <span className="text-muted">{urlPath(t.url)}</span>
                                )}{" "}
                                <span className="text-muted">— {t.title}</span>
                              </li>
                            ))}
                          </ol>
                        )}
                        <div className="mt-2">
                          <div className="mb-1 font-medium text-ink">
                            Absent from the returned organic results ({notRankingCount}):
                          </div>
                          <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-2 lg:grid-cols-4">
                            {[...watched.keys()]
                              .filter((d) => !rankedDomains.has(d))
                              .map((d) => (
                                <span key={d} className="truncate text-muted">
                                  {d}
                                </span>
                              ))}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <Link
                        href={`/rank-tracker?${new URLSearchParams({
                          campaign: campaignId,
                          ...(q ? { q } : {}),
                          ...(view !== "all" ? { view } : {}),
                          ...(sort !== "az" ? { sort } : {}),
                          ...(limit !== DISPLAY_STEP ? { limit: String(limit) } : {}),
                          open: k.id,
                        })}#kw-${k.id}`}
                        className="mt-2.5 block text-xs text-muted hover:text-ink"
                      >
                        Top of the SERP · {notRankingCount} watched domains not ranking →
                      </Link>
                    ))}
                </Card>
                </div>
              );
            })}
            {visible.length > limit && (
              <p className="text-xs text-muted">
                Showing {limit} of {visible.length} —{" "}
                <Link
                  href={`/rank-tracker?${new URLSearchParams({
                    campaign: campaignId,
                    ...(q ? { q } : {}),
                    ...(view !== "all" ? { view } : {}),
                    ...(sort !== "az" ? { sort } : {}),
                    limit: String(limit + DISPLAY_STEP),
                  })}`}
                  className="font-medium text-series-1 hover:underline"
                >
                  show {Math.min(DISPLAY_STEP, visible.length - limit)} more
                </Link>{" "}
                or use the filter box to narrow down.
              </p>
            )}
          </div>
        </>
      )}

      {/* ── Setup (everything here applies to the selected campaign) ── */}
      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card className="p-4">
          <div className="mb-2 text-sm font-medium text-ink">
            1 · Import domains with their towns
            <span className="ml-2 text-xs font-normal text-muted">
              {watchDomains.length} in {campaign.name}
              {gscCount > 0 && ` · ${gscCount} GSC-connected`}
            </span>
          </div>
          <form action={addDomains} className="space-y-2">
            <input type="hidden" name="campaign" value={campaignId} />
            <textarea
              name="domains"
              required
              rows={6}
              placeholder={"domain, town — and optionally a third column for WHERE to check from\n(postcode district works best):\nbr1locksmithbickley.co.uk, Bickley, BR1\nboltfix-locksmiths.co.uk, Croydon\nshield-locksmiths.co.uk\tKingston upon Thames\tKT1"}
              className={`${input} w-full font-mono text-xs`}
              aria-label="Domains with towns, one per line"
            />
            <PendingButton pendingLabel="Importing…" className={primaryBtn}>
              Import domains
            </PendingButton>
            <p className="text-xs text-muted">
              The town words the keywords (&ldquo;locksmith bickley&rdquo;); the optional third
              column is where Google is queried from — a postcode district like BR1 is the most
              precise and covers small areas DataForSEO has no town entry for. London boroughs
              (Lewisham, Hackney…) resolve automatically. Tabs, commas or a space all separate
              columns; re-importing a domain updates it; everything is validated as you import.
            </p>
          </form>
          <details className="mt-3 text-xs text-ink-2">
            <summary className="cursor-pointer select-none text-muted hover:text-ink">
              How the search location is decided
            </summary>
            <div className="mt-2 space-y-1.5">
              <p>
                DataForSEO accepts about 7,700 UK locations and matches the name{" "}
                <em>exactly</em>. Whatever you type is resolved against that list when you import,
                and the canonical name it comes back with is what gets stored and searched from —
                so the location is settled before any check is paid for, not guessed at during one.
              </p>
              <p>
                <span className="font-medium text-ink">Postcode districts are the safest.</span>{" "}
                BR1, E13, KT1 are all listed and unambiguous. Plenty of real places aren&rsquo;t on
                the list at all — Bickley, Plaistow and Kingston upon Thames have no entry — so a
                postcode district is the only way to search from them.
              </p>
              <p>
                <span className="font-medium text-ink">Boroughs resolve themselves.</span>{" "}
                &ldquo;Lewisham&rdquo; becomes &ldquo;London Borough of Lewisham&rdquo;, and
                &ldquo;Kensington and Chelsea&rdquo; the Royal Borough — you don&rsquo;t need the
                long form.
              </p>
              <p>
                <span className="font-medium text-ink">Shared names need spelling out.</span>{" "}
                Around 785 names cover more than one place (Richmond, Sheffield, Wakefield). Rather
                than pick one for you, those are flagged as unresolved — give the full form
                (&ldquo;Richmond,Greater London,England,United Kingdom&rdquo;) or a postcode
                district instead.
              </p>
            </div>
          </details>
          <form action={migrateCheckpointsToTowns} className="mt-3">
            <input type="hidden" name="campaign" value={campaignId} />
            <PendingButton
              pendingLabel="Migrating checkpoints…"
              className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
            >
              Switch checkpoints to town level (recommended)
            </PendingButton>
            <p className="mt-1 text-xs text-muted">
              Postcode-district geo-targets often draw a degraded, directory-only SERP that no real
              user sees. This moves every district checkpoint (and its keywords) to the town&rsquo;s
              own geo-target where one resolves; districts without one keep their checkpoint and
              rely on the thin-SERP fallback instead. Safe to press again any time.
            </p>
          </form>
          <form action={pinToBoroughs} className="mt-3">
            <input type="hidden" name="campaign" value={campaignId} />
            <PendingButton
              pendingLabel="Pinning to boroughs…"
              className="rounded-md border border-edge px-2 py-1 text-sm font-medium text-series-1 hover:bg-page"
            >
              Pin every keyword to its borough (most consistent)
            </PendingButton>
            <p className="mt-1 text-xs text-muted">
              Boroughs are big, high-confidence geo-targets Google always serves a full SERP for,
              and one fixed vantage per area means run-to-run movement is rank movement, not
              vantage movement. Ambiguous towns that two boroughs share keep their current
              location. Checks are also posted as <span className="font-medium">mobile</span>{" "}
              searches from now on — the view most real local searchers get. Safe to press again
              any time.
            </p>
          </form>
          {watchDomains.some((w) => w.location_valid === false) && (
            <p className="mt-2 text-xs text-critical">
              {watchDomains.filter((w) => w.location_valid === false).length} imported{" "}
              {watchDomains.filter((w) => w.location_valid === false).length === 1
                ? "town isn't a"
                : "towns aren't"}{" "}
              recognised DataForSEO location (marked ⚠ below) — re-import those rows with a
              postcode district as a third column (e.g. &ldquo;domain, Bickley, BR1&rdquo;) before
              generating keywords. The keyword wording keeps the town; only the checkpoint changes.
            </p>
          )}
          {watchDomains.length > 0 && (
            <details className="mt-3 text-xs text-ink-2">
              <summary className="cursor-pointer select-none text-muted hover:text-ink">
                Manage imported domains ({watchDomains.length})
              </summary>
              <div className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2">
                {watchDomains.map((w) => (
                  <form key={w.id} action={deleteDomain} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {w.domain}
                      {(() => {
                        // serp_location holds the canonical DataForSEO name;
                        // only its first segment is worth showing, and only
                        // when it differs from the town.
                        const checkpoint = w.serp_location?.split(",")[0].trim();
                        const town = w.location?.trim();
                        if (!town && !checkpoint) return null;
                        const differs = checkpoint && checkpoint.toLowerCase() !== town?.toLowerCase();
                        return (
                          <span
                            className={w.location_valid === false ? "text-critical" : "text-muted"}
                            title={w.serp_location ? `Searched from ${w.serp_location}` : undefined}
                          >
                            {" "}· {town ?? checkpoint}
                            {town && differs && ` (from ${checkpoint})`}
                            {w.location_valid === false && " ⚠"}
                          </span>
                        );
                      })()}
                    </span>
                    <input type="hidden" name="id" value={w.id} />
                    <PendingButton pendingLabel="…" className="text-muted hover:text-critical">
                      remove
                    </PendingButton>
                  </form>
                ))}
              </div>
            </details>
          )}
        </Card>

        <Card className="p-4">
          <div className="mb-2 text-sm font-medium text-ink">2 · Generate keywords from patterns</div>
          <form action={generateKeywords} className="space-y-2">
            <input type="hidden" name="campaign" value={campaignId} />
            <textarea
              name="patterns"
              required
              rows={6}
              placeholder={"One pattern per line — {location} becomes each town, {postcode} its district:\nlocksmith {location}\nlocksmith in {location}\nemergency locksmith {location}\n{postcode} locksmith {location}\nlocksmith near me"}
              className={`${input} w-full font-mono text-xs`}
              aria-label="Keyword patterns, one per line"
            />
            <div className="flex flex-wrap items-center gap-2">
              <input
                name="suffix"
                defaultValue="England,United Kingdom"
                className={`${input} w-64`}
                aria-label="Location suffix"
                title="Appended to each town to form the DataForSEO location"
              />
              <PendingButton pendingLabel="Generating…" className={primaryBtn}>
                Generate keywords
              </PendingButton>
            </div>
            <p className="text-xs text-muted">
              Every pattern is generated for every town in this campaign and checked FROM that town
              — “near me” style patterns too. 5 patterns × 292 towns = 1,460 keywords; 5 patterns × 1 town = 5 keywords.
              DataForSEO charges one extra SERP page per check for poisoned-result verification. Existing keywords are never
              duplicated. “{"{postcode}"} locksmith {"{location}"}” builds each site&rsquo;s brand
              name (“cr8 locksmith purley”) — those show under the <b>Branded</b> view above.
            </p>
          </form>
          <details className="mt-3 text-xs text-ink-2">
            <summary className="cursor-pointer select-none text-muted hover:text-ink">
              Add one-off keywords manually / clear all
            </summary>
            <form action={addKeywords} className="mt-2 space-y-2">
              <input type="hidden" name="campaign" value={campaignId} />
              <textarea
                name="keywords"
                rows={3}
                placeholder={"one keyword per line"}
                className={`${input} w-full font-mono text-xs`}
                aria-label="Keywords, one per line"
              />
              <div className="flex flex-wrap items-center gap-2">
                <input
                  name="location"
                  defaultValue={defaultLocation}
                  className={`${input} w-80`}
                  aria-label="Search location"
                  title="Where Google is queried from — resolved against DataForSEO's location list when you add the keywords"
                />
                <PendingButton pendingLabel="Adding…" className={primaryBtn}>
                  Add keywords
                </PendingButton>
              </div>
              <p className="text-muted">
                Searched from{" "}
                <span className="font-medium text-ink">{defaultLocation}</span> unless you change
                it. A postcode district (BR1) or a borough name works; anything unrecognised is
                flagged above rather than checked.
              </p>
            </form>
            <form action={deleteAllKeywords} className="mt-2">
              <input type="hidden" name="campaign" value={campaignId} />
              <PendingButton pendingLabel="Deleting…" className="text-critical hover:underline">
                Delete every keyword in {campaign.name} (its ranking history goes with them)
              </PendingButton>
            </form>
          </details>
        </Card>
      </div>

      <details className="mt-4 text-xs text-ink-2">
        <summary className="cursor-pointer select-none text-muted hover:text-ink">
          Campaign settings — rename or delete “{campaign.name}”
        </summary>
        <div className="mt-2 flex flex-wrap items-center gap-6">
          <form action={renameCampaign} className="flex flex-wrap items-center gap-2">
            <input type="hidden" name="campaign" value={campaignId} />
            <input
              name="name"
              required
              maxLength={80}
              defaultValue={campaign.name}
              className={`${input} w-64`}
              aria-label="Campaign name"
            />
            <PendingButton pendingLabel="Saving…" className="font-medium text-series-1 hover:underline">
              Rename
            </PendingButton>
          </form>
          <form action={deleteCampaign}>
            <input type="hidden" name="campaign" value={campaignId} />
            <PendingButton pendingLabel="Deleting…" className="text-critical hover:underline">
              Delete this campaign — {watchDomains.length} domains, {keywords.length} keywords and
              all of their ranking history
            </PendingButton>
          </form>
        </div>
      </details>
    </div>
  );
}
