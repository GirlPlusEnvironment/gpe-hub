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
