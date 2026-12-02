-- =====================================================================
-- Handle.ph BATCH 3 (run AFTER batch2.sql, once, in a NEW query)
-- Safe to run again: it never deletes your data.
-- Adds: "Seen" receipts + unread dots in My chats, and push notification subscriptions.
-- =====================================================================

-- ---------- 1) Seen receipts / unread ----------
create table if not exists public.thread_reads (
  thread_id uuid not null references public.threads(id) on delete cascade,
  user_id   uuid not null references public.profiles(id) on delete cascade,
  read_at   timestamptz not null default now(),
  primary key (thread_id, user_id)
);

alter table public.thread_reads enable row level security;

drop policy if exists "reads: parties see" on public.thread_reads;
create policy "reads: parties see" on public.thread_reads
  for select to authenticated
  using (exists (select 1 from public.threads t
                 where t.id = thread_id and auth.uid() in (t.customer_id, t.worker_id)));

drop policy if exists "reads: insert own" on public.thread_reads;
create policy "reads: insert own" on public.thread_reads
  for insert to authenticated
  with check (auth.uid() = user_id
              and exists (select 1 from public.threads t
                          where t.id = thread_id and auth.uid() in (t.customer_id, t.worker_id)));

drop policy if exists "reads: update own" on public.thread_reads;
create policy "reads: update own" on public.thread_reads
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

grant select, insert, update on public.thread_reads to authenticated;

do $$
begin
  alter publication supabase_realtime add table public.thread_reads;
exception when duplicate_object then null;
end $$;

-- ---------- 2) Push notification subscriptions (one row per phone/browser) ----------
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  created_at timestamptz not null default now()
);

alter table public.push_subscriptions enable row level security;

drop policy if exists "push: see own" on public.push_subscriptions;
create policy "push: see own" on public.push_subscriptions
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists "push: delete own" on public.push_subscriptions;
create policy "push: delete own" on public.push_subscriptions
  for delete to authenticated using (auth.uid() = user_id);

grant select, delete on public.push_subscriptions to authenticated;

-- Saving goes through this function so a phone that switches Google accounts just re-assigns itself
create or replace function public.save_push_subscription(
  p_endpoint text, p_p256dh text, p_auth text, p_ua text
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth, p_ua)
  on conflict (endpoint) do update
    set user_id = auth.uid(), p256dh = excluded.p256dh, auth = excluded.auth,
        user_agent = excluded.user_agent;
end $$;

grant execute on function public.save_push_subscription(text, text, text, text) to authenticated;

-- ---------- 3) Pilot view: how many people turned on push ----------
create or replace view public.pilot_push with (security_invoker = true) as
select
  (select count(*) from public.push_subscriptions)                as devices_subscribed,
  (select count(distinct user_id) from public.push_subscriptions) as users_subscribed,
  (select count(*) from public.profiles)                          as total_users;

revoke all on public.pilot_push from anon, authenticated;

notify pgrst, 'reload schema';
