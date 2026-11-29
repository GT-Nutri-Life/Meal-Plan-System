-- GT Nutri Life — schema for the per-account draft store.
--
-- Run this once against the practice's Supabase project (SQL Editor → New
-- query → Run). It is idempotent: running it twice changes nothing.
--
-- What it is for
-- --------------
-- `gt_clinical_records` carries a patient between subsystems: a small, named
-- vocabulary that has to mean the same thing everywhere. A tool's own working
-- state is a different thing — the Dietary Nutrition Assessment's exchange
-- table is the substance of that assessment and belongs to no other tool — so
-- it lives here instead, one row per account per tool, and comes back when
-- the clinician returns to the page.
--
-- Until this is run the portal still remembers each tool's last state in the
-- browser it was entered in; this is what makes it follow the account to
-- another machine. assets/gt-draft.js notices the table is absent, stops
-- asking for it, and carries on locally, so running this later is safe.

create table if not exists public.gt_tool_drafts (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  tool       text        not null,
  state      jsonb       not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, tool)
);

comment on table public.gt_tool_drafts is
  'Per-account working state for one subsystem — "where I left off". One row per (account, tool).';

-- Row-level security: a draft is visible only to the account that wrote it.
-- Every policy is scoped to auth.uid(), exactly as gt_clinical_records is.
alter table public.gt_tool_drafts enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'gt_tool_drafts'
                   and policyname = 'gt_tool_drafts_select_own') then
    create policy gt_tool_drafts_select_own on public.gt_tool_drafts
      for select using (auth.uid() = user_id);
  end if;

  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'gt_tool_drafts'
                   and policyname = 'gt_tool_drafts_insert_own') then
    create policy gt_tool_drafts_insert_own on public.gt_tool_drafts
      for insert with check (auth.uid() = user_id);
  end if;

  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'gt_tool_drafts'
                   and policyname = 'gt_tool_drafts_update_own') then
    create policy gt_tool_drafts_update_own on public.gt_tool_drafts
      for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;

  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'gt_tool_drafts'
                   and policyname = 'gt_tool_drafts_delete_own') then
    create policy gt_tool_drafts_delete_own on public.gt_tool_drafts
      for delete using (auth.uid() = user_id);
  end if;
end $$;

-- `updated_at` decides which copy wins when the same account has worked on two
-- machines, so the database sets it rather than trusting whatever the browser
-- sent. gt_touch_updated_at() already exists for gt_clients; this creates it
-- only if it does not.
create or replace function public.gt_touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists gt_tool_drafts_touch on public.gt_tool_drafts;
create trigger gt_tool_drafts_touch
  before update on public.gt_tool_drafts
  for each row execute function public.gt_touch_updated_at();
