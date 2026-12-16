create table public.hub_enrollment_campaigns (
  id uuid primary key,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  subject text not null,
  introduction text not null,
  cooldown_days integer not null check (cooldown_days between 1 and 90),
  cancelled_at timestamptz
);

create table public.hub_enrollment_recipients (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.hub_enrollment_campaigns(id),
  participant_key text not null,
  email text not null,
  neon_account_id text not null,
  status text not null default 'queued' check (status in ('queued', 'sending', 'sent', 'failed', 'skipped', 'cancelled', 'review')),
  delivery_id uuid references public.gpe_email_deliveries(id),
  invitation_id uuid references public.hub_invitations(id),
  first_attempt_at timestamptz,
  claimed_at timestamptz,
  claim_id uuid,
  sent_at timestamptz,
  failure_reason text,
  unique (campaign_id, participant_key)
);
create unique index hub_enrollment_open_email on public.hub_enrollment_recipients(email)
where status in ('queued', 'sending', 'failed', 'review');
create index hub_enrollment_campaign_queue on public.hub_enrollment_recipients (campaign_id, status, id);
alter table public.hub_enrollment_campaigns enable row level security;
alter table public.hub_enrollment_recipients enable row level security;
revoke all on table public.hub_enrollment_campaigns, public.hub_enrollment_recipients from anon, authenticated;

