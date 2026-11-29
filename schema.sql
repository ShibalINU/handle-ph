-- =====================================================================
-- Handle.ph pilot schema  (run ONCE in Supabase > SQL Editor > New query)
-- Paste the whole file, click Run. Expected result: "Success. No rows returned"
-- To start over from scratch, uncomment the DROP block below first
-- (WARNING: it deletes all pilot data).
-- =====================================================================

-- drop view  if exists public.pilot_funnel, public.pilot_demand, public.pilot_response_times;
-- drop table if exists public.reports, public.events, public.portfolio_items, public.reviews,
--                      public.messages, public.threads, public.listings,
--                      public.profile_private, public.profiles cascade;
-- drop function if exists public.handle_new_user() cascade;

-- ---------- TABLES ----------
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text,
  role text check (role in ('customer','worker')),
  tagline text default 'Add a tagline about what you do',
  bio text default 'Tell customers about your experience and what makes you reliable.',
  location text,
  phone_verified boolean not null default false,   -- admin-only flag (you set it after calling the worker)
  id_verified boolean not null default false,      -- admin-only flag
  created_at timestamptz not null default now()
);

-- Private contact data: only the owner (and you, via the dashboard) can read it
create table public.profile_private (
  id uuid primary key references public.profiles(id) on delete cascade,
  phone text,
  updated_at timestamptz not null default now()
);

create table public.listings (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  category text not null,
  title text not null,
  descr text,
  rate_text text,
  rate_value numeric,
  rate_unit text,
  location text,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
create index listings_category_idx on public.listings (category);
create index listings_location_idx on public.listings (location);

create table public.threads (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid references public.listings(id) on delete set null,
  listing_title text,
  customer_id uuid not null,
  worker_id uuid not null,
  source text not null default 'browse' check (source in ('browse','ai_match')),
  job_status text not null default 'chatting'
    check (job_status in ('chatting','agreed','completed','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint threads_customer_id_fkey foreign key (customer_id) references public.profiles(id) on delete cascade,
  constraint threads_worker_id_fkey   foreign key (worker_id)   references public.profiles(id) on delete cascade,
  unique (listing_id, customer_id)
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.threads(id) on delete cascade,
  sender_id uuid not null references public.profiles(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 2000),
  kind text not null default 'text' check (kind in ('text','system')),
  created_at timestamptz not null default now()
);
create index messages_thread_idx on public.messages (thread_id, created_at);

create table public.reviews (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null unique references public.threads(id) on delete cascade,
  worker_id uuid not null references public.profiles(id) on delete cascade,
  customer_id uuid not null references public.profiles(id) on delete cascade,
  rating int not null check (rating between 1 and 5),
  comment text,
  created_at timestamptz not null default now()
);

create table public.portfolio_items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  emoji text,
  title text not null,
  descr text,
  created_at timestamptz not null default now()
);

create table public.events (
  id bigint generated always as identity primary key,
  user_id uuid,
  event text not null,
  props jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index events_event_idx on public.events (event, created_at);

create table public.reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references public.profiles(id) on delete cascade,
  target_id uuid,
  thread_id uuid,
  reason text not null,
  status text not null default 'open',
  created_at timestamptz not null default now()
);

-- ---------- TRIGGERS ----------
-- 1) Auto-create a profile row when someone signs in with Google for the first time
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, name)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', split_part(new.email, '@', 1))
  )
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- backfill anyone who already signed in before this script ran
insert into public.profiles (id, name)
select id, split_part(email, '@', 1) from auth.users
on conflict (id) do nothing;

-- 2) Role is permanent once chosen; verification flags are admin-only
create function public.protect_profile() returns trigger
language plpgsql set search_path = '' as $$
begin
  if auth.uid() is not null then   -- null = you, editing from the Supabase dashboard
    if old.role is not null and new.role is distinct from old.role then
      raise exception 'Role cannot be changed once chosen';
    end if;
    if new.phone_verified is distinct from old.phone_verified
       or new.id_verified is distinct from old.id_verified then
      raise exception 'Verification flags can only be set by an admin';
    end if;
  end if;
  return new;
end $$;

create trigger protect_profile_trg
  before update on public.profiles
  for each row execute function public.protect_profile();

-- 3) Starting a chat: server fills in who the customer/worker are (cannot be spoofed)
create function public.set_thread_fields() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  l public.listings%rowtype;
  r text;
begin
  select * into l from public.listings where id = new.listing_id;
  if not found then raise exception 'Listing not found'; end if;
  select role into r from public.profiles where id = auth.uid();
  if r is distinct from 'customer' then raise exception 'Only customers can start chats'; end if;
  new.customer_id := auth.uid();
  new.worker_id := l.owner_id;
  new.listing_title := l.title;
  new.job_status := 'chatting';
  return new;
end $$;

create trigger set_thread_fields_trg
  before insert on public.threads
  for each row execute function public.set_thread_fields();

create function public.protect_thread() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.listing_id is distinct from old.listing_id
     or new.customer_id <> old.customer_id
     or new.worker_id <> old.worker_id
     or new.source <> old.source then
    raise exception 'Only the job status can be changed';
  end if;
  new.updated_at := now();
  return new;
end $$;

create trigger protect_thread_trg
  before update on public.threads
  for each row execute function public.protect_thread();

