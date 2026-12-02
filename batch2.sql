-- =====================================================================
-- Handle.ph BATCH 2 (run AFTER batch1.sql, once, in Supabase > SQL Editor > New query)
-- Safe to run again: it never deletes your data.
-- Adds: worker/customer switching, customer job posts + worker offers,
--       notifications, job details + booking, manual payment tracking.
-- Also FIXES a Batch 1 bug: deleting a listing that already had a chat failed.
-- =====================================================================

-- ---------- 1) One account, two modes (customer and worker) ----------
alter table public.profiles add column if not exists is_worker   boolean not null default false;
alter table public.profiles add column if not exists is_customer boolean not null default false;

create or replace function public.protect_profile() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- the flags only ever turn on (so metrics can count people who used both modes)
  new.is_worker   := old.is_worker   or new.role = 'worker';
  new.is_customer := old.is_customer or new.role = 'customer';

  if auth.uid() is not null then   -- null = you, editing from the Supabase dashboard
    if old.role is not null and new.role is null then
      raise exception 'You need to keep a mode selected';
    end if;
    if new.phone_verified is distinct from old.phone_verified
       or new.id_verified is distinct from old.id_verified then
      raise exception 'Verification flags can only be set by an admin';
    end if;
  end if;
  return new;
end $$;

update public.profiles set is_worker   = true where role = 'worker';
update public.profiles set is_customer = true where role = 'customer';
  
-- ---------- 2) Jobs posted by customers ----------
create table if not exists public.jobs (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null,
  category text not null,
  title text not null,
  details text,
  location text,                       -- area only. The exact address is shared later, inside the chat.
  pref_date date,
  pref_time text,                      -- Anytime / Morning / Afternoon / Evening
  budget_text text,
  budget_value numeric,
  urgency text not null default 'flexible' check (urgency in ('urgent','soon','flexible')),
  source text not null default 'form' check (source in ('form','ai_match')),
  status text not null default 'open' check (status in ('open','assigned','completed','closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint jobs_customer_id_fkey foreign key (customer_id) references public.profiles(id) on delete cascade
);
create index if not exists jobs_status_idx on public.jobs (status, created_at desc);

-- ---------- 3) Worker offers ("I'm interested") ----------
create table if not exists public.job_offers (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null,
  worker_id uuid not null,
  rate_text text not null,
  rate_value numeric,
  message text,
  status text not null default 'pending' check (status in ('pending','accepted','cancelled')),
  created_at timestamptz not null default now(),
  constraint job_offers_job_id_fkey    foreign key (job_id)    references public.jobs(id)     on delete cascade,
  constraint job_offers_worker_id_fkey foreign key (worker_id) references public.profiles(id) on delete cascade,
  unique (job_id, worker_id)
);

-- ---------- 4) Notifications (the bell) ----------
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null,
  title text not null,
  body text,
  data jsonb not null default '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists notifications_user_idx on public.notifications (user_id, created_at desc);

-- ---------- 5) Job details card + payment tracking live on the chat thread ----------
alter table public.threads add column if not exists job_id   uuid references public.jobs(id) on delete set null;
alter table public.threads add column if not exists offer_id uuid references public.job_offers(id) on delete set null;
alter table public.threads add column if not exists scope text;
alter table public.threads add column if not exists price_text text;
alter table public.threads add column if not exists price_value numeric;
alter table public.threads add column if not exists sched_date date;
alter table public.threads add column if not exists sched_time text;
alter table public.threads add column if not exists address text;
alter table public.threads add column if not exists terms_updated_by uuid;
alter table public.threads add column if not exists terms_updated_at timestamptz;
alter table public.threads add column if not exists pay_method text;
alter table public.threads add column if not exists pay_amount numeric;
alter table public.threads add column if not exists pay_ref text;
alter table public.threads add column if not exists pay_status text not null default 'unpaid';
alter table public.threads add column if not exists pay_marked_by uuid;
alter table public.threads add column if not exists paid_at timestamptz;

alter table public.threads drop constraint if exists threads_source_check;
alter table public.threads add constraint threads_source_check
  check (source in ('browse','ai_match','job','booking'));
alter table public.threads drop constraint if exists threads_pay_status_check;
alter table public.threads add constraint threads_pay_status_check
  check (pay_status in ('unpaid','paid','confirmed'));
alter table public.threads drop constraint if exists threads_pay_method_check;
alter table public.threads add constraint threads_pay_method_check
  check (pay_method is null or pay_method in ('gcash','maya','cash','bank','other'));

