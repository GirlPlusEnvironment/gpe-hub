create table public.hub_identity_reconciliations (
  id uuid primary key default gen_random_uuid(),
  retired_profile_id uuid not null unique references public.profiles(id),
  canonical_profile_id uuid not null references public.profiles(id),
  retired_email text not null unique check (retired_email = lower(retired_email)),
  retired_neon_account_id text not null unique,
  canonical_neon_account_id text not null unique,
  neon_review_status text not null default 'needs_review' check (neon_review_status in ('needs_review', 'resolved')),
  created_at timestamptz not null default now(),
  check (retired_profile_id <> canonical_profile_id),
  check (retired_neon_account_id <> canonical_neon_account_id)
);
alter table public.hub_identity_reconciliations enable row level security;
revoke all on public.hub_identity_reconciliations from anon, authenticated;
grant select on public.hub_identity_reconciliations to authenticated, service_role;
create policy admin_read_hub_identity_reconciliations on public.hub_identity_reconciliations
for select to authenticated using (public.is_admin((select auth.uid())));

create function public.is_retired_hub_identity(p_profile_id uuid default null, p_email text default null, p_neon_id text default null)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.hub_identity_reconciliations r
    where r.retired_profile_id = p_profile_id or r.retired_email = lower(trim(p_email))
       or r.retired_neon_account_id = p_neon_id
  )
$$;
revoke all on function public.is_retired_hub_identity(uuid,text,text) from public, anon, authenticated;
grant execute on function public.is_retired_hub_identity(uuid,text,text) to service_role;

