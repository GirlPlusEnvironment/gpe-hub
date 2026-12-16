-- Run after all administrative migrations. Wrap in BEGIN/ROLLBACK when testing against a linked database.
do $verify$
declare
  administrator uuid;
  ids text[] := array['gpe-qa-active-' || gen_random_uuid(), 'gpe-qa-inactive-' || gen_random_uuid()];
  keys text[] := array['neon:' || ids[1], 'neon:' || ids[2]];
  batch uuid := gen_random_uuid();
  title text := 'Development fixture ' || batch;
  payload jsonb;
  results jsonb;
  campaign jsonb;
begin
  select id into administrator from public.profiles where public.is_admin(id) limit 1;
  if administrator is null then raise exception 'A seeded admin is required.'; end if;
  if exists (select 1 from public.gpe_ongoing_member_leaderboard where public.can_manage_camp(user_id))
    or exists (select 1 from public.gpe_camp_leaderboard where public.can_manage_camp(user_id)) then
    raise exception 'Staff must have no leaderboard position.';
  end if;
  if has_column_privilege('anon', 'public.profiles', 'email', 'select')
    or has_column_privilege('authenticated', 'public.profiles', 'email', 'select')
    or has_column_privilege('authenticated', 'public.profiles', 'role', 'update')
    or has_column_privilege('authenticated', 'public.profiles', 'points', 'update') then
    raise exception 'Profile email, role, or point grants are too broad.';
  end if;
  begin
    perform public.admin_hub_enrollment_status();
    raise exception 'Anonymous listing unexpectedly succeeded.';
  exception when insufficient_privilege then null;
  end;
  perform set_config('request.jwt.claim.sub', administrator::text, true);
  perform public.admin_hub_member_profile(administrator);
  perform public.admin_staff_point_reversal(administrator);
  perform public.service_admin_hub_email_change(
    'inspect', administrator, administrator, 'gpe-qa-' || batch || '@example.test'
  );

  payload := jsonb_build_array(
    jsonb_build_object('title', title, 'description', 'Import verification', 'date', '2027-01-12',
      'time', '14:30', 'timezone', 'America/Chicago', 'location', 'Online'),
    jsonb_build_object('title', title || ' invalid', 'description', 'Missing date')
  );
  results := public.admin_import_hub_content('events', payload, batch);
  if results->0->>'status' <> 'ready' or results->1->>'status' <> 'invalid' then
    raise exception 'Event preview returned unexpected results: %', results;
  end if;
  results := public.admin_import_hub_content('events', payload, batch, true);
  if results->0->>'status' <> 'imported' or results->1->>'status' <> 'invalid' then
    raise exception 'Event import did not isolate the invalid row: %', results;
  end if;
  perform public.admin_publish_imported_listing((results->0->>'id')::uuid);
  results := public.admin_import_hub_content('events', payload, batch, true);
  if results->0->>'status' <> 'duplicate' then raise exception 'Import retry inserted a duplicate.'; end if;

  insert into public.membership_access (neon_account_id, normalized_email, is_active, membership_status, last_verified_at)
  values (ids[1], ids[1] || '@example.test', true, 'Active', now()),
    (ids[2], ids[2] || '@example.test', false, 'Inactive', now());
  insert into public.hub_participant_directory (participant_key, neon_account_id, normalized_email, display_name)
  values (keys[1], ids[1], ids[1] || '@example.test', 'Active fixture'),
    (keys[2], ids[2], ids[2] || '@example.test', 'Inactive fixture');

  results := public.admin_hub_enrollment_status(p_eligible_only => true, p_keys => keys);
  if (results->>'total')::integer <> 1 or results->'rows'->0->>'participant_key' <> keys[1] then
    raise exception 'Invitation eligibility included an inactive member or lost an active member.';
  end if;
  insert into public.hub_invitations(neon_account_id, normalized_email, status, sent_at)
  values (ids[1], ids[1] || '@example.test', 'sent', now() - interval '1 day');
  if (public.admin_hub_enrollment_status(p_eligible_only => true, p_keys => keys)->>'total')::integer <> 0 then
    raise exception 'Cooldown did not exclude a recent invitation.';
  end if;
  campaign := jsonb_build_object(
    'confirmed', true, 'keys', jsonb_build_array(keys[1]), 'cooldownDays', 1,
    'subject', 'QA fixture', 'introduction', 'QA fixture'
  );
  perform public.admin_hub_enrollment_campaign('create', batch, campaign);
  perform public.admin_hub_enrollment_campaign('create', batch, campaign);
  if (select count(*) from public.hub_enrollment_recipients where campaign_id = batch) <> 1 then
    raise exception 'Campaign retry did not reuse its original recipient.';
  end if;
  perform public.admin_hub_enrollment_campaign('cancel', batch);
  if (public.admin_hub_enrollment_campaign('status', batch)->'counts'->>'cancelled')::integer <> 1 then
    raise exception 'Campaign cancellation did not stop its unsent recipient.';
  end if;
end;
$verify$;
