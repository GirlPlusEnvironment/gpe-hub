create or replace function public.admin_staff_point_reversal(
  p_profile_id uuid,
  p_transaction_ids uuid[] default null,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  transaction public.point_transactions%rowtype;
  result jsonb := '[]';
  reversal uuid;
begin
  if actor is null or not public.is_admin(actor) then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  if p_profile_id is null or not public.can_manage_camp(p_profile_id) then
    raise exception 'This account does not have a staff role.';
  end if;
  if p_transaction_ids is null then
    select coalesce(jsonb_agg(to_jsonb(item)), '[]'::jsonb) into result
    from (
      select t.id, t.points_earned, t.source, t.occurred_at
      from public.point_transactions t
      where t.user_id = p_profile_id and t.points_earned > 0 and t.approval_status = 'approved'
        and not t.metadata ? 'reversal_transaction_id'
      order by t.occurred_at desc, t.id
      limit 50
    ) item;
    return result;
  end if;
  if cardinality(p_transaction_ids) not between 1 and 50 or nullif(trim(p_reason), '') is null or length(p_reason) > 1000 then
    raise exception 'Select up to 50 transactions from the preview and enter a reversal reason.';
  end if;

  for transaction in
    select t.* from public.point_transactions t where t.id = any(p_transaction_ids)
    order by t.id for update
  loop
    if transaction.user_id is distinct from p_profile_id or transaction.points_earned <= 0
        or transaction.approval_status <> 'approved' then
      raise exception 'A selected transaction is no longer eligible for reversal.';
    end if;
    reversal := nullif(transaction.metadata->>'reversal_transaction_id', '')::uuid;
    if reversal is null then
      reversal := (public.admin_reverse_point_transaction(transaction.id, trim(p_reason))->>'reversal_transaction_id')::uuid;
      if reversal is null then raise exception 'The canonical reversal did not record an adjustment.'; end if;
      insert into public.admin_action_audit_log (admin_id, participant_key, profile_id, action, reason, previous_state, new_state)
      values (actor, 'profile:' || p_profile_id, p_profile_id, 'reverse_staff_points', trim(p_reason),
        jsonb_build_object('transaction_id', transaction.id, 'points', transaction.points_earned),
        jsonb_build_object('transaction_id', reversal, 'points', -transaction.points_earned));
    end if;
    result := result || jsonb_build_object('transaction_id', transaction.id, 'reversal_id', reversal);
  end loop;
  if jsonb_array_length(result) <> cardinality(p_transaction_ids) then
    raise exception 'One or more selected transactions could not be found.';
  end if;
  return result;
end;
$$;

revoke all on function public.admin_staff_point_reversal(uuid, uuid[], text) from public, anon;
grant execute on function public.admin_staff_point_reversal(uuid, uuid[], text) to authenticated;
