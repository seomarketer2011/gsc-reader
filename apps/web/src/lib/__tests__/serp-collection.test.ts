import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, expect, it, vi } from "vitest";
import { collectSerpResults } from "../engine/serp";
import { homeAbsenceView, homeRanksWithin, rankViews } from "../engine/rank-views";

const target = "BR2,England,United Kingdom";
async function collect(status: number, retryCount = 0, echo = true, claimWon = true) {
  const row = { id: "row", task_id: "task", keyword_id: "kw", posted_at: new Date().toISOString(),
    request_keyword: "locksmith", request_location: target, retry_count: retryCount };
  const calls: { table: string; op: string; value: unknown }[] = [];
  const service = { from(table: string) {
    let op = "select";
    const builder = {
      select: () => builder, eq: () => builder, in: () => builder, order: () => builder,
      range: () => Promise.resolve({ data: [row], error: null }),
      update(value: unknown) { op = "update"; calls.push({ table, op, value }); return builder; },
      upsert(value: unknown) { calls.push({ table, op: "upsert", value }); return builder; },
      delete() { calls.push({ table, op: "delete", value: null }); return builder; },
      then(resolve: (result: unknown) => void) { resolve({ error: null, data: claimWon ? [{ id: "row" }] : [] }); },
    };
    return builder;
  } } as unknown as SupabaseClient;
  const posts: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (url.endsWith("/tasks_ready")) return Response.json({ tasks: [{ result: [{ id: "task" }] }] });
    if (url.endsWith("/task_post")) {
      posts.push(...JSON.parse(String(options.body)));
      return Response.json({ tasks: [{ id: "replacement", status_code: 20100 }] });
    }
    return Response.json({ tasks: [{ status_code: status, data: { location_name: target, resolve_poisoned_results: echo },
      result: [{ items: [{ type: "organic", domain: "unwatched.example", rank_group: 1 }] }] }] });
  });
  const progress = await collectSerpResults(service, "org", []);
  return { progress, calls, posts };
}

afterEach(() => vi.unstubAllGlobals());

it("requeues a timed-out task with its original request and retains the queue row", async () => {
  const { posts, calls, progress } = await collect(50401);
  expect(posts).toEqual([expect.objectContaining({ keyword: "locksmith", location_name: target,
    resolve_poisoned_results: true, device: "mobile" })]);
  expect(calls.some((c) => c.op === "delete" || c.table === "serp_checks")).toBe(false);
  expect(progress.remaining).toBe(1);
});

it("does not double-post if another collector claimed the retry", async () => {
  const { posts, calls } = await collect(50401, 0, true, false);
  expect(posts).toEqual([]);
  expect(calls.some((c) => c.op === "delete")).toBe(false);
});

it.each([20000, 40102])("accepts a completed search with no matching domains (%i)", async (code) => {
  const { posts, calls, progress } = await collect(code);
  expect(posts).toEqual([]);
  expect(progress.collected).toBe(1);
  expect(calls.find((c) => c.table === "serp_check_attempts")?.value)
    .toEqual([expect.objectContaining({ posted_location: target, resolve_poisoned_results_echo: true, rankings_count: 0 })]);
  expect(calls.some((c) => c.table === "tracked_keywords")).toBe(false);
});

it("retries a response that explicitly disabled protection", async () => {
  const { posts, progress } = await collect(20000, 0, false);
  expect(posts).toHaveLength(1);
  expect(progress.collected).toBe(0);
});

it.each([[50401, 2], [40100, 0]])("records terminal errors without another charge", async (code, count) => {
  const { posts, progress } = await collect(code, count);
  expect(posts).toEqual([]);
  expect(progress.failed).toBe(1);
});

it("lists every qualifying home rank in each inclusive view", () => {
  const rows = [1, 2, 3, 4, 10, 11, 20, 21].map(position => ({ check: { error: null }, home: { position } }));
  expect(rankViews.map(v => rows.filter(r => homeRanksWithin(r, v.cutoff)).length)).toEqual([7, 5, 3, 1]);
  expect(homeRanksWithin({ check: { error: "timeout" }, home: { position: 1 } }, 20)).toBe(false);
  expect(homeRanksWithin({ check: { error: null }, home: null }, 20)).toBe(false);
});

it("distinguishes a full top-100 miss from partial or unknown coverage", () => {
  const missing = { hasHome: true, home: null, check: { error: null, organicCount: 100 } };
  expect(homeAbsenceView(missing)).toBe("missing");
  for (const organicCount of [99, 38, 0, null]) {
    expect(homeAbsenceView({ ...missing, check: { error: null, organicCount } })).toBe("incomplete");
  }
  expect(homeAbsenceView({ ...missing, home: { position: 2 } })).toBeNull();
  expect(homeAbsenceView({ ...missing, check: { error: "timeout", organicCount: 0 } })).toBeNull();
});
