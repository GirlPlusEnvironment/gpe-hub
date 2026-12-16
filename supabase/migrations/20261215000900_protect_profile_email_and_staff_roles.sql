-- Keep existing public profile fields available without allowing direct reads of email.
revoke select on public.profiles from public, anon, authenticated;
revoke select (email) on public.profiles from public, anon, authenticated;
revoke insert, update on public.profiles from public, anon, authenticated;
revoke insert (role, points), update (role, points) on public.profiles from public, anon, authenticated;

do $$
declare
  readable text;
  writable text;
begin
  select string_agg(quote_ident(attname), ', ' order by attnum) filter (where attname <> 'email'),
         string_agg(quote_ident(attname), ', ' order by attnum) filter (where attname not in ('role', 'points'))
  into readable, writable
  from pg_attribute
  where attrelid = 'public.profiles'::regclass and attnum > 0 and not attisdropped;
  execute format('grant select (%s) on public.profiles to anon, authenticated', readable);
  execute format('grant insert (%s), update (%s) on public.profiles to authenticated', writable, writable);
end;
$$;

-- Other users' email addresses must never be supplied as an identity update from a client.
create or replace function public.enforce_own_hub_profile_email()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() = 'authenticated' and auth.uid() = new.id then
    select lower(u.email) into new.email from auth.users u where u.id = new.id;
  end if;
  return new;
end;
$$;
create trigger enforce_own_hub_profile_email before insert or update of email on public.profiles
for each row execute function public.enforce_own_hub_profile_email();
revoke all on function public.enforce_own_hub_profile_email() from public, anon, authenticated;
