import type { SupabaseClient } from "@supabase/supabase-js";
import { postSerpTasks, type TrackedKeyword } from "./serp";

export async function postMissingLocations(service: SupabaseClient, orgId: string, campaignId: string) {
  const { data, error } = await service.rpc("prepare_rank_location_followups", {
    destination: campaignId, claim: true,
  });
  if (error) throw new Error(`Preparing alternate search locations: ${error.message}`);
  const keywords = (data ?? []) as TrackedKeyword[];
  return keywords.length ? postSerpTasks(service, orgId, keywords, 0, true) : 0;
}
