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
  if amount > 0 and public.can_manage_camp(recipient) then
    new.counts_for_ongoing := false;
    new.counts_for_season := false;
    new.counts_for_cabin := false;
    new.approval_status := 'rejected';
    new.metadata := coalesce(new.metadata, '{}'::jsonb) || jsonb_build_object('award_exclusion_reason', 'staff_ineligible');
  end if;
  return new;
end;
$$;

create trigger reject_staff_hub_award before insert on public.point_transactions
for each row execute function public.reject_staff_competitive_award();

create trigger reject_staff_camp_award before insert on public.gpe_camp_points_ledger
for each row execute function public.reject_staff_competitive_award();

create or replace function public.preserve_staff_points_on_award()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.points > old.points and public.can_manage_camp(old.id) then
    new.points := old.points;
  end if;
  return new;
end;
$$;

create trigger preserve_staff_points_on_award before update of points on public.profiles
for each row execute function public.preserve_staff_points_on_award();

revoke all on function public.reject_staff_competitive_award() from public, anon, authenticated;
revoke all on function public.preserve_staff_points_on_award() from public, anon, authenticated;
