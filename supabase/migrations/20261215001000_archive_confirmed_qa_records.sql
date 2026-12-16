create table public.hub_test_identities (
  email text primary key,
  profile_id uuid,
  neon_account_id text,
  evidence text not null,
  archived_at timestamptz not null default now()
);
create index hub_test_identities_profile_idx on public.hub_test_identities (profile_id);
create index hub_test_identities_neon_idx on public.hub_test_identities (neon_account_id);

create table public.hub_test_record_archive (
  record_type text not null,
  record_id text not null,
  evidence text not null,
  related jsonb not null default '{}'::jsonb,
  archived_at timestamptz not null default now(),
  primary key (record_type, record_id)
);
alter table public.hub_test_identities enable row level security;
alter table public.hub_test_record_archive enable row level security;
revoke all on public.hub_test_identities, public.hub_test_record_archive from public, anon, authenticated;
grant select on public.hub_test_record_archive to authenticated;
create policy hub_test_archive_admin_inventory on public.hub_test_record_archive for select to authenticated
  using (public.is_admin((select auth.uid())));

-- The controlled alias is documented in the 2026-08-01 production smoke audit and corroborated
-- by live smoke metadata. The named QA member is explicitly identified by the same audit.
create function public.is_hub_qa_alias(p_email text)
returns boolean
language sql immutable
set search_path = ''
as $$
  select coalesce(lower(p_email) ~ '^gpe-smoke\+[a-z0-9-]+@girlplusenvironment\.org$'
    or lower(p_email) = 'hub-qa-active-member@girlplusenvironment.org', false)
$$;

insert into public.hub_test_identities (email, profile_id, neon_account_id, evidence)
with candidates as (
  select lower(email) as email, id as profile_id, null::text as neon_account_id, 2 as priority from auth.users
  union all select lower(email), id, neon_account_id, 1 from public.profiles
  union all select lower(normalized_email), user_id, neon_account_id, 3 from public.membership_access
  union all select lower(email_normalized), hub_profile_id, neon_account_id, 4 from public.constituent_leads
  union all select lower(email_normalized), null::uuid, neon_account_id, 5 from public.gpe_form_submissions
  union all select lower(normalized_email), user_id, neon_account_id, 6 from public.hub_invitations
), confirmed as (
  select * from candidates where public.is_hub_qa_alias(email)
), grouped as (
  select email,
    (array_agg(profile_id order by priority) filter (where profile_id is not null))[1] as profile_id,
    case when count(distinct neon_account_id) = 1 then min(neon_account_id) end as neon_account_id
  from confirmed group by email
)
select g.email, g.profile_id,
  case when exists (select 1 from candidates c where c.neon_account_id = g.neon_account_id
    and c.email is not null and not public.is_hub_qa_alias(c.email)) then null else g.neon_account_id end,
  case when g.email = 'hub-qa-active-member@girlplusenvironment.org' then 'Production smoke audit explicitly identifies the QA certification member.'
    else 'Controlled GPE production smoke alias documented in the production smoke audit.' end
from grouped g;

create function public.is_hub_test_identity(p_profile_id uuid, p_email text default null, p_neon_account_id text default null)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select public.is_hub_qa_alias(p_email) or exists (
    select 1 from public.hub_test_identities t
    where t.profile_id = p_profile_id or t.email = lower(p_email)
      or (t.neon_account_id = p_neon_account_id and p_profile_id is null
        and (p_email is null or public.is_hub_qa_alias(p_email)))
  )
$$;

create function public.is_hub_test_record(p_type text, p_id text)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (select 1 from public.hub_test_record_archive a where a.record_type = p_type and a.record_id = p_id)
$$;

