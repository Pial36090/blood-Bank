create table if not exists public.donors (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text not null check (char_length(btrim(full_name)) between 2 and 100),
  phone text not null default '' check (char_length(phone) <= 30),
  blood_group text not null check (blood_group in ('A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-')),
  city_area text not null check (char_length(btrim(city_area)) between 2 and 120),
  last_donation_date date,
  available_for_contact boolean not null default true,
  publicly_listed boolean not null default false,
  is_verified boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists donors_public_search_idx
  on public.donors (blood_group, city_area)
  where publicly_listed and is_verified;

create or replace function public.is_donor_eligible(
  p_last_donation_date date,
  p_reference_date date default current_date
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_last_donation_date is null
    or p_last_donation_date <= p_reference_date - 90;
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(auth.jwt() -> 'app_metadata' ->> 'role' = 'admin', false);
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
    city_area,
    last_donation_date,
    publicly_listed
  )
  values (
    new.id,
    btrim(coalesce(profile ->> 'full_name', '')),
    btrim(coalesce(profile ->> 'phone', '')),
    upper(coalesce(profile ->> 'blood_group', '')),
    btrim(coalesce(profile ->> 'city_area', '')),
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
      or new.is_verified is distinct from old.is_verified
      or new.created_at is distinct from old.created_at
    ) then
      raise exception 'Donors cannot change protected profile fields.';
    end if;
  end if;

  new.full_name := btrim(new.full_name);
  new.phone := btrim(new.phone);
  new.city_area := btrim(new.city_area);
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists donors_guard_updates on public.donors;
create trigger donors_guard_updates
before insert or update on public.donors
for each row execute function public.guard_donor_updates();

drop trigger if exists vitalis_on_auth_user_created on auth.users;
create trigger vitalis_on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_auth_user();

alter table public.donors enable row level security;

revoke all on table public.donors from anon, authenticated;
grant select, insert, update, delete on table public.donors to authenticated;

drop policy if exists "Donors can read their own profile" on public.donors;
create policy "Donors can read their own profile"
  on public.donors for select
  to authenticated
  using (id = (select auth.uid()));

drop policy if exists "Admins can read all donor profiles" on public.donors;
create policy "Admins can read all donor profiles"
  on public.donors for select
  to authenticated
  using ((select public.is_admin()));

drop policy if exists "Donors can update their own profile" on public.donors;
create policy "Donors can update their own profile"
  on public.donors for update
  to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

drop policy if exists "Admins can manage donor profiles" on public.donors;
create policy "Admins can manage donor profiles"
  on public.donors for all
  to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

create or replace function public.search_donors(
  p_blood_group text default null,
  p_city_area text default null
)
returns table (
  donor_id uuid,
  full_name text,
  blood_group text,
  city_area text,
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
    d.city_area,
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
      when not d.available_for_contact then 'unavailable'
      when public.is_donor_eligible(d.last_donation_date) then 'ready'
      else 'resting'
    end
  from public.donors as d
  where d.publicly_listed
    and d.is_verified
    and (p_blood_group is null or d.blood_group = upper(p_blood_group))
    and (
      nullif(btrim(p_city_area), '') is null
      or d.city_area ilike '%' || btrim(p_city_area) || '%'
    )
  order by
    case
      when d.available_for_contact and public.is_donor_eligible(d.last_donation_date) then 0
      when d.available_for_contact then 1
      else 2
    end,
    d.full_name
  limit 100;
$$;

revoke all on function public.is_donor_eligible(date, date) from public;
revoke all on function public.is_admin() from public;
revoke all on function public.handle_new_auth_user() from public;
revoke all on function public.guard_donor_updates() from public;
revoke all on function public.search_donors(text, text) from public;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.search_donors(text, text) to anon, authenticated;
