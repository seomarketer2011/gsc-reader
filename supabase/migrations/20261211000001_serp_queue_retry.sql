-- Keep the original request on the queue so a retry uses the same location.
alter table public.serp_task_queue
  add column request_keyword text,
  add column request_location text,
  add column retry_count integer not null default 0,
  add column retry_started_at timestamptz;

-- Null means the provider did not echo the option or this attempt predates it.
alter table public.serp_check_attempts add column resolve_poisoned_results_echo boolean;