insert into public.hub_test_record_archive (record_type, record_id, evidence, related)
with lead as (
  select l.* from public.constituent_leads l where public.is_hub_test_identity(l.hub_profile_id,l.email_normalized,l.neon_account_id)
), actions as (
  select a.* from public.lead_actions a where public.is_hub_test_identity(a.user_id) or a.lead_id in (select id from lead)
), events as (
  select e.* from public.gpe_point_events e where public.is_hub_test_identity(e.user_id,e.email_normalized) or e.lead_action_id in (select id from actions)
), fixtures as (
  select 'auth_user' as kind, u.id::text as id, 'Controlled or documented QA account' as source, jsonb_build_object('email',u.email) as links
  from auth.users u where public.is_hub_test_identity(u.id,u.email)
  union all select 'profile',p.id::text,'Controlled or documented QA profile',jsonb_build_object('neonAccountId',p.neon_account_id)
  from public.profiles p where public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
  union all select 'membership',m.id::text,'Explicit QA source or confirmed QA identity',jsonb_build_object('neonAccountId',m.neon_account_id,'neonMembershipId',m.neon_membership_id,'profileId',m.user_id)
  from public.membership_access m where m.source in ('qa-live-certification','hub_listing_ui_smoke_20260804') or public.is_hub_test_identity(m.user_id,m.normalized_email,m.neon_account_id)
  union all select 'participant',d.participant_key,'Confirmed QA identity',jsonb_build_object('profileId',d.profile_id,'neonAccountId',d.neon_account_id)
  from public.hub_participant_directory d where public.is_hub_test_identity(coalesce(d.profile_id,d.auth_user_id),d.normalized_email,d.neon_account_id)
  union all select 'invitation',h.id::text,'Confirmed QA recipient',jsonb_build_object('userId',h.user_id,'neonAccountId',h.neon_account_id)
  from public.hub_invitations h where public.is_hub_test_identity(h.user_id,h.normalized_email,h.neon_account_id)
  union all select 'lead',l.id::text,'Confirmed QA identity',jsonb_build_object('profileId',l.hub_profile_id,'neonAccountId',l.neon_account_id) from lead l
  union all select 'lead_action',a.id::text,'Confirmed QA submitter or associated lead',jsonb_build_object('leadId',a.lead_id,'actionType',a.action_type,'formSubmissionId',a.form_submission_id) from actions a
  union all select 'form_submission',s.id::text,'Confirmed QA submitter or documented smoke submission',jsonb_build_object('form',s.form_key,'leadId',s.lead_id,'neonAccountId',s.neon_account_id)
  from public.gpe_form_submissions s where public.is_hub_test_identity(null,s.email_normalized,s.neon_account_id)
    or s.id in ('06bdbe7d-fab3-4454-a882-3bbd97f54592','9f71835c-bc04-4f00-a687-445a29e00ab6','1a17a269-c784-4e4a-a734-727a1aff41dc')
  union all select 'camp_member',m.id::text,'Confirmed QA Camp member',jsonb_build_object('profileId',m.user_id,'seasonId',m.season_id)
  from public.gpe_season_members m where public.is_hub_test_identity(m.user_id,m.contact_email,m.neon_account_id)
  union all select 'camp_submission',s.id::text,'Confirmed QA Camp submitter',jsonb_build_object('profileId',s.user_id,'seasonMemberId',s.season_member_id,'formSubmissionId',s.form_submission_id)
  from public.gpe_camp_challenge_submissions s where public.is_hub_test_identity(coalesce(s.user_id,s.authenticated_user_id),s.contact_email,s.neon_account_id)
  union all select 'camp_action',a.id::text,'Action belongs to a confirmed QA Camp submission',jsonb_build_object('submissionId',a.submission_id,'challengeId',a.challenge_id)
  from public.gpe_camp_submission_actions a join public.gpe_camp_challenge_submissions s on s.id=a.submission_id
  where public.is_hub_test_identity(coalesce(s.user_id,s.authenticated_user_id),s.contact_email,s.neon_account_id)
  union all select 'camp_ledger',t.id::text,'Confirmed QA recipient; canonical row retained',jsonb_build_object('profileId',t.user_id,'transactionId',t.general_point_transaction_id)
  from public.gpe_camp_points_ledger t where public.is_hub_test_identity(t.user_id) or exists (
    select 1 from public.gpe_season_members m where m.id=t.season_member_id and public.is_hub_test_identity(m.user_id,m.contact_email,m.neon_account_id)
  )
  union all select 'pending_point_award',a.id::text,'Confirmed QA pending award; canonical row retained',jsonb_build_object('profileId',a.user_id,'pointEventId',a.point_event_id)
  from public.gpe_pending_point_awards a where public.is_hub_test_identity(a.user_id,a.email_normalized) or a.point_event_id in (select id from events)
  union all select 'point_event',e.id::text,'Confirmed QA point source',jsonb_build_object('leadActionId',e.lead_action_id,'transactionId',e.point_transaction_id) from events e
  union all select 'point_transaction',t.id::text,'Confirmed QA recipient or linked point event; canonical row retained',jsonb_build_object('profileId',t.user_id,'sourceId',t.source_id)
  from public.point_transactions t where public.is_hub_test_identity(t.user_id) or t.id in (select point_transaction_id from events)
  union all select 'listing',l.id::text,'Confirmed QA author or explicit QA publication metadata',jsonb_build_object('category',l.category,'profileId',l.submitted_by,'formSubmissionId',l.metadata->>'hub_form_submission_id')
  from public.listings l where public.is_hub_test_identity(l.submitted_by)
    or l.id in ('b7580f2d-7560-4be6-9083-a4541a232ded','42a2181b-63af-431e-bdaa-1766d4098804','0420b1db-6118-4a3a-8b88-143e3ad6d74a','4f07821a-cd28-4cd3-a2e4-1fd8df255099','2a7ea2a0-d7fa-4edd-ba2b-e44fbb789f54')
  union all select 'post',p.id::text,'Confirmed QA author',jsonb_build_object('profileId',p.user_id)
  from public.posts p where public.is_hub_test_identity(p.user_id)
  union all select 'enrollment_recipient',r.id::text,'Confirmed QA recipient',jsonb_build_object('campaignId',r.campaign_id,'invitationId',r.invitation_id)
  from public.hub_enrollment_recipients r where public.is_hub_test_identity(null,r.email,r.neon_account_id)
)
select kind,id,source,links from fixtures;

