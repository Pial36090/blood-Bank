do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'donors' and column_name = 'city_area'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'donors' and column_name = 'location'
  ) then
    alter table public.donors rename column city_area to location;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'donors' and column_name = 'available_for_contact'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'donors' and column_name = 'is_manual_available'
  ) then
    alter table public.donors rename column available_for_contact to is_manual_available;
  end if;
end;
$$;

alter table public.donors
  add column if not exists role text not null default 'donor'
  check (role in ('donor', 'admin'));

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.donors as d
    where d.id = (select auth.uid())
      and d.role = 'admin'
  );
$$;

create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  profile jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
begin
  insert into public.donors (
    id,
    full_name,
    phone,
    blood_group,
    location,
    last_donation_date,
    publicly_listed
  )
  values (
    new.id,
    btrim(coalesce(profile ->> 'full_name', '')),
    btrim(coalesce(profile ->> 'phone', '')),
    upper(coalesce(profile ->> 'blood_group', '')),
    btrim(coalesce(profile ->> 'location', profile ->> 'city_area', '')),
    nullif(profile ->> 'last_donation_date', '')::date,
    coalesce(nullif(profile ->> 'publicly_listed', '')::boolean, false)
  );
  return new;
end;
$$;

create or replace function public.guard_donor_updates()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.last_donation_date is not null and new.last_donation_date > current_date then
    raise exception 'Last donation date cannot be in the future.';
  end if;

  if tg_op = 'UPDATE' then
    if auth.uid() = old.id and not public.is_admin() and (
      new.id is distinct from old.id
      or new.role is distinct from old.role
      or new.is_verified is distinct from old.is_verified
      or new.created_at is distinct from old.created_at
    ) then
      raise exception 'Donors cannot change protected profile fields.';
    end if;
  end if;

  new.full_name := btrim(new.full_name);
  new.phone := btrim(new.phone);
  new.location := btrim(new.location);
  new.updated_at := now();
  return new;
end;
$$;

create or replace function public.donor_statistics()
returns table (
  total_donors bigint,
  ready_donors bigint,
  resting_donors bigint,
  listed_areas bigint,
  ready_by_blood_group jsonb
)
language sql
stable
security definer
set search_path = ''
as $$
  with listed_donors as (
    select
      d.blood_group,
      d.location,
      d.is_manual_available and public.is_donor_eligible(d.last_donation_date) as is_ready
    from public.donors as d
    where d.publicly_listed
      and d.is_verified
  )
  select
    count(*),
    count(*) filter (where is_ready),
    count(*) filter (where not is_ready),
    count(distinct location),
    coalesce(
      (
        select jsonb_object_agg(group_counts.blood_group, group_counts.donor_count)
        from (
          select blood_group, count(*) as donor_count
          from listed_donors
          where is_ready
          group by blood_group
        ) as group_counts
      ),
      '{}'::jsonb
    )
  from listed_donors;
$$;

drop function if exists public.search_donors(text, text);

create function public.search_donors(
  p_blood_group text default null,
  p_location text default null
)
returns table (
  donor_id uuid,
  full_name text,
  blood_group text,
  location text,
  phone text,
  last_donation_date date,
  days_since_last_donation integer,
  days_until_eligible integer,
  availability_status text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    d.id,
    d.full_name,
    d.blood_group,
    d.location,
    d.phone,
    d.last_donation_date,
    case
      when d.last_donation_date is null then null
      else current_date - d.last_donation_date
    end,
    case
      when d.last_donation_date is null then 0
      else greatest(0, 90 - (current_date - d.last_donation_date))
    end,
    case
      when not d.is_manual_available then 'unavailable'
      when public.is_donor_eligible(d.last_donation_date) then 'ready'
      else 'resting'
    end
  from public.donors as d
  where d.publicly_listed
    and d.is_verified
    and (p_blood_group is null or d.blood_group = upper(p_blood_group))
    and (
      nullif(btrim(p_location), '') is null
      or d.location ilike '%' || btrim(p_location) || '%'
    )
  order by
    case
      when d.is_manual_available and public.is_donor_eligible(d.last_donation_date) then 0
      when d.is_manual_available then 1
      else 2
    end,
    d.full_name
  limit 100;
$$;

revoke all on function public.is_admin() from public;
revoke all on function public.handle_new_auth_user() from public;
revoke all on function public.guard_donor_updates() from public;
revoke all on function public.donor_statistics() from public;
revoke all on function public.search_donors(text, text) from public;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.donor_statistics() to anon, authenticated;
grant execute on function public.search_donors(text, text) to anon, authenticated;