create unique index if not exists threads_job_worker_uidx
  on public.threads (job_id, worker_id) where job_id is not null;

-- ---------- 6) Helper functions (avoid policy loops) ----------
create or replace function public.is_job_owner(p_job uuid) returns boolean
language sql security definer stable set search_path = '' as $$
  select exists (select 1 from public.jobs where id = p_job and customer_id = auth.uid())
$$;

create or replace function public.has_offer_on(p_job uuid) returns boolean
language sql security definer stable set search_path = '' as $$
  select exists (select 1 from public.job_offers where job_id = p_job and worker_id = auth.uid())
$$;

-- ---------- 7) Triggers ----------
-- 7a) Starting a chat: from a listing, a booking, or a worker's offer on a job
create or replace function public.set_thread_fields() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  l public.listings%rowtype;
  o public.job_offers%rowtype;
  j public.jobs%rowtype;
  r text;
begin
  select role into r from public.profiles where id = auth.uid();
  if r is distinct from 'customer' then
    raise exception 'Switch to customer mode to start a chat';
  end if;

  if new.offer_id is not null then
    select * into o from public.job_offers where id = new.offer_id;
    if not found then raise exception 'Offer not found'; end if;
    select * into j from public.jobs where id = o.job_id;
    if j.customer_id <> auth.uid() then raise exception 'That is not your job'; end if;
    new.job_id := j.id;
    new.listing_id := null;
    new.worker_id := o.worker_id;
    new.listing_title := j.title;
    new.source := 'job';
    new.scope := j.details;
    new.price_text := o.rate_text;
    new.price_value := o.rate_value;
    new.sched_date := j.pref_date;
    new.sched_time := j.pref_time;
  else
    select * into l from public.listings where id = new.listing_id;
    if not found then raise exception 'Listing not found'; end if;
    if l.owner_id = auth.uid() then raise exception 'You cannot chat with your own listing'; end if;
    new.job_id := null;
    new.worker_id := l.owner_id;
    new.listing_title := l.title;
    if new.source not in ('browse','ai_match','booking') then new.source := 'browse'; end if;
  end if;

  new.customer_id := auth.uid();
  new.job_status := 'chatting';
  new.pay_status := 'unpaid';
  new.pay_marked_by := null;
  new.paid_at := null;
  return new;
end $$;

-- 7b) Rules for changing a chat thread (details, status, payment)
create or replace function public.protect_thread() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- who/what the thread is about can never change. (Becoming NULL is allowed: that is what
  -- happens automatically when a listing or job is deleted.)
  if (new.listing_id is distinct from old.listing_id and new.listing_id is not null)
     or (new.job_id   is distinct from old.job_id   and new.job_id   is not null)
     or (new.offer_id is distinct from old.offer_id and new.offer_id is not null)
     or new.customer_id <> old.customer_id
     or new.worker_id   <> old.worker_id
     or new.source      <> old.source then
    raise exception 'Only job details, status and payment can be changed';
  end if;

  if new.job_status is distinct from old.job_status then
    if old.job_status in ('completed','cancelled') then
      raise exception 'This job is already closed';
    end if;
    if new.job_status = 'completed' and old.job_status <> 'agreed' then
      raise exception 'Mark the job as agreed first';
    end if;
  end if;

  if (new.scope, new.price_text, new.price_value, new.sched_date, new.sched_time, new.address)
     is distinct from
     (old.scope, old.price_text, old.price_value, old.sched_date, old.sched_time, old.address) then
    new.terms_updated_by := auth.uid();
    new.terms_updated_at := now();
  end if;

  if new.pay_status is distinct from old.pay_status then
    if new.job_status not in ('agreed','completed') then
      raise exception 'Record the payment after the job is agreed';
    end if;
    if new.pay_status = 'paid' then
      new.pay_marked_by := auth.uid();
      new.paid_at := now();
    elsif new.pay_status = 'confirmed' then
      if old.pay_status <> 'paid' or old.pay_marked_by = auth.uid() then
        raise exception 'The other person has to confirm the payment';
      end if;
    else
      raise exception 'A payment record cannot be undone';
    end if;
  elsif old.pay_status = 'confirmed'
        and (new.pay_method, new.pay_amount, new.pay_ref)
            is distinct from (old.pay_method, old.pay_amount, old.pay_ref) then
    raise exception 'This payment was already confirmed';
  end if;

  new.updated_at := now();
  return new;
end $$;

