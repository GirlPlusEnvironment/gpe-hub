create unique index admin_hub_email_change_pending_profile
on public.admin_action_audit_log(profile_id)
where action = 'hub_email_change_pending';

create or replace function public.service_admin_hub_email_change(
  p_action text, p_actor uuid, p_profile uuid, p_target_email text, p_expected_auth_email text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  profile public.profiles%rowtype;
  operation public.admin_action_audit_log%rowtype;
  current_email text;
  target text := lower(trim(p_target_email));
begin
  if p_actor is null or not public.is_admin(p_actor) then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  if target is null or char_length(target) > 254 or target !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'Enter a valid email address.';
  end if;

  perform pg_advisory_xact_lock(hashtext('hub_email_change:' || target));
  select p.* into profile from public.profiles p where p.id = p_profile for update;
  if not found then raise exception 'Hub profile not found.'; end if;
  select lower(u.email) into current_email from auth.users u where u.id = p_profile;
  if current_email is null then raise exception 'Hub Auth account has no current email.'; end if;
  select a.* into operation from public.admin_action_audit_log a
  where a.profile_id = p_profile and a.action = 'hub_email_change_pending';
  if operation.id is not null and operation.new_state->>'email' is distinct from target then
    raise exception 'A different email change is pending for this profile. Resolve that change first.';
  end if;
  if exists (select 1 from auth.users u where u.id <> p_profile and lower(u.email) = target)
    or exists (select 1 from public.profiles p where p.id <> p_profile and lower(p.email) = target)
    or exists (select 1 from public.membership_access m where m.normalized_email = target and (
      (m.user_id is not null and m.user_id <> p_profile)
      or (m.neon_account_id is not null and m.neon_account_id is distinct from profile.neon_account_id)
    ))
    or exists (select 1 from public.hub_invitations h where h.normalized_email = target and (
      (h.user_id is not null and h.user_id <> p_profile)
      or (h.neon_account_id is not null and h.neon_account_id is distinct from profile.neon_account_id)
    ))
    or exists (select 1 from public.admin_action_audit_log a where a.profile_id <> p_profile
      and a.action = 'hub_email_change_pending' and a.new_state->>'email' = target) then
    raise exception 'The requested email is associated with another identity or pending change.';
  end if;

  if p_action = 'inspect' then
    return jsonb_build_object(
      'authEmail', current_email, 'profileEmail', profile.email, 'targetEmail', target,
      'neonAccountId', profile.neon_account_id, 'pending', operation.id is not null
    );
  elsif p_action = 'begin' then
    if current_email is distinct from lower(trim(p_expected_auth_email)) then
      raise exception 'Auth email changed after preview. Preview the change again.';
    end if;
    if operation.id is null then
      insert into public.admin_action_audit_log (admin_id, participant_key, profile_id, action, previous_state, new_state)
      values (p_actor, 'profile:' || p_profile, p_profile, 'hub_email_change_pending',
        jsonb_build_object('auth_email', current_email, 'profile_email', profile.email, 'neon_account_id', profile.neon_account_id),
        jsonb_build_object('email', target))
      returning * into operation;
    end if;
    return jsonb_build_object('operationId', operation.id, 'authEmail', current_email);
  elsif p_action = 'finish' then
    if operation.id is null or current_email <> target then
      raise exception 'Auth has not confirmed the requested email.';
    end if;
    update public.profiles set email = target where id = p_profile;
    update public.hub_participant_directory set normalized_email = target where profile_id = p_profile;
    update public.admin_action_audit_log
      set action = 'hub_email_change_completed',
          new_state = jsonb_build_object('auth_email', target, 'profile_email', target, 'neon_account_id', profile.neon_account_id),
          metadata = jsonb_build_object('completed_at', now(), 'completed_by', p_actor)
    where id = operation.id;
    return jsonb_build_object('operationId', operation.id, 'authEmail', target, 'profileEmail', target);
  end if;
  raise exception 'Unknown Hub email operation.';
end;
$$;

revoke all on function public.service_admin_hub_email_change(text, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.service_admin_hub_email_change(text, uuid, uuid, text, text) to service_role;
