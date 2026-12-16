create or replace function public.admin_hub_member_profile(
  p_profile_id uuid,
  p_changes jsonb default null,
  p_expected jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  profile public.profiles%rowtype;
  previous jsonb;
  updated jsonb;
  auth_email text;
  handle text;
begin
  if actor is null or not public.is_admin(actor) then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;

  select * into profile from public.profiles where id = p_profile_id for update;
  if not found then
    raise exception 'Hub profile not found.';
  end if;
  select email into auth_email from auth.users where id = p_profile_id;
  previous := jsonb_build_object(
    'first_name', profile.first_name, 'last_name', profile.last_name,
    'full_name', profile.full_name, 'username', profile.username
  );

  if p_changes is null then
    return previous || jsonb_build_object(
      'auth_email', auth_email, 'profile_email', profile.email,
      'neon_account_id', profile.neon_account_id
    );
  end if;

  if jsonb_typeof(p_changes) <> 'object'
    or not (p_changes ?& array['first_name', 'last_name', 'full_name', 'username'])
    or exists (select 1 from jsonb_each(p_changes) field where jsonb_typeof(field.value) not in ('string', 'null'))
    or (p_changes - array['first_name', 'last_name', 'full_name', 'username']) <> '{}'::jsonb then
    raise exception 'Only the four editable profile fields are accepted.';
  end if;
  if previous is distinct from p_expected then
    raise exception 'The profile changed since it was opened. Reopen it before saving.';
  end if;
  handle := nullif(lower(regexp_replace(trim(p_changes->>'username'), '[[:space:]]+', '', 'g')), '');
  if handle is not null and handle !~ '^[a-z0-9._-]{3,20}$' then
    raise exception 'Username must be 3–20 characters using letters, numbers, periods, underscores, or hyphens.';
  end if;
  if handle is not null and exists (
    select 1 from public.profiles where id <> p_profile_id and lower(username) = handle
  ) then
    raise exception 'That username is already in use.' using errcode = '23505';
  end if;
  if greatest(length(p_changes->>'first_name'), length(p_changes->>'last_name'), length(p_changes->>'full_name')) > 120 then
    raise exception 'Name fields must be 120 characters or fewer.';
  end if;

  update public.profiles
  set first_name = nullif(trim(p_changes->>'first_name'), ''),
      last_name = nullif(trim(p_changes->>'last_name'), ''),
      full_name = nullif(trim(p_changes->>'full_name'), ''),
      username = handle
  where id = p_profile_id
  returning jsonb_build_object(
    'first_name', first_name, 'last_name', last_name, 'full_name', full_name, 'username', username
  ) into updated;

  if previous is distinct from updated then
    insert into public.admin_action_audit_log (admin_id, participant_key, profile_id, action, previous_state, new_state)
    values (actor, 'profile:' || p_profile_id, p_profile_id, 'edit_hub_profile', previous, updated);
    update public.hub_participant_directory
    set first_name = updated->>'first_name', last_name = updated->>'last_name',
        display_name = coalesce(updated->>'full_name', nullif(concat_ws(' ', updated->>'first_name', updated->>'last_name'), ''), normalized_email)
    where profile_id = p_profile_id;
  end if;
  return updated;
end;
$$;

revoke all on function public.admin_hub_member_profile(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.admin_hub_member_profile(uuid, jsonb, jsonb) to authenticated;
