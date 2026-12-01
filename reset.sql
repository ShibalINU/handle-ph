-- Handle.ph FULL RESET (wipes all pilot data, keeps Google logins).
-- Only needed if schema.sql says "already exists". Run in a NEW query, then re-run
-- schema.sql, batch1.sql, batch2.sql in that order.

drop view  if exists public.pilot_funnel, public.pilot_jobs, public.pilot_pricing,
                     public.pilot_onboarding, public.pilot_survey_summary,
                     public.pilot_feedback, public.pilot_demand,
                     public.pilot_response_times cascade;

drop table if exists public.notifications, public.job_offers, public.jobs,
                     public.surveys, public.feedback, public.reports, public.events,
                     public.portfolio_items, public.reviews, public.messages,
                     public.threads, public.listings, public.profile_private,
                     public.profiles cascade;

drop function if exists public.handle_new_user()      cascade;
drop function if exists public.protect_profile()      cascade;
drop function if exists public.set_thread_fields()    cascade;
drop function if exists public.protect_thread()       cascade;
drop function if exists public.set_review_fields()    cascade;
drop function if exists public.after_thread_insert()  cascade;
drop function if exists public.after_thread_update()  cascade;
drop function if exists public.set_offer_fields()     cascade;
drop function if exists public.after_offer_insert()   cascade;
drop function if exists public.protect_job()          cascade;
drop function if exists public.is_job_owner(uuid)     cascade;
drop function if exists public.has_offer_on(uuid)     cascade;
