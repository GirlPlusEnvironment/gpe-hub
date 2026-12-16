do $verify$
begin
  if exists (
    select 1 from auth.users u
    where lower(trim(u.email)) ~ '^[^@]+@girlplusenvironment[.]org$'
      and u.email_confirmed_at is not null
      and not public.hub_competitive_excluded(u.id)
  ) then raise exception 'Confirmed work email missed competitive exclusion.'; end if;

  if exists (
    select 1 from auth.users u
    where lower(trim(u.email)) ~ '^[^@]+@girlplusenvironment[.]org$'
      and u.email_confirmed_at is null and not public.can_manage_camp(u.id)
      and not public.is_retired_hub_identity(u.id)
      and public.hub_competitive_excluded(u.id)
  ) then raise exception 'Unconfirmed work email triggered competitive exclusion.'; end if;

  if exists (select 1 from public.gpe_ongoing_member_leaderboard where public.hub_competitive_excluded(user_id))
    or exists (select 1 from public.gpe_camp_leaderboard where public.hub_competitive_excluded(user_id))
    or exists (select 1 from public.get_ongoing_member_leaderboard(null, 100000) where public.hub_competitive_excluded(user_id)) then
    raise exception 'A competitive-excluded profile received a rank.';
  end if;

  if exists (
    select 1 from public.hub_participant_directory d
    where public.is_retired_hub_identity(coalesce(d.profile_id,d.auth_user_id),d.normalized_email,d.neon_account_id)
  ) then raise exception 'Retired identity reappeared in the participant directory.'; end if;
end;
$verify$;
