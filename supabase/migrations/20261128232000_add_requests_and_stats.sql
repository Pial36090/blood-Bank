create table if not exists public.blood_requests (
  id uuid primary key default gen_random_uuid(),
  blood_group text not null check (blood_group in ('A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-')),
  city_area text not null check (char_length(btrim(city_area)) between 2 and 120),
  note text not null default '' check (char_length(note) <= 500),
  status text not null default 'open' check (status in ('open', 'resolved')),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists blood_requests_open_created_idx
  on public.blood_requests (created_at desc)
  where status = 'open';

alter table public.blood_requests enable row level security;

revoke all on table public.blood_requests from anon, authenticated;
grant select on table public.blood_requests to anon, authenticated;
grant insert, update, delete on table public.blood_requests to authenticated;

drop policy if exists "Anyone can read open blood requests" on public.blood_requests;
create policy "Anyone can read open blood requests"
  on public.blood_requests for select
  to anon, authenticated
  using (status = 'open');

drop policy if exists "Admins can manage blood requests" on public.blood_requests;
create policy "Admins can manage blood requests"
  on public.blood_requests for all
  to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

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
      d.city_area,
      d.available_for_contact and public.is_donor_eligible(d.last_donation_date) as is_ready
    from public.donors as d
    where d.publicly_listed
      and d.is_verified
  )
  select
    count(*),
    count(*) filter (where is_ready),
    count(*) filter (where not is_ready),
    count(distinct city_area),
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

create or replace function public.admin_delete_donor(p_donor_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  if p_donor_id = auth.uid() then
    raise exception 'Administrators cannot delete their own account.' using errcode = '42501';
  end if;

  delete from auth.users where id = p_donor_id;
  if not found then
    raise exception 'Donor account not found.' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.donor_statistics() from public;
revoke all on function public.admin_delete_donor(uuid) from public;
grant execute on function public.donor_statistics() to anon, authenticated;
grant execute on function public.admin_delete_donor(uuid) to authenticated;
