-- =====================================================================
-- Handle.ph BATCH 1 (run AFTER schema.sql, once, in Supabase > SQL Editor)
-- Safe to run again: it will not delete any data.
-- Adds: onboarding timestamp, feedback box, pilot surveys, and 3 metric views.
-- =====================================================================

-- Worker onboarding: set automatically when all 4 checklist steps are done
alter table public.profiles add column if not exists onboarded_at timestamptz;

-- Feedback box (the floating Feedback button)
create table if not exists public.feedback (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null default 'other' check (kind in ('problem','idea','question','other')),
  message text not null check (char_length(message) between 1 and 1000),
  rating int check (rating between 1 and 5),
  page text,
  device text,
  created_at timestamptz not null default now()
);

-- Pilot surveys: "Did you find what you needed?" (after a chat) and "Would you use it again?" (after a job)
create table if not exists public.surveys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  thread_id uuid not null references public.threads(id) on delete cascade,
  kind text not null check (kind in ('after_chat','after_job')),
  role text check (role in ('customer','worker')),
  answer text not null check (answer in ('yes','partly','maybe','no')),
  comment text,
  created_at timestamptz not null default now(),
  unique (user_id, thread_id, kind)
);

alter table public.feedback enable row level security;
alter table public.surveys  enable row level security;

drop policy if exists "feedback: insert own" on public.feedback;
create policy "feedback: insert own" on public.feedback
  for insert to authenticated with check (auth.uid() = user_id);
-- no SELECT policy on feedback: only you (dashboard) can read it

drop policy if exists "surveys: insert own" on public.surveys;
create policy "surveys: insert own" on public.surveys
  for insert to authenticated
  with check (
    auth.uid() = user_id
    and exists (select 1 from public.threads t
                where t.id = thread_id and auth.uid() in (t.customer_id, t.worker_id))
  );

drop policy if exists "surveys: read own" on public.surveys;
create policy "surveys: read own" on public.surveys
  for select to authenticated using (auth.uid() = user_id);

grant insert on public.feedback to authenticated;
grant select, insert on public.surveys to authenticated;

-- ---------- PILOT METRIC VIEWS (dashboard only) ----------
-- Supply health: how far along is each worker?
create or replace view public.pilot_onboarding with (security_invoker = true) as
select
  p.id as worker_id,
  p.name,
  p.created_at as joined_at,
  (p.tagline is distinct from 'Add a tagline about what you do'
     and p.bio is distinct from 'Tell customers about your experience and what makes you reliable.'
     and coalesce(p.location, '') <> '')                                            as profile_done,
  exists (select 1 from public.listings l where l.owner_id = p.id)                   as has_listing,
  exists (select 1 from public.profile_private x
          where x.id = p.id and coalesce(x.phone, '') <> '')                         as has_phone,
  exists (select 1 from public.portfolio_items i where i.owner_id = p.id)            as has_portfolio,
  p.onboarded_at
from public.profiles p
where p.role = 'worker';

-- Survey answers at a glance
create or replace view public.pilot_survey_summary with (security_invoker = true) as
select kind, role, answer, count(*) as responses
from public.surveys
group by kind, role, answer
order by kind, role, answer;

-- Latest feedback messages
create or replace view public.pilot_feedback with (security_invoker = true) as
select created_at, kind, rating, page, device, message
from public.feedback
order by created_at desc;

revoke all on public.pilot_onboarding, public.pilot_survey_summary, public.pilot_feedback
  from anon, authenticated;

notify pgrst, 'reload schema';
