create table if not exists public.website_settings (
  key text primary key,
  value text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.website_settings enable row level security;

revoke all on table public.website_settings from anon, authenticated;
grant select on table public.website_settings to anon, authenticated;
grant insert, update, delete on table public.website_settings to authenticated;

drop policy if exists "Anyone can read website settings" on public.website_settings;
create policy "Anyone can read website settings"
  on public.website_settings for select
  to anon, authenticated
  using (true);

drop policy if exists "Admins can manage website settings" on public.website_settings;
create policy "Admins can manage website settings"
  on public.website_settings for all
  to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

insert into public.website_settings (key, value) values
  ('hero_title', 'Someone out there needs your type.'),
  ('hero_copy', 'Every two seconds, someone needs blood. Find a local donor, or become the reason someone gets another tomorrow.'),
  ('impact_title', 'Good things are happening.'),
  ('impact_copy', 'A transparent look at the people ready to help in our community.'),
  ('contact_email', ''),
  ('footer_copy', 'Bringing generous people together to help save lives.')
on conflict (key) do nothing;