create function public.hub_competitive_excluded(p_profile_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select public.can_manage_camp(p_profile_id)
    or public.is_retired_hub_identity(p_profile_id)
    or exists (
      select 1 from auth.users u where u.id = p_profile_id
        and u.email_confirmed_at is not null
        and lower(trim(u.email)) ~ '^[^@]+@girlplusenvironment[.]org$'
    )
$$;

create function public.guard_reconciled_hub_profile()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  link public.hub_identity_reconciliations%rowtype;
begin
  select * into link from public.hub_identity_reconciliations where retired_profile_id = new.id;
  if found then
    if new.account_status <> 'deactivated'
      or new.email is distinct from link.retired_email or new.neon_account_id is distinct from link.retired_neon_account_id then
      raise exception 'This Hub profile has been retired through account reconciliation.';
    end if;
    return new;
  end if;
  if public.is_retired_hub_identity(null, new.email, new.neon_account_id) then
    raise exception 'The retired Hub identity cannot be linked to a profile.';
  end if;
  select * into link from public.hub_identity_reconciliations where canonical_profile_id = new.id and neon_review_status = 'needs_review';
  if found and new.neon_account_id is distinct from link.canonical_neon_account_id then
    raise exception 'The canonical Neon link is reserved while reconciliation is under review.';
  end if;
  if exists (select 1 from public.hub_identity_reconciliations r where r.canonical_neon_account_id = new.neon_account_id
      and r.canonical_profile_id <> new.id and r.neon_review_status = 'needs_review') then
    raise exception 'The canonical Neon link already belongs to a reconciled Hub profile.';
  end if;
  return new;
end;
$$;
create trigger guard_reconciled_hub_profile before insert or update of email, neon_account_id, account_status on public.profiles
for each row execute function public.guard_reconciled_hub_profile();

create function public.guard_reconciled_membership_link()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  link public.hub_identity_reconciliations%rowtype;
begin
  select * into link from public.hub_identity_reconciliations r
  where r.retired_neon_account_id = new.neon_account_id or r.retired_email = new.normalized_email;
  if found then
    if tg_op = 'INSERT' then
      -- Allow an existing cache row to reach ON CONFLICT, but never recreate it.
      if new.neon_account_id is distinct from link.retired_neon_account_id
        or not exists (select 1 from public.membership_access where neon_account_id = new.neon_account_id)
        or (new.user_id is not null and new.user_id <> link.retired_profile_id) then
        raise exception 'Retired Neon membership cannot be recreated or relinked.';
      end if;
    else
      -- Keep the archived cache association and membership evidence intact.
      return old;
    end if;
  end if;
  if exists (select 1 from public.hub_identity_reconciliations r where r.canonical_neon_account_id = new.neon_account_id
      and r.neon_review_status = 'needs_review' and new.user_id is not null and new.user_id <> r.canonical_profile_id) then
    raise exception 'The canonical Neon membership is reserved for its reconciled Hub profile.';
  end if;
  if tg_op = 'UPDATE' and exists (select 1 from public.hub_identity_reconciliations r
    where r.canonical_neon_account_id = old.neon_account_id and r.neon_review_status = 'needs_review'
      and (new.neon_account_id is distinct from old.neon_account_id or new.user_id is distinct from old.user_id)) then
    raise exception 'The canonical Neon membership link cannot be overwritten during review.';
  end if;
  return new;
end;
$$;
create trigger guard_reconciled_membership_link before insert or update on public.membership_access
for each row execute function public.guard_reconciled_membership_link();

create function public.guard_retired_hub_invitation()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if public.is_retired_hub_identity(new.user_id,new.normalized_email,new.neon_account_id) then
    raise exception 'The retired Hub identity is ineligible for invitations.';
  end if;
  return new;
end;
$$;
create trigger guard_retired_hub_invitation before insert on public.hub_invitations
for each row execute function public.guard_retired_hub_invitation();

create function public.filter_reconciled_directory_identity()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  link public.hub_identity_reconciliations%rowtype;
begin
  select * into link from public.hub_identity_reconciliations
  where canonical_profile_id = new.profile_id and neon_review_status = 'needs_review';
  if found then
    new.neon_account_id := link.canonical_neon_account_id;
    new.reconciliation_status := 'needs_reconciliation';
    new.raw_refs := coalesce(new.raw_refs, '{}'::jsonb) ||
      jsonb_build_object('neonDuplicateReview', true, 'identityReconciliationId', link.id);
  elsif public.is_retired_hub_identity(coalesce(new.profile_id,new.auth_user_id),new.normalized_email,new.neon_account_id) then
    return null;
  end if;
  return new;
end;
$$;
create trigger filter_reconciled_directory_identity before insert or update on public.hub_participant_directory
for each row execute function public.filter_reconciled_directory_identity();

create function public.is_retired_hub_profile(p_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$ select public.is_retired_hub_identity(p_id) $$;

create policy profiles_hide_retired_hub_identities on public.profiles as restrictive for select
  using (not public.is_retired_hub_profile(id));

revoke all on function public.guard_reconciled_hub_profile() from public, anon, authenticated;
revoke all on function public.guard_reconciled_membership_link() from public, anon, authenticated;
revoke all on function public.guard_retired_hub_invitation() from public, anon, authenticated;
revoke all on function public.filter_reconciled_directory_identity() from public, anon, authenticated;

create or replace view public.gpe_ongoing_member_leaderboard
as
select
  p.id as user_id,
  p.username,
  p.full_name,
  p.avatar_url,
  coalesce(sum(pt.points_earned) filter (
    where pt.counts_for_ongoing
      and pt.approval_status = 'approved'
  ), 0)::integer as points,
  rank() over (
    order by coalesce(sum(pt.points_earned) filter (
      where pt.counts_for_ongoing
        and pt.approval_status = 'approved'
    ), 0) desc, p.created_at asc
  )::integer as rank,
  max(pt.occurred_at) filter (
    where pt.counts_for_ongoing
      and pt.approval_status = 'approved'
  ) as last_point_at
from public.profiles p
left join public.point_transactions pt
  on pt.user_id = p.id
where not public.hub_competitive_excluded(p.id) and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
group by p.id, p.username, p.full_name, p.avatar_url, p.created_at;

create or replace function public.get_ongoing_member_leaderboard(
  p_days integer default null,
  p_limit integer default 10
)
returns table (
  user_id uuid,
  username text,
  full_name text,
  avatar_url text,
  points integer,
  rank integer,
  last_point_at timestamptz
)
language sql
security definer
set search_path = public
as $$
  with scored as (
    select
      p.id as user_id,
      p.username,
      p.full_name,
      p.avatar_url,
      coalesce(sum(pt.points_earned) filter (
        where pt.counts_for_ongoing
          and pt.approval_status = 'approved'
          and (p_days is null or pt.occurred_at >= now() - make_interval(days => p_days))
      ), 0)::integer as points,
      max(pt.occurred_at) filter (
        where pt.counts_for_ongoing
          and pt.approval_status = 'approved'
          and (p_days is null or pt.occurred_at >= now() - make_interval(days => p_days))
      ) as last_point_at,
      p.created_at
    from public.profiles p
    left join public.point_transactions pt
      on pt.user_id = p.id
    where public.profile_has_active_membership(p.id)
      and not public.hub_competitive_excluded(p.id) and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
    group by p.id, p.username, p.full_name, p.avatar_url, p.created_at
  ),
  ranked as (
    select
      scored.user_id,
      scored.username,
      scored.full_name,
      scored.avatar_url,
      scored.points,
      rank() over (order by scored.points desc, scored.created_at asc)::integer as rank,
      scored.last_point_at
    from scored
    where p_days is null or scored.points <> 0
  )
  select
    ranked.user_id,
    ranked.username,
    ranked.full_name,
    ranked.avatar_url,
    ranked.points,
    ranked.rank,
    ranked.last_point_at
  from ranked
  order by ranked.points desc, ranked.rank asc
  limit greatest(coalesce(p_limit, 10), 1);
$$;

create or replace view public.gpe_camp_leaderboard
as
select
  sm.season_id,
  s.slug as season_slug,
  sm.id as season_member_id,
  sm.user_id,
  case when public.is_admin(auth.uid()) then sm.contact_email end as contact_email,
  case when public.is_admin(auth.uid()) then sm.neon_account_id end as neon_account_id,
  sm.cabin_id,
  c.name as cabin_name,
  p.username,
  p.full_name,
  p.avatar_url,
  coalesce(sum(pt.points_earned) filter (
    where pt.counts_for_season
      and pt.approval_status = 'approved'
  ), 0)::integer as points,
  count(distinct pt.source_id) filter (
    where pt.counts_for_season
      and pt.approval_status = 'approved'
      and pt.challenge_id is not null
      and pt.source_id is not null
  )::integer as approved_challenge_count,
  rank() over (
    partition by sm.season_id
    order by coalesce(sum(pt.points_earned) filter (
      where pt.counts_for_season
        and pt.approval_status = 'approved'
    ), 0) desc, sm.joined_at asc
  )::integer as rank,
  now() as updated_at
from public.gpe_season_members sm
join public.gpe_seasons s
  on s.id = sm.season_id
join public.profiles p
  on p.id = sm.user_id
left join public.gpe_cabins c
  on c.id = sm.cabin_id
left join public.point_transactions pt
  on pt.season_id = sm.season_id
 and (
   pt.season_member_id = sm.id
   or (pt.season_member_id is null and pt.user_id = sm.user_id)
 )
where sm.status in ('registered', 'active')
  and public.profile_has_active_membership(p.id)
  and not public.hub_competitive_excluded(p.id) and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
group by
  sm.season_id,
  s.slug,
  sm.id,
  sm.user_id,
  sm.contact_email,
  sm.neon_account_id,
  sm.cabin_id,
  c.name,
  p.username,
  p.full_name,
  p.avatar_url,
  sm.joined_at;

create or replace view public.gpe_camp_cabin_leaderboard
as
with cabin_members as (
  select
    sm.season_id,
    sm.cabin_id,
    count(distinct sm.id)::integer as member_count
  from public.gpe_season_members sm
  join public.profiles p
    on p.id = sm.user_id
  where sm.status in ('registered', 'active')
    and sm.cabin_id is not null
    and public.profile_has_active_membership(p.id)
  and not public.hub_competitive_excluded(p.id) and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
  group by sm.season_id, sm.cabin_id
)
select
  s.id as season_id,
  c.id as cabin_id,
  c.name as cabin_name,
  coalesce(sum(pt.points_earned) filter (
    where pt.counts_for_cabin
      and pt.approval_status = 'approved'
      and pt.cabin_id = c.id
      and pt.season_id = s.id
      and public.profile_has_active_membership(pt.user_id)
      and not public.hub_competitive_excluded(pt.user_id) and not public.is_hub_test_identity(pt.user_id)
  ), 0)::integer as points,
  coalesce(max(cm.member_count), 0)::integer as member_count,
  rank() over (
    partition by s.id
    order by coalesce(sum(pt.points_earned) filter (
      where pt.counts_for_cabin
        and pt.approval_status = 'approved'
        and pt.cabin_id = c.id
        and pt.season_id = s.id
        and public.profile_has_active_membership(pt.user_id)
      and not public.hub_competitive_excluded(pt.user_id) and not public.is_hub_test_identity(pt.user_id)
    ), 0) desc, min(c.display_order) asc
  )::integer as rank,
  now() as updated_at
from public.gpe_seasons s
join public.gpe_cabins c
  on c.season_id = s.id
left join cabin_members cm
  on cm.season_id = s.id
 and cm.cabin_id = c.id
left join public.point_transactions pt
  on pt.season_id = s.id
 and pt.cabin_id = c.id
 and pt.counts_for_cabin
 and pt.approval_status = 'approved'
group by s.id, c.id, c.name;


create or replace view public.gpe_camp_recent_activity
as
select
  pt.id,
  pt.season_id,
  pt.season_member_id,
  pt.user_id,
  pt.challenge_id,
  pt.points_earned as points,
  coalesce(pt.action_type, pt.source, 'camp_action') as reason,
  coalesce(pt.source, 'point_transaction') as source,
  pt.source_id,
  pt.metadata,
  pt.occurred_at,
  pt.created_at,
  p.username,
  p.full_name,
  p.avatar_url,
  ch.title as challenge_title,
  ch.category as challenge_category
from public.point_transactions pt
join public.profiles p
  on p.id = pt.user_id
left join public.gpe_challenges ch
  on ch.id = pt.challenge_id
where pt.season_id is not null
  and pt.counts_for_season
  and pt.approval_status = 'approved'
  and public.profile_has_active_membership(pt.user_id)
  and not public.hub_competitive_excluded(pt.user_id)
  and not public.is_hub_test_identity(pt.user_id);


create or replace function public.award_hub_action_points(
  p_action_type text,
  p_source text,
  p_source_id uuid,
  p_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid := auth.uid();
  rule_row public.hub_point_rules%rowtype;
  awards_today integer;
  transaction_id uuid;
begin
  if actor is null then
    raise exception 'Not authenticated.';
  end if;
  if public.hub_competitive_excluded(actor) then
    return jsonb_build_object('ok', true, 'awarded', false, 'reason', 'staff_ineligible');
  end if;
  if p_source_id is null or nullif(trim(coalesce(p_source, '')), '') is null then
    raise exception 'Point event requires an idempotent source.';
  end if;
  if not public.profile_has_active_membership(actor) then
    return jsonb_build_object('ok', false, 'awarded', false, 'reason', 'inactive_membership');
  end if;

  select * into rule_row
  from public.hub_point_rules
  where action_type = p_action_type
    and active
    and not requires_approval
    and (effective_start is null or effective_start <= now())
    and (effective_end is null or effective_end >= now())
  limit 1;

  if not found or rule_row.point_value <= 0 then
    return jsonb_build_object('ok', true, 'awarded', false, 'reason', 'inactive_rule');
  end if;

  if exists (
    select 1
    from public.point_transactions pt
    where pt.user_id = actor
      and pt.action_type = rule_row.action_type
      and pt.source = p_source
      and pt.source_id = p_source_id
      and pt.points_earned > 0
  ) then
    return jsonb_build_object('ok', true, 'awarded', false, 'reason', 'duplicate_source');
  end if;

  if rule_row.duplicate_strategy = 'daily_cap' and rule_row.max_awards_per_user is not null then
    select count(*)::integer into awards_today
    from public.point_transactions pt
    where pt.user_id = actor
      and pt.action_type = rule_row.action_type
      and pt.points_earned > 0
      and pt.occurred_at >= date_trunc('day', now());

    if awards_today >= rule_row.max_awards_per_user then
      return jsonb_build_object('ok', true, 'awarded', false, 'reason', 'daily_cap');
    end if;
  end if;

  insert into public.point_transactions (
    user_id,
    points_earned,
    source,
    source_id,
    metadata,
    action_type,
    counts_for_ongoing,
    counts_for_season,
    counts_for_cabin,
    approval_status,
    occurred_at,
    created_at
  )
  values (
    actor,
    rule_row.point_value,
    p_source,
    p_source_id,
    coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('rule_action_type', rule_row.action_type),
    rule_row.action_type,
    rule_row.counts_for_ongoing,
    false,
    false,
    'approved',
    now(),
    now()
  )
  returning id into transaction_id;

  if rule_row.counts_for_ongoing then
    update public.profiles
    set points = greatest(0, points + rule_row.point_value),
        updated_at = now()
    where id = actor;
  end if;

  return jsonb_build_object(
    'ok', true,
    'awarded', transaction_id is not null,
    'transaction_id', transaction_id,
    'points', rule_row.point_value
  );
end;
$$;

revoke all on function public.award_hub_action_points(text, text, uuid, jsonb) from public;
grant execute on function public.award_hub_action_points(text, text, uuid, jsonb) to authenticated;

-- Keep review and submission records valid while excluding new staff awards from scoring.
create or replace function public.reject_staff_competitive_award()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipient uuid := new.user_id;
  amount integer;
begin
  if tg_table_name = 'point_transactions' then
    amount := new.points_earned;
  else
    amount := new.points;
    if recipient is null then
      select user_id into recipient from public.gpe_season_members where id = new.season_member_id;
    end if;
  end if;
  if amount > 0 and public.hub_competitive_excluded(recipient) then
    new.counts_for_ongoing := false;
    new.counts_for_season := false;
    new.counts_for_cabin := false;
    new.approval_status := 'rejected';
    new.metadata := coalesce(new.metadata, '{}'::jsonb) || jsonb_build_object('award_exclusion_reason', 'staff_ineligible');
  end if;
  return new;
end;
$$;

create or replace function public.preserve_staff_points_on_award()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.points > old.points and public.hub_competitive_excluded(old.id) then
    new.points := old.points;
  end if;
  return new;
end;
$$;


create or replace function public.admin_search_point_members(
  p_query text,
  p_season_id uuid default null,
  p_limit integer default 25
)
returns table (
  profile_id uuid,
  season_member_id uuid,
  full_name text,
  first_name text,
  last_name text,
  email text,
  membership_status text,
  neon_account_id text,
  ongoing_points integer,
  seasonal_points integer,
  cabin_points integer,
  cabin_id uuid,
  cabin_name text,
  season_id uuid,
  result_rank integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid := auth.uid();
  normalized_query text := lower(regexp_replace(trim(coalesce(p_query, '')), '\s+', ' ', 'g'));
begin
  if actor is null or not public.can_manage_camp(actor) then
    raise exception 'Not authorized to search point members.';
  end if;
  if length(normalized_query) < 2 then
    return;
  end if;

  return query
  with candidates as (
    select
      p.id as profile_id,
      sm.id as season_member_id,
      p.full_name,
      p.first_name,
      p.last_name,
      p.email,
      coalesce(p.membership_access_state, p.member_status) as membership_status,
      coalesce(p.neon_account_id, sm.neon_account_id) as neon_account_id,
      coalesce(sum(pt.points_earned) filter (
        where pt.counts_for_ongoing and pt.approval_status = 'approved'
      ), 0)::integer as ongoing_points,
      coalesce(sum(pt.points_earned) filter (
        where p_season_id is not null
          and pt.season_id = p_season_id
          and pt.counts_for_season
          and pt.approval_status = 'approved'
      ), 0)::integer as seasonal_points,
      coalesce(sum(pt.points_earned) filter (
        where p_season_id is not null
          and pt.season_id = p_season_id
          and pt.counts_for_cabin
          and pt.approval_status = 'approved'
      ), 0)::integer as cabin_points,
      sm.cabin_id,
      c.name as cabin_name,
      sm.season_id,
      case
        when p.id::text = normalized_query then 1
        when lower(coalesce(p.email, '')) = normalized_query then 2
        when lower(coalesce(p.neon_account_id, sm.neon_account_id, '')) = normalized_query then 3
        when lower(regexp_replace(trim(coalesce(p.full_name, '')), '\s+', ' ', 'g')) = normalized_query then 4
        when lower(coalesce(p.first_name, '')) = normalized_query then 5
        when lower(coalesce(p.last_name, '')) = normalized_query then 6
        else 10
      end as result_rank
    from public.profiles p
    left join public.gpe_season_members sm
      on sm.user_id = p.id
     and (p_season_id is null or sm.season_id = p_season_id)
    left join public.gpe_cabins c
      on c.id = sm.cabin_id
    left join public.point_transactions pt
      on pt.user_id = p.id
    where not public.is_retired_hub_identity(p.id)
      and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
      and (p.id::text = normalized_query
       or lower(coalesce(p.email, '')) like '%' || normalized_query || '%'
       or lower(coalesce(p.neon_account_id, '')) like '%' || normalized_query || '%'
       or lower(coalesce(sm.neon_account_id, '')) like '%' || normalized_query || '%'
       or lower(coalesce(p.first_name, '')) like '%' || normalized_query || '%'
       or lower(coalesce(p.last_name, '')) like '%' || normalized_query || '%'
       or lower(regexp_replace(trim(coalesce(p.full_name, '')), '\s+', ' ', 'g')) like '%' || normalized_query || '%'
       or lower(regexp_replace(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), '\s+', ' ', 'g')) like '%' || normalized_query || '%'
      )
    group by p.id, sm.id, c.name
  )
  select *
  from candidates
  order by result_rank asc, full_name nulls last, email nulls last
  limit greatest(coalesce(p_limit, 25), 1);
end;
$$;
