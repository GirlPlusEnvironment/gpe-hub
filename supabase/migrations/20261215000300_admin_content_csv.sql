create or replace function public.admin_import_hub_content(
  p_kind text,
  p_rows jsonb,
  p_batch_id uuid,
  p_confirm boolean default false,
  p_publish boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item record;
  entry jsonb;
  results jsonb := '[]';
  row_id uuid;
  duplicate boolean;
  seen uuid[] := '{}';
  content_title text;
  content_body text;
  stage text;
  link text;
  listing_kind public.listing_category;
  content_metadata jsonb;
  start_date date;
  end_date date;
  start_time time;
  end_time time;
  zone text;
begin
  if actor is null or not public.is_admin(actor) then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('events', 'jobs', 'posts') or p_batch_id is null
      or p_rows is null or jsonb_typeof(p_rows) <> 'array' or octet_length(p_rows::text) > 600000 then
    raise exception 'Invalid import batch.';
  end if;
  if jsonb_array_length(p_rows) not between 1 and 100 then
    raise exception 'An import must contain between 1 and 100 rows.';
  end if;

  if p_confirm then
    perform pg_advisory_xact_lock(hashtext('admin_import_hub_content'));
  end if;
  for item in select value, ordinality from jsonb_array_elements(p_rows) with ordinality loop
    entry := item.value;
    begin
      if jsonb_typeof(entry) <> 'object' or entry ? 'csv_error'
          or exists (select 1 from jsonb_each(entry) v where jsonb_typeof(v.value) <> 'string') then
        raise exception '%', coalesce(entry->>'csv_error', 'Invalid row.');
      end if;
      content_title := nullif(trim(entry->>'title'), '');
      content_body := nullif(trim(entry->>'description'), '');
      stage := coalesce(nullif(lower(trim(entry->>'status')), ''), 'draft');
      if content_title is null or content_body is null or length(content_title) > 200 or length(content_body) > 10000 then
        raise exception 'Title (up to 200 characters) and description (up to 10,000) are required.';
      end if;
      if stage not in ('draft', 'published') then
        raise exception 'Status must be draft or published.';
      end if;
      foreach link in array array[entry->>'registration_url', entry->>'virtual_url', entry->>'application_url', entry->>'image_url'] loop
        if nullif(link, '') is not null and (length(link) > 2048 or link !~* '^https?://[^[:space:]/]+[^[:space:]]*$') then
          raise exception 'Links must be valid HTTP or HTTPS URLs.';
        end if;
      end loop;

      content_metadata := '{}'::jsonb;
      if p_kind = 'events' then
        if coalesce(entry->>'date', '') !~ '^\d{4}-\d{2}-\d{2}$'
            or coalesce(entry->>'time', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
          raise exception 'Event start requires YYYY-MM-DD and 24-hour HH:MM.';
        end if;
        start_date := (entry->>'date')::date;
        start_time := (entry->>'time')::time;
        end_date := coalesce(nullif(entry->>'end_date', '')::date, start_date);
        end_time := nullif(entry->>'end_time', '')::time;
        if nullif(entry->>'end_date', '') is not null and end_time is null then
          raise exception 'End date requires an end time.';
        end if;
        if end_time is not null and end_date + end_time <= start_date + start_time then
          raise exception 'End must be after start.';
        end if;
        zone := trim(entry->>'timezone');
        if zone is null or not exists (select 1 from pg_timezone_names where name = zone) then
          raise exception 'Enter an IANA time zone such as America/Chicago.';
        end if;
        if nullif(entry->>'location', '') is null and nullif(entry->>'virtual_url', '') is null then
          raise exception 'Enter a location or virtual event URL.';
        end if;
        content_metadata := jsonb_strip_nulls(jsonb_build_object(
          'date', start_date, 'time', entry->>'time', 'timezone', zone,
          'end_date', case when end_time is not null then end_date end, 'end_time', end_time,
          'starts_at', (start_date + start_time) at time zone zone,
          'ends_at', (end_date + end_time) at time zone zone,
          'location', nullif(entry->>'location', ''), 'virtual_url', nullif(entry->>'virtual_url', ''),
          'registration_url', nullif(entry->>'registration_url', '')
        ));
      elsif p_kind = 'jobs' then
        if nullif(entry->>'company', '') is null or nullif(entry->>'application_url', '') is null then
          raise exception 'Organization and application URL are required.';
        end if;
        if nullif(entry->>'work_arrangement', '') is not null
            and lower(entry->>'work_arrangement') not in ('remote', 'hybrid', 'on-site') then
          raise exception 'Work arrangement must be remote, hybrid, or on-site.';
        end if;
        if nullif(entry->>'application_deadline', '') is not null and entry->>'application_deadline' !~ '^\d{4}-\d{2}-\d{2}$' then
          raise exception 'Application deadline must use YYYY-MM-DD.';
        end if;
        content_metadata := jsonb_strip_nulls(jsonb_build_object(
          'company', entry->>'company', 'location', nullif(entry->>'location', ''),
          'work_arrangements', case when nullif(entry->>'work_arrangement', '') is not null
            then jsonb_build_array(initcap(entry->>'work_arrangement')) else '[]'::jsonb end,
          'application_url', entry->>'application_url',
          'application_deadline', nullif(entry->>'application_deadline', '')::date
        ));
      end if;

      row_id := md5(jsonb_build_array('admin_content_csv', p_kind, lower(content_title), content_body, content_metadata)::text)::uuid;
      if p_kind = 'posts' then
        select exists (select 1 from public.posts p
          where p.id = row_id or (lower(trim(p.title)) = lower(content_title) and trim(p.description) = content_body)) into duplicate;
      else
        listing_kind := p_kind::public.listing_category;
        select exists (select 1 from public.listings l where l.id = row_id or (
          l.category = listing_kind and lower(trim(l.title)) = lower(content_title) and trim(l.description) = content_body
          and case when p_kind = 'events'
            then l.metadata->>'date' is not distinct from entry->>'date' and l.metadata->>'time' is not distinct from entry->>'time'
            else l.metadata->>'company' is not distinct from entry->>'company' end
        )) into duplicate;
      end if;
      if duplicate or row_id = any(seen) then
        results := results || jsonb_build_object('row', item.ordinality, 'status', 'duplicate', 'message', 'Matching content already exists or appears earlier in this file.');
        continue;
      end if;
      seen := array_append(seen, row_id);
      if not p_confirm then
        results := results || jsonb_build_object('row', item.ordinality, 'status', 'ready');
        continue;
      end if;
      if stage = 'published' and not p_publish then
        raise exception 'Confirm publication for rows marked published.';
      end if;
      if p_kind = 'posts' then
        insert into public.posts (id, user_id, title, description, image_url, is_hidden, moderation_status)
        values (row_id, actor, content_title, content_body, nullif(entry->>'image_url', ''),
          stage = 'draft', case when stage = 'draft' then 'hidden' else 'published' end);
      else
        insert into public.listings (id, category, title, summary, description, location, submitted_by, status, moderation_status, metadata)
        values (row_id, listing_kind, content_title, left(content_body, 120), content_body, nullif(entry->>'location', ''),
          actor, stage::public.listing_status, stage, content_metadata || jsonb_build_object('admin_import_batch_id', p_batch_id));
      end if;
      insert into public.admin_action_audit_log (admin_id, action, new_state, metadata)
      values (actor, 'bulk_hub_content_import', jsonb_build_object('id', row_id, 'status', stage),
        jsonb_build_object('batch_id', p_batch_id, 'row', item.ordinality, 'kind', p_kind));
      results := results || jsonb_build_object('row', item.ordinality, 'status', 'imported', 'id', row_id);
    exception when data_exception or raise_exception or integrity_constraint_violation then
      results := results || jsonb_build_object('row', item.ordinality, 'status', 'invalid', 'message', sqlerrm);
    end;
  end loop;
  return results;
end;
$$;

revoke all on function public.admin_import_hub_content(text, jsonb, uuid, boolean, boolean) from public, anon;
grant execute on function public.admin_import_hub_content(text, jsonb, uuid, boolean, boolean) to authenticated;

create or replace function public.admin_publish_imported_listing(p_listing_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null or not public.is_admin(actor) then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  update public.listings l set status = 'published', moderation_status = 'published'
  where l.id = p_listing_id and l.status = 'draft' and not l.is_removed
    and exists (select 1 from public.admin_action_audit_log a
      where a.action = 'bulk_hub_content_import' and a.new_state->>'id' = p_listing_id::text);
  if not found then raise exception 'Imported draft listing not found.'; end if;
  insert into public.admin_action_audit_log (admin_id, action, previous_state, new_state)
  values (actor, 'publish_imported_listing',
    jsonb_build_object('id', p_listing_id, 'status', 'draft'),
    jsonb_build_object('id', p_listing_id, 'status', 'published'));
end;
$$;
revoke all on function public.admin_publish_imported_listing(uuid) from public, anon;
grant execute on function public.admin_publish_imported_listing(uuid) to authenticated;

-- Apply the same visibility constraints at the database boundary as in the feed.
alter policy listings_select_visible on public.listings using (
  (not is_removed and not is_hidden and status = 'published')
  or submitted_by = (select auth.uid())
  or public.can_manage_camp((select auth.uid()))
);
alter policy posts_select_all on public.posts using (
  (not is_removed and not is_hidden)
  or user_id = (select auth.uid())
  or public.can_manage_camp((select auth.uid()))
);
