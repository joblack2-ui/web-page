create table if not exists public.shams_discovered_providers (
  provider_id text primary key,
  provider text not null,
  model_id text not null,
  model_name text not null,
  base_url text not null,
  protocol text not null default 'openai-chat-completions',
  anonymous_rpm integer not null default 0 check (anonymous_rpm >= 0),
  status text not null default 'discovered'
    check (status in ('discovered','active','cooldown','unavailable')),
  last_used_at timestamptz,
  cooldown_until timestamptz,
  failure_count integer not null default 0 check (failure_count >= 0),
  last_error text,
  metadata jsonb not null default '{}'::jsonb,
  discovered_at timestamptz not null default now(),
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.shams_discovered_providers enable row level security;
revoke all on table public.shams_discovered_providers from public, anon, authenticated;
grant all on table public.shams_discovered_providers to service_role;

create index if not exists shams_discovered_providers_route_idx
  on public.shams_discovered_providers (provider, status, last_used_at);
