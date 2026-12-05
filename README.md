# Vitalis Blood Bank

## Connect Supabase

The website uses Supabase Auth and Postgres for donor accounts, public donor search, analytics, and urgent blood requests. It uses a public client key in the browser; never put a `service_role` key in client-side code.

1. In Supabase **SQL Editor**, run the contents of `supabase/migrations/20261128231000_create_donors.sql`.
2. Then run `supabase/migrations/20261128232000_add_requests_and_stats.sql`.
3. Then run `supabase/migrations/20261128234500_align_donor_fields_and_roles.sql`.
4. In **Authentication → Providers**, enable email/password sign-in. Set the Site URL and allowed redirect URLs for your local or deployed website.
5. Create an account through the website. Email confirmation may be required, depending on your Supabase Auth settings.
6. To give an existing account admin access, run this from SQL Editor, replacing the email:

   ```sql
   begin;

   update public.donors as d
   set role = 'admin'
   from auth.users as u
   where d.id = u.id and u.email = 'admin@example.com';

   update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
   where email = 'admin@example.com';

   commit;
   ```

   Sign out and back in so the account receives the admin role in its session.

The `donors` table uses `location`, `is_manual_available`, and a protected `role` column. A donor must consent to public listing during registration, and an admin must verify the profile before it appears in public search. The admin dashboard can invite, edit, verify, and delete donor accounts. Invitations require `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`) in the server environment; the app verifies the caller's admin role before using it. Admin-only operations and public visibility are enforced by database policies, not just by the UI.

Donors can optionally upload a JPEG, PNG, or PDF ID card (up to 5 MB) during registration or later from their profile. The Node.js server verifies the donor session and saves the file under the donor's account ID outside the public website directory. Set `ID_CARD_STORAGE_DIR` to a private, persistent directory on the Node host; by default, files go into a sibling `blood-bank-private-id-cards` directory. These files are not publicly served, and Cloudflare Workers cannot use this disk-storage endpoint. If email confirmation is enabled, donors upload the file after confirming their account and signing in.

## Public visitor dashboard

The public home page is a community dashboard with donor availability totals, a ready-donor breakdown by blood group, donor search, and a preview of open blood requests. Visitors can open the full request list at `/#requests` and filter it by blood group and city/area. Only open requests are public; managing requests requires admin access. Donor totals and search results include only verified profiles that opted into public listing. The donor search RPC returns at most 100 matches per query.

For a local, read-only preview that does not require the Supabase schema, open `http://127.0.0.1:3000/?demo=1`. It displays fictional donors and blood requests with an explicit demo warning; contact details are disabled, and sign-in, registration, and admin actions are unavailable. Remove `?demo=1` to connect to Supabase.

## Administrator portal

Open `/admin/login` (or `/admin`) for the separate administrator sign-in page and dashboard. Sign-in requires both the Supabase Auth `app_metadata.role = 'admin'` claim and the matching `public.donors.role = 'admin'` profile role. After signing in, administrators can review donor eligibility and verification, edit donor profile/listing details, invite donors, and manage urgent blood requests. The portal uses the same Supabase RLS policies as the public app; never grant admin by editing user-controlled `user_metadata`.

## Run locally

Requires Node.js 22.13 or newer.

1. Copy `.env.example` to `.env`.
2. Set `SUPABASE_URL` (or `NEXT_PUBLIC_SUPABASE_URL`) to your project base URL (for example, `https://your-project-ref.supabase.co`) and configure `SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, or `NEXT_PUBLIC_SUPABASE_ANON_KEY` with a valid public client key. Optionally set `ID_CARD_STORAGE_DIR` to a private, persistent directory outside the website files.
3. Start the server:

   ```powershell
   npm.cmd start
   ```

Open `http://127.0.0.1:3000`. `.env` is ignored by Git. The project URL and public client key are safe for browser use; keep `SUPABASE_SECRET_KEY` / `SUPABASE_SERVICE_ROLE_KEY` server-side only.

## Donor privacy

Public search returns only profiles that are both verified and explicitly opted into public listing. The public search RPC returns a maximum of 100 matches and does not expose donor email addresses. Phone numbers are shown only for donors who consented to public listing. Analytics count only verified, publicly listed profiles.
