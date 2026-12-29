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
-- Two tables: the current state of each tool, and the history behind it.
--
-- The history is not a nicety. An autosave with no memory turns one bad
-- second into permanent loss: a page that comes up empty after a refresh,
-- for any reason at all, writes that emptiness over an hour of work.
-- gt-draft.js refuses that particular save, but the history is what makes
-- every other way of losing ground recoverable.
--
-- Until this is run the portal still remembers each tool's last state, and
-- its history, in the browser it was entered in; this is what makes both
-- follow the account to another machine. assets/gt-draft.js notices a table
-- is absent, stops asking for it, and carries on locally, so running this
-- later is safe.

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


-- ---------------------------------------------------------------------------
-- Edit history: every meaningful state, so a bad save is never the end of it.
-- ---------------------------------------------------------------------------

create table if not exists public.gt_tool_revisions (
  id         bigint      generated always as identity primary key,
  user_id    uuid        not null references auth.users (id) on delete cascade,
  tool       text        not null,
  state      jsonb       not null,
  -- How much was filled in. Kept alongside the state so the history can be
  -- listed, and a collapse spotted, without parsing every revision.
  substance  integer     not null default 0,
  reason     text,
  created_at timestamptz not null default now()
);

comment on table public.gt_tool_revisions is
  'Edit history for one subsystem, per account. Append-only; pruned to the newest few dozen.';

-- The only query this table serves: one account's history for one tool,
-- newest first.
create index if not exists gt_tool_revisions_recent
  on public.gt_tool_revisions (user_id, tool, created_at desc);

alter table public.gt_tool_revisions enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'gt_tool_revisions'
                   and policyname = 'gt_tool_revisions_select_own') then
    create policy gt_tool_revisions_select_own on public.gt_tool_revisions
      for select using (auth.uid() = user_id);
  end if;

  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'gt_tool_revisions'
                   and policyname = 'gt_tool_revisions_insert_own') then
    create policy gt_tool_revisions_insert_own on public.gt_tool_revisions
      for insert with check (auth.uid() = user_id);
  end if;

  if not exists (select 1 from pg_policies
                 where schemaname = 'public' and tablename = 'gt_tool_revisions'
                   and policyname = 'gt_tool_revisions_delete_own') then
    create policy gt_tool_revisions_delete_own on public.gt_tool_revisions
      for delete using (auth.uid() = user_id);
  end if;
  -- No update policy on purpose: a revision is a record of what was, and
  -- nothing in the portal has any business rewriting one.
end $$;

-- Keep the newest fifty per tool. Without this the table grows for as long as
-- the practice uses the portal, and nobody is going to prune it by hand.
create or replace function public.gt_prune_tool_revisions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.gt_tool_revisions r
   where r.user_id = new.user_id
     and r.tool = new.tool
     and r.id not in (
       select id from public.gt_tool_revisions
        where user_id = new.user_id and tool = new.tool
        order by created_at desc, id desc
        limit 50
     );
  return null;
end $$;

drop trigger if exists gt_tool_revisions_prune on public.gt_tool_revisions;
create trigger gt_tool_revisions_prune
  after insert on public.gt_tool_revisions
  for each row execute function public.gt_prune_tool_revisions();