create or replace function public.admin_hub_enrollment_campaign(
  p_action text, p_campaign_id uuid default null, p_input jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  campaign public.hub_enrollment_campaigns%rowtype;
  keys text[];
  chunk text[];
  item jsonb;
  confirmed_count integer := 0;
  offset_index integer;
  cooldown integer;
begin
  if actor is null or not public.is_admin(actor) then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  if p_action = 'list' then
    return coalesce((select jsonb_agg(to_jsonb(c) order by c.created_at desc)
      from (select id, subject, created_at, cancelled_at from public.hub_enrollment_campaigns order by created_at desc limit 25) c), '[]');
  end if;
  if p_action = 'create' then
    select array_agg(distinct value order by value) into keys from jsonb_array_elements_text(p_input->'keys') k(value);
    cooldown := (p_input->>'cooldownDays')::integer;
    if p_campaign_id is null or not coalesce((p_input->>'confirmed')::boolean, false)
        or coalesce(cardinality(keys), 0) not between 1 and 5000
        or cooldown is null or cooldown not between 1 and 90
        or coalesce(length(trim(p_input->>'subject')), 0) not between 1 and 200
        or coalesce(length(trim(p_input->>'introduction')), 0) not between 1 and 3000 then
      raise exception 'Confirm a valid campaign with 1–5000 recipients, a subject, and an introduction.';
    end if;
    perform pg_advisory_xact_lock(hashtext('hub_enrollment_create'));
    if exists (select 1 from public.hub_enrollment_campaigns where id = p_campaign_id and created_by = actor) then
      return jsonb_build_object('id', p_campaign_id);
    end if;
    insert into public.hub_enrollment_campaigns (id, created_by, subject, introduction, cooldown_days)
    values (p_campaign_id, actor, trim(p_input->>'subject'), trim(p_input->>'introduction'), cooldown);
    for offset_index in 0..(cardinality(keys) - 1) by 100 loop
      chunk := keys[offset_index + 1:offset_index + 100];
      for item in select value from jsonb_array_elements(public.admin_hub_enrollment_status(
        p_eligible_only => true, p_cooldown_days => cooldown, p_limit => 100, p_keys => chunk
      )->'rows') loop
        insert into public.hub_enrollment_recipients (campaign_id, participant_key, email, neon_account_id)
        values (p_campaign_id, item->>'participant_key', item->>'email', item->>'neon_account_id')
        on conflict do nothing;
        if found then confirmed_count := confirmed_count + 1; end if;
      end loop;
    end loop;
    if confirmed_count <> cardinality(keys) then
      raise exception 'Selection changed or overlaps an open campaign. Refresh and confirm the recipient list again.';
    end if;
    return jsonb_build_object('id', p_campaign_id, 'queued', confirmed_count);
  end if;

  select * into campaign from public.hub_enrollment_campaigns where id = p_campaign_id;
  if not found then raise exception 'Campaign not found.'; end if;
  if p_action = 'status' then
    return jsonb_build_object(
      'counts', coalesce((select jsonb_object_agg(current_status, total)
        from (select r.status as current_status, count(*) as total
          from public.hub_enrollment_recipients r where r.campaign_id = campaign.id group by r.status) totals), '{}'),
      'activated', (select count(*) from public.hub_enrollment_recipients r
        where r.campaign_id = campaign.id and r.sent_at is not null and exists (
          select 1 from auth.users u where lower(u.email) = r.email and u.email_confirmed_at >= r.sent_at)),
      'failures', coalesce((select jsonb_agg(to_jsonb(f))
        from (select email, status, failure_reason from public.hub_enrollment_recipients where campaign_id = campaign.id
          and status in ('failed', 'skipped', 'review') order by email limit 25) f), '[]'),
      'cancelled', campaign.cancelled_at is not null
    );
  end if;
  if p_action = 'cancel' then
    update public.hub_enrollment_campaigns set cancelled_at = coalesce(cancelled_at, now()) where id = campaign.id;
    update public.hub_enrollment_recipients set status = 'cancelled'
    where campaign_id = campaign.id and status in ('queued', 'failed');
  elsif p_action = 'retry' and campaign.cancelled_at is null then
    update public.hub_enrollment_recipients set status = 'queued', failure_reason = null
    where campaign_id = campaign.id and status = 'failed' and first_attempt_at > now() - interval '23 hours';
  else
    raise exception 'Invalid campaign action.';
  end if;
  return jsonb_build_object('id', campaign.id);
end;
$$;

revoke all on function public.admin_hub_enrollment_campaign(text, uuid, jsonb) from public, anon;
grant execute on function public.admin_hub_enrollment_campaign(text, uuid, jsonb) to authenticated;

create or replace function public.service_hub_enrollment_delivery(
  p_action text, p_campaign_id uuid, p_actor uuid, p_input jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  campaign public.hub_enrollment_campaigns%rowtype;
  recipient public.hub_enrollment_recipients%rowtype;
  provider_delivery public.gpe_email_deliveries%rowtype;
  invitation uuid;
  outcome text;
begin
  if p_actor is null or not public.is_admin(p_actor) then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  select * into campaign from public.hub_enrollment_campaigns where id = p_campaign_id for update;
  if not found then raise exception 'Campaign not found.'; end if;
  if p_action = 'claim' then
    if campaign.cancelled_at is not null then return null; end if;
    update public.hub_enrollment_recipients
    set status = 'review', failure_reason = 'Delivery outcome could not be confirmed within the provider retry window.'
    where campaign_id = campaign.id and status in ('sending', 'failed', 'queued') and first_attempt_at <= now() - interval '23 hours';
    -- Serialize worker claims across campaigns for the shared email provider.
    perform pg_advisory_xact_lock(hashtext('hub_enrollment_delivery'));
    if exists (select 1 from public.hub_enrollment_recipients r where r.status = 'sending' and r.claimed_at > now() - interval '3 minutes') then return null; end if;
    select r.* into recipient from public.hub_enrollment_recipients r
    where r.campaign_id = campaign.id and (r.status = 'queued' or (
      r.status = 'sending' and r.claimed_at <= now() - interval '3 minutes'))
    order by r.id limit 1 for update skip locked;
    if not found then return null; end if;
    update public.hub_enrollment_recipients
    set status = 'sending', claimed_at = now(), claim_id = gen_random_uuid(),
      first_attempt_at = coalesce(first_attempt_at, now())
    where id = recipient.id returning * into recipient;
    return to_jsonb(recipient) || jsonb_build_object(
      'subject', campaign.subject, 'introduction', campaign.introduction, 'cooldown_days', campaign.cooldown_days
    );
  elsif p_action = 'finish' then
    select r.* into recipient from public.hub_enrollment_recipients r
    where r.campaign_id = campaign.id and r.id = (p_input->>'id')::uuid
      and r.claim_id = (p_input->>'claimId')::uuid and r.status = 'sending' for update;
    if not found then return null; end if;
    select d.* into provider_delivery from public.gpe_email_deliveries d
    where d.idempotency_key = 'hub-enrollment:' || recipient.id and d.recipient_email = recipient.email;
    if provider_delivery.sent_at is not null then
      insert into public.hub_invitations (id, neon_account_id, normalized_email, status, sent_at, source, source_id)
      values (recipient.id, recipient.neon_account_id, recipient.email, 'sent', provider_delivery.sent_at, 'admin_enrollment', campaign.id)
      on conflict (id) do nothing;
      invitation := recipient.id;
      outcome := 'sent';
    elsif p_input->>'status' = 'skipped' then
      outcome := 'skipped';
    else
      outcome := 'failed';
    end if;
    update public.hub_enrollment_recipients
    set status = outcome, invitation_id = invitation, delivery_id = provider_delivery.id, sent_at = provider_delivery.sent_at,
      failure_reason = case when outcome <> 'sent' then left(coalesce(p_input->>'reason', provider_delivery.error_message, 'Delivery failed.'), 500) end
    where id = recipient.id;
    return jsonb_build_object('status', outcome);
  end if;
  raise exception 'Invalid delivery action.';
end;
$$;
revoke all on function public.service_hub_enrollment_delivery(text, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.service_hub_enrollment_delivery(text, uuid, uuid, jsonb) to service_role;