alter table public.listings add column test_archived boolean not null default false;
alter table public.posts add column test_archived boolean not null default false;
alter table public.gpe_form_submissions add column test_archived boolean not null default false;
alter table public.lead_actions add column test_archived boolean not null default false;

update public.gpe_form_submissions s set test_archived = true where public.is_hub_test_record('form_submission',s.id::text);
update public.lead_actions a set test_archived = true where public.is_hub_test_record('lead_action',a.id::text);

update public.listings l set test_archived = true, is_hidden = true,
  moderation_status = case when l.is_removed then l.moderation_status else 'hidden' end
where public.is_hub_test_record('listing',l.id::text);
update public.posts p set test_archived = true, is_hidden = true,
  moderation_status = case when p.is_removed then p.moderation_status else 'hidden' end
where public.is_hub_test_record('post',p.id::text);

create policy profiles_hide_test_records on public.profiles as restrictive for select
  using (id = (select auth.uid()) or not public.is_hub_test_identity(id,email,neon_account_id));
create policy archived_listings_visibility on public.listings as restrictive for select
  using (public.is_admin((select auth.uid())) or not public.is_hub_test_record('listing',id::text));
create policy archived_posts_visibility on public.posts as restrictive for select
  using (public.is_admin((select auth.uid())) or not public.is_hub_test_record('post',id::text));

do $$
declare relation record;
begin
  for relation in select * from (values
    ('membership_access','membership'),('hub_invitations','invitation'),
    ('gpe_season_members','camp_member'),('gpe_camp_challenge_submissions','camp_submission'),
    ('lead_actions','lead_action'),('gpe_form_submissions','form_submission'),
    ('gpe_point_events','point_event'),('point_transactions','point_transaction'),
    ('gpe_camp_submission_actions','camp_action'),('gpe_camp_points_ledger','camp_ledger'),('gpe_pending_point_awards','pending_point_award')
  ) x(table_name,record_type)
  loop
    execute format('create policy hide_archived_qa on public.%I as restrictive for select to authenticated using (not public.is_hub_test_record(%L,id::text))',
      relation.table_name,relation.record_type);
  end loop;