-- 4) Reviews: only the customer of a COMPLETED job, one per job
create function public.set_review_fields() returns trigger
language plpgsql security definer set search_path = '' as $$
declare t public.threads%rowtype;
begin
  select * into t from public.threads where id = new.thread_id;
  if not found or t.customer_id is distinct from auth.uid() then
    raise exception 'Only the customer of this job can review it';
  end if;
  if t.job_status <> 'completed' then
    raise exception 'The job must be completed before it can be reviewed';
  end if;
  new.worker_id := t.worker_id;
  new.customer_id := t.customer_id;
  return new;
end $$;

create trigger set_review_fields_trg
  before insert on public.reviews
  for each row execute function public.set_review_fields();

-- ---------- ROW-LEVEL SECURITY ----------
alter table public.profiles        enable row level security;
alter table public.profile_private enable row level security;
alter table public.listings        enable row level security;
alter table public.threads         enable row level security;
alter table public.messages        enable row level security;
alter table public.reviews         enable row level security;
alter table public.portfolio_items enable row level security;
alter table public.events          enable row level security;
alter table public.reports         enable row level security;

create policy "profiles: signed-in users can read" on public.profiles
  for select to authenticated using (true);
create policy "profiles: update own" on public.profiles
  for update to authenticated using (auth.uid() = id) with check (auth.uid() = id);

create policy "private: owner only" on public.profile_private
  for all to authenticated using (auth.uid() = id) with check (auth.uid() = id);

create policy "listings: read active or own" on public.listings
  for select to authenticated using (is_active or auth.uid() = owner_id);
create policy "listings: workers insert own" on public.listings
  for insert to authenticated
  with check (
    auth.uid() = owner_id
    and exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'worker')
  );
create policy "listings: owner update" on public.listings
  for update to authenticated using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "listings: owner delete" on public.listings
  for delete to authenticated using (auth.uid() = owner_id);

create policy "threads: parties read" on public.threads
  for select to authenticated using (auth.uid() in (customer_id, worker_id));
create policy "threads: customer starts" on public.threads
  for insert to authenticated with check (auth.uid() = customer_id);
create policy "threads: parties update status" on public.threads
  for update to authenticated
  using (auth.uid() in (customer_id, worker_id))
  with check (auth.uid() in (customer_id, worker_id));

create policy "messages: parties read" on public.messages
  for select to authenticated
  using (exists (select 1 from public.threads t
                 where t.id = thread_id and auth.uid() in (t.customer_id, t.worker_id)));
create policy "messages: parties send" on public.messages
  for insert to authenticated
  with check (
    auth.uid() = sender_id
    and exists (select 1 from public.threads t
                where t.id = thread_id and auth.uid() in (t.customer_id, t.worker_id))
  );

create policy "reviews: readable" on public.reviews
  for select to authenticated using (true);
create policy "reviews: customer inserts" on public.reviews
  for insert to authenticated with check (auth.uid() = customer_id);

create policy "portfolio: readable" on public.portfolio_items
  for select to authenticated using (true);
create policy "portfolio: owner manages" on public.portfolio_items
  for all to authenticated using (auth.uid() = owner_id) with check (auth.uid() = owner_id);

create policy "events: insert own or anonymous" on public.events
  for insert to anon, authenticated with check (user_id is null or user_id = auth.uid());
-- no SELECT policy on events: only you (dashboard) can read the logs

create policy "reports: insert own" on public.reports
  for insert to authenticated with check (auth.uid() = reporter_id);
-- no SELECT policy on reports: only you (dashboard) can read them

-- ---------- PERMISSIONS ----------
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant insert on public.events to anon;

-- ---------- REALTIME (live chat) ----------
do $$
begin
  alter publication supabase_realtime add table public.messages, public.threads;
exception when duplicate_object then null;
end $$;

-- ---------- PILOT METRIC VIEWS (dashboard only) ----------
create view public.pilot_funnel with (security_invoker = true) as
select
  (select count(*) from public.profiles where role = 'worker')                    as workers,
  (select count(*) from public.profiles where role = 'customer')                  as customers,
  (select count(*) from public.listings where is_active)                          as active_listings,
  (select count(*) from public.events where event = 'search')                     as searches,
  (select count(*) from public.events where event = 'ai_intake')                  as ai_intakes,
  (select count(*) from public.threads)                                           as chats_started,
  (select count(*) from public.threads where source = 'ai_match')                 as chats_from_ai_match,
  (select count(*) from public.threads where job_status in ('agreed','completed')) as jobs_agreed,
  (select count(*) from public.threads where job_status = 'completed')            as jobs_completed,
  (select count(*) from public.reviews)                                           as reviews_left;

create view public.pilot_demand with (security_invoker = true) as
select
  created_at,
  event,
  props->>'category'                      as category,
  props->>'location'                      as location,
  coalesce(props->>'term', props->>'text') as phrase,
  props->>'results'                       as results
from public.events
where event in ('search', 'ai_intake', 'unmatched_demand')
order by created_at desc;

create view public.pilot_response_times with (security_invoker = true) as
select
  t.id as thread_id,
  t.worker_id,
  t.listing_title,
  round((extract(epoch from (r.first_reply - c.first_msg)) / 60)::numeric, 1) as minutes_to_first_reply
from public.threads t
left join lateral (
  select min(created_at) as first_msg from public.messages
  where thread_id = t.id and sender_id = t.customer_id and kind = 'text'
) c on true
left join lateral (
  select min(created_at) as first_reply from public.messages
  where thread_id = t.id and sender_id = t.worker_id and kind = 'text'
) r on true;

revoke all on public.pilot_funnel, public.pilot_demand, public.pilot_response_times from anon, authenticated;

-- make the API pick up the new tables immediately
notify pgrst, 'reload schema';
