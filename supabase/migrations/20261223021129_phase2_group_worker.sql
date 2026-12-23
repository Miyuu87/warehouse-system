-- Isolated from stock, order, Phase2 JSON and Claude legacy state.
create table public.phase2_group_worker_state (
  id text primary key check (id='main'),
  mode text not null default 'paused' check(mode in ('paused','trial','apply')),
  audit_at timestamptz not null,
  total integer not null check(total>0),
  lock_token uuid,
  lock_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now(),
  check ((lock_token is null) = (lock_at is null))
);
create table public.phase2_group_worker_queue (
  product_id bigint primary key check(product_id>0),
  expected jsonb not null,
  status text not null default 'pending' check(status in ('pending','verified','skipped','failed')),
  trial boolean not null default false,
  result jsonb,
  updated_at timestamptz not null default now()
);
create index phase2_group_worker_pending_idx on public.phase2_group_worker_queue(status,trial,product_id);
alter table public.phase2_group_worker_state enable row level security;
alter table public.phase2_group_worker_queue enable row level security;
revoke all on public.phase2_group_worker_state, public.phase2_group_worker_queue from public, anon, authenticated;
grant select,insert,update on public.phase2_group_worker_state,public.phase2_group_worker_queue to service_role;