-- 7c) After a thread starts or changes: notify the other person and keep jobs/offers in sync
create or replace function public.after_thread_insert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare nm text;
begin
  select name into nm from public.profiles where id = new.customer_id;
  insert into public.notifications (user_id, kind, title, body, data)
  values (new.worker_id, 'chat_started', coalesce(nm, 'A customer') || ' started a chat with you',
          coalesce(new.listing_title, 'New chat'), jsonb_build_object('thread_id', new.id));
  return new;
end $$;

drop trigger if exists after_thread_insert_trg on public.threads;
create trigger after_thread_insert_trg
  after insert on public.threads
  for each row execute function public.after_thread_insert();

create or replace function public.after_thread_update() returns trigger
language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); other uuid;
begin
  if actor is null or actor not in (new.customer_id, new.worker_id) then return new; end if;
  other := case when actor = new.customer_id then new.worker_id else new.customer_id end;

  if new.job_status is distinct from old.job_status then
    insert into public.notifications (user_id, kind, title, body, data)
    values (other, 'thread_status',
            case new.job_status when 'agreed' then 'Job agreed'
                                when 'completed' then 'Job completed'
                                else 'Job cancelled' end,
            coalesce(new.listing_title, 'Your job'), jsonb_build_object('thread_id', new.id));

    if new.job_id is not null then
      if new.job_status = 'agreed' then
        update public.jobs set status = 'assigned' where id = new.job_id;
        update public.job_offers set status = 'accepted' where id = new.offer_id;
      elsif new.job_status = 'completed' then
        update public.jobs set status = 'completed' where id = new.job_id;
      elsif new.job_status = 'cancelled' then
        update public.jobs set status = 'open' where id = new.job_id and status = 'assigned';
        update public.job_offers set status = 'cancelled' where id = new.offer_id;
      end if;
    end if;
  end if;

  if new.pay_status is distinct from old.pay_status then
    insert into public.notifications (user_id, kind, title, body, data)
    values (other, 'payment',
            case new.pay_status when 'paid' then 'Payment recorded' else 'Payment confirmed' end,
            coalesce(new.listing_title, 'Your job'), jsonb_build_object('thread_id', new.id));
  end if;
  return new;
end $$;

drop trigger if exists after_thread_update_trg on public.threads;
create trigger after_thread_update_trg
  after update on public.threads
  for each row execute function public.after_thread_update();

-- 7d) Offers: only a worker, only on an open job that is not their own; the customer gets notified
create or replace function public.set_offer_fields() returns trigger
language plpgsql security definer set search_path = '' as $$
declare j public.jobs%rowtype; r text;
begin
  select role into r from public.profiles where id = auth.uid();
  if r is distinct from 'worker' then raise exception 'Switch to worker mode to send an offer'; end if;
  select * into j from public.jobs where id = new.job_id;
  if not found or j.status <> 'open' then raise exception 'This job is no longer open'; end if;
  if j.customer_id = auth.uid() then raise exception 'You cannot make an offer on your own job'; end if;
  new.worker_id := auth.uid();
  new.status := 'pending';
  return new;
end $$;

drop trigger if exists set_offer_fields_trg on public.job_offers;
create trigger set_offer_fields_trg
  before insert on public.job_offers
  for each row execute function public.set_offer_fields();

create or replace function public.after_offer_insert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare j public.jobs%rowtype; nm text;
begin
  select * into j from public.jobs where id = new.job_id;
  select name into nm from public.profiles where id = new.worker_id;
  insert into public.notifications (user_id, kind, title, body, data)
  values (j.customer_id, 'offer_received',
          coalesce(nm, 'A worker') || ' is interested in your job',
          j.category || ' · ' || j.title || ' · ' || new.rate_text,
          jsonb_build_object('job_id', j.id, 'offer_id', new.id));
  return new;
end $$;

drop trigger if exists after_offer_insert_trg on public.job_offers;
create trigger after_offer_insert_trg
  after insert on public.job_offers
  for each row execute function public.after_offer_insert();

-- 7e) Customers can only open/close their own job by hand; "assigned"/"completed" come from the chat
create or replace function public.protect_job() returns trigger
language plpgsql set search_path = '' as $$
begin
  if pg_trigger_depth() = 1 and new.status is distinct from old.status
     and not (old.status in ('open','closed') and new.status in ('open','closed')) then
    raise exception 'The job status is updated from the chat';
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists protect_job_trg on public.jobs;
create trigger protect_job_trg
  before update on public.jobs
  for each row execute function public.protect_job();

-- ---------- 8) Row-Level Security ----------
alter table public.jobs          enable row level security;
alter table public.job_offers    enable row level security;
alter table public.notifications enable row level security;

