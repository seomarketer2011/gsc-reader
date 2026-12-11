import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, expect, it, vi } from "vitest";
import { checkKeyword, postSerpTasks, serperTop20 } from "../engine/serp";

const keyword = { id: "kw", keyword: "locksmith", location_name: "Bromley,England,United Kingdom" };
const watched = [{ domain: "example.com", siteId: null }];

function setup(task: unknown) {
  const fetch = vi.fn().mockResolvedValue(Response.json({ tasks: [task] }));
  vi.stubGlobal("fetch", fetch);
  const upsert = vi.fn().mockResolvedValue({ error: null });
  const insert = vi.fn().mockResolvedValue({ error: null });
  const remove = vi.fn().mockReturnValue({ eq: () => ({ eq: () => ({ error: null }) }) });
  const service = { from: () => ({ upsert, insert, delete: remove }) } as unknown as SupabaseClient;
  return { fetch, upsert, insert, remove, service };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("requests protected queued checks with the keyword's target and collection tag", async () => {
  const { fetch, service } = setup({ status_code: 20100, id: "task", data: { tag: keyword.id } });
  expect(await postSerpTasks(service, "org", [keyword])).toBe(1);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual([{
    keyword: keyword.keyword, location_name: keyword.location_name, language_name: "English",
    depth: 100, device: "mobile", os: "android", resolve_poisoned_results: true,
    tag: "kw", priority: 1,
  }]);
});

it("uses the best restored organic rank and ignores paid listings", async () => {
  const { fetch, service, insert, upsert } = setup({ status_code: 20000, result: [{ items: [
    { type: "paid", domain: "example.com", rank_group: 1 },
    { type: "organic", domain: "example.com", rank_group: 8 },
    { type: "organic", domain: "www.example.com", rank_group: 3, checks: ["from_web"] },
  ] }] });
  expect(await checkKeyword(service, "org", keyword, watched)).toEqual({ ranked: 1, error: null });
  expect(JSON.parse(fetch.mock.calls[0][1].body)[0].resolve_poisoned_results).toBe(true);
  expect(insert.mock.calls[0][0]).toEqual([expect.objectContaining({ domain: "example.com", position: 3 })]);
  expect(upsert.mock.calls[0][0].top_results.map((r: { position: number }) => r.position)).toEqual([3, 8]);
});

it.each([
  { result: null },
  { result: [{ items: [] }] },
  { result: [{ items: [{ type: "organic", domain: "broken" }] }] },
])(
  "rejects an unusable provider result without deleting rankings", async ({ result }) => {
    const { service, remove } = setup({ status_code: 20000, result });
    expect((await checkKeyword(service, "org", keyword, watched)).error).toBeTruthy();
    expect(remove).not.toHaveBeenCalled();
  },
);

it("does not confirm absence when Serper loses the second page", async () => {
  vi.stubEnv("SERPER_API_KEY", "test");
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ organic: [{ position: 1, link: "https://example.org" }] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 })));
  expect(await serperTop20(keyword.keyword, keyword.location_name)).toBeNull();
});
