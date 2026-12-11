-- Explicit opt-in. The two campaigns keep primary rankings and alternate
-- observations on different keyword IDs, even on the same day.
create table public.rank_location_followups (
  source_campaign uuid primary key references public.campaigns on delete cascade,
  result_campaign uuid unique not null references public.campaigns on delete cascade,
  pilot_campaigns uuid[] not null default '{}',
  check (source_campaign <> result_campaign)
);
create table public.rank_location_targets (
  domain_id uuid not null references public.tracked_domains on delete cascade,
  kind text not null check (kind in ('town','postcode','borough')),
  location_name text not null,
  primary key (domain_id, kind)
);
alter table public.rank_location_followups enable row level security;
alter table public.rank_location_targets enable row level security;
revoke all on public.rank_location_followups, public.rank_location_targets from public, anon, authenticated;
grant select, insert, update, delete on public.rank_location_followups, public.rank_location_targets to service_role;

-- Claims are service-only. A missing acknowledgement is reconciled via the
-- provider's keyword tag before a lease may be retried the following day.
create table public.rank_location_claims (
  keyword_id uuid primary key references public.tracked_keywords on delete cascade,
  claimed_at timestamptz not null default now(),
  submissions integer not null default 1
);
alter table public.rank_location_claims enable row level security;
revoke all on public.rank_location_claims from public, anon, authenticated;
grant select, insert, update, delete on public.rank_location_claims to service_role;

create function public.unchecked_rank_locations(destination uuid)
returns table (organisation_id uuid, keyword text, location_name text)
language sql stable set search_path = public, pg_temp as $$
  with settings as (
    select s.*, c.organisation_id from rank_location_followups s
    join campaigns c on c.id=s.source_campaign
    join campaigns dest on dest.id=s.result_campaign and dest.organisation_id=c.organisation_id
    where s.result_campaign=destination
  ), family as materialized (
    select k.* from settings s join tracked_keywords k on k.organisation_id=s.organisation_id
    and (k.campaign_id in (s.source_campaign,s.result_campaign) or k.campaign_id=any(s.pilot_campaigns))
  ), domains as materialized (
    select d.* from settings s join tracked_domains d on d.campaign_id=s.source_campaign
  ), latest as (
    select k.*, chk.check_date, chk.error, chk.search_location from settings s
    join family k on k.campaign_id=s.source_campaign
    cross join lateral (select c.check_date,c.error,c.search_location from serp_checks c
        where c.keyword_id=k.id order by c.check_date desc limit 1) chk
  ), missing as materialized (
    select k.* from latest k where k.error is null
      and not exists (select 1 from serp_task_queue q where q.keyword_id=k.id)
      and not exists (select 1 from serp_rankings r join domains d on d.domain=r.domain
          where r.keyword_id=k.id and r.check_date=k.check_date)
  ), matched as (
    select k.id,k.organisation_id,k.keyword,k.location_name,d.id domain_id,
      dense_rank() over(partition by k.id order by
        case when named.town then length(trim(d.location)) else 0 end desc,
        (lower(coalesce(d.serp_location,''))=lower(k.location_name)) desc) pref
    from missing k cross join domains d
    cross join lateral (select right(lower(k.keyword),length(trim(d.location))+1)=' '||lower(trim(d.location)) as town) named
    where nullif(trim(d.location),'') is not null and
      (named.town or lower(trim(d.location))=lower(split_part(k.location_name,',',1))
       or lower(d.serp_location)=lower(k.location_name))
  ), homes as (
    select m.*,count(*) over(partition by id) home_count from matched m where pref=1
  ), wanted as (
    select distinct h.organisation_id,h.keyword,t.location_name from homes h
    join rank_location_targets t on t.domain_id=h.domain_id
    where h.home_count=1 and lower(t.location_name)<>lower(h.location_name)
  ), seen as (
    select f.keyword,lower(c.search_location) location from family f join serp_checks c on c.keyword_id=f.id
      where c.error is null and c.search_location is not null
    union all
    select f.keyword,lower(a.posted_location) from family f join serp_check_attempts a on a.keyword_id=f.id
      where a.posted_location is not null and a.device='mobile'
    union all
    select f.keyword,lower(coalesce(q.request_location,f.location_name)) from family f join serp_task_queue q on q.keyword_id=f.id
    union all
    select f.keyword,lower(f.location_name) from family f join serp_checks c on c.keyword_id=f.id
      where f.campaign_id=destination -- a terminal error uses the collector's bounded retry policy
  )
  select w.* from wanted w where not exists
    (select 1 from seen h where h.keyword=w.keyword and h.location=lower(w.location_name))
$$;

create function public.prepare_rank_location_followups(destination uuid, claim boolean default false)
returns table(id uuid, keyword text, location_name text)
language plpgsql set search_path = public, pg_temp as $$
begin
  -- Serialize preparation and spending reservations from the button and cron.
  perform 1 from rank_location_followups f where f.result_campaign=destination for update;
  if not found then return; end if;
  insert into tracked_keywords (organisation_id,campaign_id,keyword,location_name,location_valid)
    select c.organisation_id,destination,c.keyword,c.location_name,true
    from unchecked_rank_locations(destination) c
    on conflict on constraint tracked_keywords_campaign_id_keyword_location_name_key do nothing;
  if not claim then return; end if;
  return query
    with eligible as (
      select k.id from unchecked_rank_locations(destination) c
      join tracked_keywords k on k.campaign_id=destination and k.keyword=c.keyword and k.location_name=c.location_name
      left join rank_location_claims l on l.keyword_id=k.id
      where l.keyword_id is null or (l.claimed_at < now()-interval '25 hours' and l.submissions<2)
      order by k.id limit 75
    ), reserved as (
      insert into rank_location_claims as l (keyword_id) select e.id from eligible e
      on conflict (keyword_id) do update set claimed_at=now(), submissions=l.submissions+1
        where l.claimed_at < now()-interval '25 hours' and l.submissions<2
      returning keyword_id
    )
    select k.id,k.keyword,k.location_name from reserved r join tracked_keywords k on k.id=r.keyword_id;
end $$;
revoke all on function public.unchecked_rank_locations(uuid), public.prepare_rank_location_followups(uuid,boolean) from public,anon,authenticated;
grant execute on function public.unchecked_rank_locations(uuid), public.prepare_rank_location_followups(uuid,boolean) to service_role;

-- Members can see which of their campaigns have automatic checks enabled.
grant select on public.rank_location_followups to authenticated;
create policy rank_followup_member_read on public.rank_location_followups for select to authenticated
using (exists (select 1 from public.campaigns c where c.id=source_campaign and public.is_org_member(c.organisation_id)));