drop policy if exists "jobs: read open, own, or offered" on public.jobs;
create policy "jobs: read open, own, or offered" on public.jobs
  for select to authenticated
  using (status = 'open' or customer_id = auth.uid() or public.has_offer_on(id));

drop policy if exists "jobs: customers post own" on public.jobs;
create policy "jobs: customers post own" on public.jobs
  for insert to authenticated
  with check (
    auth.uid() = customer_id
    and exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'customer')
  );

drop policy if exists "jobs: owner update" on public.jobs;
create policy "jobs: owner update" on public.jobs
  for update to authenticated using (customer_id = auth.uid()) with check (customer_id = auth.uid());

drop policy if exists "jobs: owner delete" on public.jobs;
create policy "jobs: owner delete" on public.jobs
  for delete to authenticated using (customer_id = auth.uid());

drop policy if exists "offers: worker or job owner reads" on public.job_offers;
create policy "offers: worker or job owner reads" on public.job_offers
  for select to authenticated using (worker_id = auth.uid() or public.is_job_owner(job_id));

drop policy if exists "offers: worker inserts own" on public.job_offers;
create policy "offers: worker inserts own" on public.job_offers
  for insert to authenticated with check (auth.uid() = worker_id);

drop policy if exists "notifications: read own" on public.notifications;
create policy "notifications: read own" on public.notifications
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists "notifications: mark own read" on public.notifications;
create policy "notifications: mark own read" on public.notifications
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

grant select, insert, update, delete on public.jobs to authenticated;
grant select, insert on public.job_offers to authenticated;
grant select, update on public.notifications to authenticated;

-- ---------- 9) Live bell notifications ----------
do $$
begin
  alter publication supabase_realtime add table public.notifications;
exception when duplicate_object then null;
end $$;

-- ---------- 10) Pilot metric views (dashboard only) ----------
-- Same first 10 columns as before, now counting people who used each mode, plus new ones.
create or replace view public.pilot_funnel with (security_invoker = true) as
select
  (select count(*) from public.profiles where is_worker)                           as workers,
  (select count(*) from public.profiles where is_customer)                         as customers,
  (select count(*) from public.listings where is_active)                           as active_listings,
  (select count(*) from public.events where event = 'search')                      as searches,
  (select count(*) from public.events where event = 'ai_intake')                   as ai_intakes,
  (select count(*) from public.threads)                                            as chats_started,
  (select count(*) from public.threads where source = 'ai_match')                  as chats_from_ai_match,
  (select count(*) from public.threads where job_status in ('agreed','completed')) as jobs_agreed,
  (select count(*) from public.threads where job_status = 'completed')             as jobs_completed,
  (select count(*) from public.reviews)                                            as reviews_left,
  (select count(*) from public.profiles where is_worker and is_customer)           as dual_mode_users,
  (select count(*) from public.jobs)                                               as jobs_posted,
  (select count(*) from public.job_offers)                                         as offers_sent,
  (select count(*) from public.threads where source = 'job')                       as chats_from_offers,
  (select count(*) from public.threads where pay_status <> 'unpaid')               as payments_recorded;

create or replace view public.pilot_jobs with (security_invoker = true) as
select
  j.id as job_id, j.created_at, j.category, j.location, j.urgency, j.source, j.status, j.budget_value,
  (select count(*) from public.job_offers o where o.job_id = j.id) as offers,
  (select min(o.created_at) from public.job_offers o where o.job_id = j.id) as first_offer_at,
  round((extract(epoch from (
    (select min(o.created_at) from public.job_offers o where o.job_id = j.id) - j.created_at)) / 60)::numeric, 1)
    as minutes_to_first_offer
from public.jobs j
order by j.created_at desc;

create or replace view public.pilot_pricing with (security_invoker = true) as
select
  t.id as thread_id, t.created_at, t.source,
  coalesce(l.category, j.category) as category,
  coalesce(l.location, j.location) as location,
  l.rate_value as listed_rate_value,
  o.rate_value as offered_rate_value,
  t.price_value as agreed_price_value,
  t.job_status, t.pay_method, t.pay_amount, t.pay_status
from public.threads t
left join public.listings   l on l.id = t.listing_id
left join public.jobs       j on j.id = t.job_id
left join public.job_offers o on o.id = t.offer_id;

revoke all on public.pilot_funnel, public.pilot_jobs, public.pilot_pricing from anon, authenticated;

notify pgrst, 'reload schema';
