import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("plans only successful zero-rank searches, accounts for pilot history and reserves each new location once", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$select null::uuid$$;
    `);
    const migrations = resolve(process.cwd(), "../../supabase/migrations");
    for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
      await db.exec(readFileSync(resolve(migrations, file), "utf8"));
    }
    const { rows: [org] } = await db.query<{ id: string }>("insert into organisations(name) values ('Rank test') returning id");
    const { rows: [main, pilot, dest] } = await db.query<{ id: string }>(
      "insert into campaigns(organisation_id,name) select $1,name from unnest(array['Main','Pilot','Alternates']) name returning id", [org.id]);
    await db.query("insert into rank_location_followups values ($1,$2,array[$3]::uuid[])", [main.id,dest.id,pilot.id]);
    const { rows: [domain] } = await db.query<{ id: string }>(
      "insert into tracked_domains(organisation_id,campaign_id,domain,location,serp_location) values ($1,$2,'home.uk','Morden','Borough') returning id", [org.id,main.id]);
    await db.query("insert into rank_location_targets values ($1,'town','Morden'),($1,'postcode','SM4'),($1,'borough','Borough')", [domain.id]);
    const { rows: [missing, ranked, failed, stillQueued] } = await db.query<{ id: string }>(
      "insert into tracked_keywords(organisation_id,campaign_id,keyword,location_name) select $1,$2,k,'Borough' from unnest(array['repair morden','keys morden','lock morden','locks morden']) k returning id", [org.id,main.id]);
    await db.query("insert into serp_checks(organisation_id,keyword_id,error,search_location) values ($1,$2,null,'Borough'),($1,$3,null,'Borough'),($1,$4,'timeout',null),($1,$5,null,'Borough')",
      [org.id,missing.id,ranked.id,failed.id,stillQueued.id]);
    await db.query("insert into serp_rankings(organisation_id,keyword_id,domain,position) values ($1,$2,'home.uk',34)", [org.id,ranked.id]);
    await db.query("insert into serp_task_queue(organisation_id,keyword_id,task_id) values ($1,$2,'active')", [org.id,stillQueued.id]);
    const { rows: [trial] } = await db.query<{ id: string }>(
      "insert into tracked_keywords(organisation_id,campaign_id,keyword,location_name) values ($1,$2,'repair morden','SM4') returning id",[org.id,pilot.id]);
    await db.query("insert into serp_check_attempts(organisation_id,keyword_id,posted_location,device,check_date) values ($1,$2,'SM4','mobile',current_date-30)",[org.id,trial.id]);
    const prepare = (claim: boolean) => db.query<{ id: string; location_name: string }>("select * from prepare_rank_location_followups($1,$2)",[dest.id,claim]);
    expect((await prepare(false)).rows).toEqual([]);
    expect((await db.query("select keyword,location_name from tracked_keywords where campaign_id=$1", [dest.id])).rows)
      .toEqual([{keyword:"repair morden",location_name:"Morden"}]);
    const first = (await prepare(true)).rows;
    expect(first).toHaveLength(1);
    expect((await prepare(true)).rows).toEqual([]);
    await db.query("update rank_location_claims set claimed_at=now()-interval '2 days'");
    await db.query("insert into serp_checks(organisation_id,keyword_id,search_location,check_date) values ($1,$2,'Morden',current_date-1)", [org.id,first[0].id]);
    expect((await prepare(true)).rows).toEqual([]);
  } finally {
    await db.close();
  }
}, 30000);