end
$$;

-- Team GPE and Hub administrator roles are the authoritative staff designation.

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
where not public.can_manage_camp(p.id) and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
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
      and not public.can_manage_camp(p.id) and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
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
  and not public.can_manage_camp(p.id) and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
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
  and not public.can_manage_camp(p.id) and not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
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
      and not public.can_manage_camp(pt.user_id) and not public.is_hub_test_identity(pt.user_id)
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
      and not public.can_manage_camp(pt.user_id) and not public.is_hub_test_identity(pt.user_id)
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


create or replace function public.admin_get_hub_member_roster(
  p_query text default null,
  p_limit integer default 50,
  p_offset integer default 0,
  p_hub_status text default 'all',
  p_neon_status text default 'all',
  p_reconciliation_status text default 'all',
  p_camp_status text default 'all',
  p_points_filter text default 'all',
  p_activity_filter text default 'all',
  p_sort text default 'last_activity_desc'
)
returns table (
  total_count bigint,
  participant_key text,
  profile_id uuid,
  auth_user_id uuid,
  season_member_id uuid,
  display_name text,
  email text,
  hub_profile_status text,
  hub_account_status text,
  neon_account_status text,
  neon_membership_status text,
  neon_account_id text,
  neon_membership_id text,
  camp_status text,
  invitation_status text,
  onboarding_status text,
  reconciliation_status text,
  identity_confidence text,
  source_kinds text[],
  current_hub_points integer,
  current_season_points integer,
  current_camp_points integer,
  pending_points integer,
  past_actions_count integer,
  last_activity_at timestamptz,
  signup_started_at timestamptz,
  joined_at timestamptz,
  last_refreshed_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid := auth.uid();
  normalized_query text := lower(regexp_replace(trim(coalesce(p_query, '')), '\s+', ' ', 'g'));
  effective_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  effective_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  if actor is null or not public.is_admin(actor) then
    raise exception 'Admin access required.';
  end if;

  return query
  with filtered as (
    select d.*
    from public.hub_participant_directory d
    where public.is_hub_test_identity(coalesce(d.profile_id,d.auth_user_id), d.normalized_email,d.neon_account_id)
      = (coalesce(p_activity_filter, 'all') = 'test_records')
      and (
        normalized_query = ''
        or lower(coalesce(d.display_name, '')) like '%' || normalized_query || '%'
        or lower(coalesce(d.normalized_email, '')) like '%' || normalized_query || '%'
        or lower(coalesce(d.neon_account_id, '')) like '%' || normalized_query || '%'
        or lower(coalesce(d.neon_membership_id, '')) like '%' || normalized_query || '%'
        or d.profile_id::text = normalized_query
        or d.auth_user_id::text = normalized_query
      )
      and (p_hub_status = 'all' or d.hub_profile_status = p_hub_status or d.hub_account_status = p_hub_status)
      and (p_neon_status = 'all' or d.neon_account_status = p_neon_status or d.neon_membership_status = p_neon_status)
      and (p_reconciliation_status = 'all' or d.reconciliation_status = p_reconciliation_status)
      and (p_camp_status = 'all' or coalesce(d.camp_status, 'none') = p_camp_status)
      and (
        p_points_filter = 'all'
        or (p_points_filter = 'has_points' and (d.current_hub_points <> 0 or d.current_season_points <> 0 or d.current_camp_points <> 0))
        or (p_points_filter = 'no_points' and d.current_hub_points = 0 and d.current_season_points = 0 and d.current_camp_points = 0)
        or (p_points_filter = 'pending_points' and d.pending_points > 0)
      )
      and (
        p_activity_filter in ('all', 'test_records')
        or (p_activity_filter = 'recent' and d.last_activity_at >= now() - interval '30 days')
        or (p_activity_filter = 'inactive' and (d.last_activity_at is null or d.last_activity_at < now() - interval '90 days'))
        or (p_activity_filter = 'incomplete_signup' and d.onboarding_status <> 'complete')
        or (p_activity_filter = 'pending_invite' and coalesce(d.invitation_status, '') in ('pending', 'sent'))
      )
  ),
  counted as (
    select filtered.*, count(*) over () as total_count
    from filtered
  )
  select
    c.total_count,
    c.participant_key,
    c.profile_id,
    c.auth_user_id,
    c.season_member_id,
    c.display_name,
    c.normalized_email as email,
    c.hub_profile_status,
    c.hub_account_status,
    c.neon_account_status,
    c.neon_membership_status,
    c.neon_account_id,
    c.neon_membership_id,
    c.camp_status,
    c.invitation_status,
    c.onboarding_status,
    c.reconciliation_status,
    c.identity_confidence,
    c.source_kinds,
    c.current_hub_points,
    c.current_season_points,
    c.current_camp_points,
    c.pending_points,
    c.past_actions_count,
    c.last_activity_at,
    c.signup_started_at,
    c.joined_at,
    c.last_refreshed_at
  from counted c
  order by
    case when p_sort = 'name_asc' then lower(coalesce(c.display_name, c.normalized_email, '')) end asc,
    case when p_sort = 'joined_desc' then c.joined_at end desc nulls last,
    case when p_sort = 'points_desc' then c.current_hub_points end desc,
    case when p_sort = 'reconciliation' then c.reconciliation_status end asc,
    c.last_activity_at desc nulls last,
    c.signup_started_at desc nulls last
  limit effective_limit
  offset effective_offset;
end;
$$;

-- Read the existing directory together with current Auth, Neon cache, and invitation records.
create or replace function public.admin_hub_enrollment_status(
  p_query text default '',
  p_hub_status text default 'all',
  p_neon_status text default 'all',
  p_invite_status text default 'all',
  p_eligible_only boolean default false,
  p_cooldown_days integer default 7,
  p_limit integer default 25,
  p_offset integer default 0,
  p_keys text[] default null,
  p_invited_before date default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
  cooldown interval := make_interval(days => least(90, greatest(1, coalesce(p_cooldown_days, 7))));
  search text := lower(trim(coalesce(p_query, '')));
begin
  if auth.uid() is null or not public.is_admin(auth.uid()) then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;

  with identity_rows as (
    select distinct on (coalesce(d.neon_account_id, d.participant_key))
      d.participant_key, d.display_name, d.first_name, d.profile_id, d.normalized_email, d.neon_account_id,
      d.reconciliation_status, d.current_hub_points, d.last_activity_at, d.joined_at
    from public.hub_participant_directory d
    where not public.is_hub_test_identity(coalesce(d.profile_id,d.auth_user_id),d.normalized_email,d.neon_account_id)
    order by coalesce(d.neon_account_id, d.participant_key),
      (d.reconciliation_status = 'needs_reconciliation') desc, (d.profile_id is not null) desc,
      d.last_refreshed_at desc, d.participant_key
  ), states as (
    select d.participant_key, d.display_name, coalesce(d.first_name, p.first_name) as first_name, coalesce(m.normalized_email, d.normalized_email) as email,
      d.profile_id, d.neon_account_id, m.neon_membership_id, d.reconciliation_status,
      d.current_hub_points, greatest(d.last_activity_at, u.last_sign_in_at) as last_activity_at,
      coalesce(u.created_at, case when p.id is not null then d.joined_at end) as joined_at,
      u.id as auth_user_id, u.email_confirmed_at,
      case when failed.failed_at > coalesce(i.sent_at, '-infinity'::timestamptz) then 'failed' else i.status end as invitation_status,
      i.sent_at as last_invitation_at, i.accepted_at,
      case when u.id is null then 'no_account'
           when u.email_confirmed_at is null then 'unconfirmed'
           else 'confirmed' end as hub_account_status,
      case
        when m.last_verified_at is null then case when d.neon_account_id is null and d.reconciliation_status = 'missing_neon'
          then 'missing_neon' else 'unknown' end
        when m.is_active and (m.starts_at is null or m.starts_at <= current_date)
          and (m.expires_at is null or m.expires_at >= current_date) then 'active'
        when m.neon_membership_id is not null or nullif(m.membership_status, '') is not null then 'inactive'
        else 'account_only'
      end as neon_status,
      case
        when d.reconciliation_status = 'needs_reconciliation'
          or (d.profile_id is not null and d.profile_id is distinct from u.id)
          or (u.id is not null and d.normalized_email is not null and lower(u.email) is distinct from d.normalized_email)
          then 'needs_reconciliation'
        when u.banned_until > now() or p.account_status <> 'active' or p.moderation_status = 'suspended' then 'suspended'
        when i.sent_at is not null and i.accepted_at is null and u.email_confirmed_at is null then 'invite_pending'
        when u.id is null then 'not_registered'
        when p.id is null then 'account_created'
        when u.email_confirmed_at is null or nullif(trim(p.username), '') is null
          or nullif(trim(p.full_name), '') is null then 'profile_incomplete'
        else 'hub_active'
      end as hub_status,
      m.last_verified_at,
      coalesce(i.sent_at, '-infinity'::timestamptz) + cooldown <= now() as outside_cooldown,
      exists (select 1 from public.gpe_email_suppressions s
        where s.recipient_email = coalesce(m.normalized_email, d.normalized_email)) as suppressed,
      exists (select 1 from public.gpe_email_preferences preference
        where preference.recipient_email = coalesce(m.normalized_email, d.normalized_email)
          and preference.category in ('membership', 'transactional', 'hub_invitation') and not preference.opted_in) as opted_out,
      exists (select 1 from public.hub_participant_directory other
        where other.normalized_email = coalesce(m.normalized_email, d.normalized_email)
          and other.neon_account_id is not null and other.neon_account_id <> d.neon_account_id) as ambiguous_email
    from identity_rows d
    left join public.membership_access m on m.neon_account_id = d.neon_account_id and m.source = 'neon'
    left join lateral (
      select a.id, a.email, a.email_confirmed_at, a.banned_until, a.last_sign_in_at, a.created_at
      from auth.users a
      where a.id = coalesce(d.profile_id, m.user_id)
        or (d.profile_id is null and m.user_id is null and lower(a.email) = coalesce(m.normalized_email, d.normalized_email))
      order by (a.id = coalesce(d.profile_id, m.user_id)) desc nulls last, a.id
      limit 1
    ) u on true
    left join public.profiles p on p.id = u.id
    left join lateral (
      select h.status, h.sent_at, h.accepted_at
      from public.hub_invitations h
      where h.neon_account_id = d.neon_account_id or h.user_id = u.id
        or h.normalized_email = coalesce(m.normalized_email, d.normalized_email)
      order by h.sent_at desc nulls last, h.created_at desc, h.id
      limit 1
    ) i on true
    left join lateral (
      select max(dlv.failed_at) as failed_at
      from public.gpe_email_deliveries dlv where dlv.recipient_email = coalesce(m.normalized_email, d.normalized_email)
        and dlv.template_key = 'existing-member-hub-invite'
    ) failed on true
  ), classified as (
    select states.*,
      (neon_status = 'active' and hub_status in ('not_registered', 'invite_pending', 'account_created', 'profile_incomplete')
        and outside_cooldown and not suppressed and not opted_out and not ambiguous_email
        and coalesce(email, '') ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$') as eligible
    from states
  ), filtered as (
    select * from classified c
    where (p_keys is null or c.participant_key = any(p_keys))
      and (search = '' or strpos(lower(c.display_name), search) > 0 or strpos(lower(c.email), search) > 0)
      and (p_hub_status = 'all' or p_hub_status = c.hub_status)
      and (p_neon_status = 'all' or p_neon_status = c.neon_status)
      and (p_invite_status = 'all' or p_invite_status = coalesce(c.invitation_status, 'none'))
      and (p_invited_before is null or c.last_invitation_at < p_invited_before + 1)
      and (not p_eligible_only or c.eligible)
  ), page as (
    select subset.*, (
      select count(*) from public.constituent_leads cl
      join public.lead_actions la on la.lead_id = cl.id and la.action_type = 'petition_signature'
      where cl.email_normalized = subset.email or cl.hub_profile_id = subset.profile_id or cl.neon_account_id = subset.neon_account_id
    ) as petition_count
    from (
      select * from filtered order by display_name, participant_key
      limit least(100, greatest(1, coalesce(p_limit, 25))) offset greatest(0, coalesce(p_offset, 0))
    ) subset
  )
  select jsonb_build_object(
    'rows', coalesce((select jsonb_agg(to_jsonb(page) order by display_name, participant_key) from page), '[]'::jsonb),
    'total', (select count(*) from filtered),
    'summary', jsonb_build_object(
      'activeNeon', count(*) filter (where neon_status = 'active'),
      'activeNeonHubActive', count(*) filter (where neon_status = 'active' and hub_status = 'hub_active'),
      'activeNeonNotRegistered', count(*) filter (where neon_status = 'active' and hub_status = 'not_registered'),
      'registered', count(distinct auth_user_id),
      'eligibleUnregistered', count(*) filter (where eligible and hub_status = 'not_registered'),
      'pending', count(*) filter (where hub_status = 'invite_pending'),
      'incomplete', count(*) filter (where hub_status in ('account_created', 'profile_incomplete')),
      'conflicts', count(*) filter (where hub_status = 'needs_reconciliation'),
      'failures', count(*) filter (where invitation_status = 'failed'),
      'sent', count(*) filter (where last_invitation_at is not null),
      'activated', count(*) filter (where last_invitation_at is not null and email_confirmed_at >= last_invitation_at),
      'lastVerified', max(last_verified_at),
      'lastSyncedPage', (select a.created_at from public.admin_action_audit_log a
        where a.action = 'neon_membership_page_sync' and a.new_state->>'status' = 'page_synced'
        order by a.created_at desc limit 1)
    )
  ) into result from classified;
  return result;
end;
$$;

revoke all on function public.admin_hub_enrollment_status(text,text,text,text,boolean,integer,integer,integer,text[],date) from public, anon;
grant execute on function public.admin_hub_enrollment_status(text,text,text,text,boolean,integer,integer,integer,text[],date) to authenticated;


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
  and not public.can_manage_camp(pt.user_id)
  and not public.is_hub_test_identity(pt.user_id);


create or replace function public.admin_get_membership_load_table(
  p_query text default null,
  p_limit integer default 50,
  p_offset integer default 0,
  p_status text default 'all',
  p_petition_filter text default 'all',
  p_sort text default 'name_asc'
)
returns table (
  total_count bigint,
  participant_key text,
  profile_id uuid,
  auth_user_id uuid,
  display_name text,
  email text,
  hub_status text,
  membership_status text,
  neon_status text,
  hub_profile_status text,
  hub_account_status text,
  neon_account_status text,
  neon_membership_status text,
  petition_count integer,
  latest_petition_title text,
  latest_petition_status text,
  latest_petition_at timestamptz,
  joined_at timestamptz,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid := auth.uid();
  normalized_query text := lower(regexp_replace(trim(coalesce(p_query, '')), '\s+', ' ', 'g'));
  effective_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  effective_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  if actor is null or not public.is_admin(actor) then
    raise exception 'Admin access required.';
  end if;

  return query
  with petition_stats as (
    select
      d.participant_key,
      count(la.id)::integer as petition_count,
      (array_agg(coalesce(la.action_slug, la.campaign_slug, 'Petition') order by la.occurred_at desc nulls last, la.created_at desc))[1] as latest_petition_title,
      (array_agg(coalesce(la.points_status::text, la.pipeline_status->>'petition', 'recorded') order by la.occurred_at desc nulls last, la.created_at desc))[1] as latest_petition_status,
      max(coalesce(la.occurred_at, la.created_at)) as latest_petition_at,
      lower(coalesce(string_agg(distinct coalesce(la.action_slug, la.campaign_slug, 'Petition'), ' '), '')) as petition_titles_text
    from public.hub_participant_directory d
    left join public.constituent_leads cl
      on (
        (d.normalized_email is not null and cl.email_normalized = d.normalized_email)
        or (d.profile_id is not null and cl.hub_profile_id = d.profile_id)
        or (d.neon_account_id is not null and cl.neon_account_id = d.neon_account_id)
      )
    left join public.lead_actions la
      on la.lead_id = cl.id
      and coalesce(la.action_type, '') = 'petition_signature'
    where not public.is_hub_test_identity(coalesce(d.profile_id,d.auth_user_id),d.normalized_email,d.neon_account_id)
    group by d.participant_key
  ),
  filtered as (
    select
      d.*,
      coalesce(ps.petition_count, 0) as petition_count,
      ps.latest_petition_title,
      ps.latest_petition_status,
      ps.latest_petition_at
    from public.hub_participant_directory d
    left join petition_stats ps on ps.participant_key = d.participant_key
    where not public.is_hub_test_identity(coalesce(d.profile_id,d.auth_user_id),d.normalized_email,d.neon_account_id)
      and (
        normalized_query = ''
        or lower(coalesce(d.display_name, '')) like '%' || normalized_query || '%'
        or lower(coalesce(d.normalized_email, '')) like '%' || normalized_query || '%'
        or lower(coalesce(d.neon_account_id, '')) like '%' || normalized_query || '%'
        or lower(coalesce(d.neon_membership_id, '')) like '%' || normalized_query || '%'
        or d.profile_id::text = normalized_query
        or d.auth_user_id::text = normalized_query
        or lower(coalesce(ps.latest_petition_title, '')) like '%' || normalized_query || '%'
        or coalesce(ps.petition_titles_text, '') like '%' || normalized_query || '%'
      )
      and (
        p_status = 'all'
        or d.hub_profile_status = p_status
        or d.hub_account_status = p_status
        or d.neon_account_status = p_status
        or d.neon_membership_status = p_status
        or d.reconciliation_status = p_status
      )
      and (
        p_petition_filter = 'all'
        or (p_petition_filter = 'has_petitions' and coalesce(ps.petition_count, 0) > 0)
        or (p_petition_filter = 'no_petitions' and coalesce(ps.petition_count, 0) = 0)
      )
  ),
  counted as (
    select filtered.*, count(*) over () as total_count
    from filtered
  )
  select
    c.total_count,
    c.participant_key,
    c.profile_id,
    c.auth_user_id,
    coalesce(c.display_name, c.normalized_email, c.neon_account_id, 'Unknown') as display_name,
    c.normalized_email as email,
    c.hub_profile_status as hub_status,
    coalesce(c.neon_membership_status, c.hub_account_status, 'unknown') as membership_status,
    c.neon_account_status as neon_status,
    c.hub_profile_status,
    c.hub_account_status,
    c.neon_account_status,
    c.neon_membership_status,
    c.petition_count,
    c.latest_petition_title,
    c.latest_petition_status,
    c.latest_petition_at,
    c.joined_at,
    c.signup_started_at as created_at
  from counted c
  order by
    case when p_sort = 'name_asc' then lower(coalesce(c.display_name, c.normalized_email, '')) end asc,
    case when p_sort = 'created_desc' then c.signup_started_at end desc nulls last,
    case when p_sort = 'petitions_desc' then c.petition_count end desc,
    case when p_sort = 'latest_petition_desc' then c.latest_petition_at end desc nulls last,
    lower(coalesce(c.display_name, c.normalized_email, '')) asc
  limit effective_limit
  offset effective_offset;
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
    where not public.is_hub_test_identity(p.id,p.email,p.neon_account_id)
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
