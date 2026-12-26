# AKASH SMM Panel

নিজের SMM reseller panel — BD SMM Panel API (`https://bdsmmpanel.com/api/v2`) দিয়ে অর্ডার যায়, payment manual bKash (user TrxID দেয়, admin approve করলে balance যোগ হয়)।

## কীভাবে কাজ করে
- User login Firebase Auth দিয়ে (Continue with Google + email login link); profile/balance Supabase-এ email দিয়ে map হয়। Public site-এ কোনো Admin panel UI নেই (admin আলাদা site); শুধু owner-only backend admin API আছে deposit approve-এর জন্য।
- পুরোনো Supabase project-এ একবার `migration-firebase.sql` SQL Editor-এ run করতে হবে। → bKash-এ টাকা পাঠিয়ে TrxID submit করে → admin approve করলে BDT balance যোগ হয়।
- User অর্ডার দিলে server balance কেটে BD SMM Panel API-তে `action=add` পাঠায়। Upstream fail করলে balance auto-refund।
- দাম = upstream rate (USD/1000) × (1 + MARKUP_PERCENT%) × USD_BDT_RATE, BDT-তে দেখায়।
- API key আর Supabase service_role key শুধু server environment-এ থাকে, browser-এ কখনো যায় না।

## Setup (ধাপে ধাপে)

### ১) Supabase
1. supabase.com-এ নতুন project খুলুন (আলাদা project ভালো, অন্য app-এর সাথে মিশবে না)।
2. Dashboard → SQL Editor → `setup.sql`-এর পুরো লেখা paste করে Run করুন। Success আসা চাই।
3. Authentication → Providers → Email চালু আছে কিনা দেখুন। (চাইলে "Confirm email" বন্ধ রাখতে পারেন, তাহলে signup-এর পর সরাসরি login হবে।)
4. Project Settings → API থেকে নিন: Project URL, anon public key, service_role key।

### ২) BD SMM Panel API key
1. bdsmmpanel.com-এ login → Account পেজ থেকে API key কপি করুন।
2. ওই অ্যাকাউন্টে balance থাকতে হবে, নাহলে অর্ডার fail করবে (user-এর টাকা refund হয়ে যাবে, কিন্তু সার্ভিস যাবে না)।
3. **API key চ্যাটে পাঠাবেন না** — সরাসরি Render-এর Environment-এ বসাবেন।

### ৩) Render deploy
1. এই ফোল্ডারটা GitHub repo-তে push করুন (`.env` কখনো push করবেন না — `.env.example`-ই শুধু থাকবে)।
2. render.com → New → Web Service → repo connect করুন।
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance: Free চলবে (ঘুমিয়ে গেলে প্রথম load-এ ~৩০ সেকেন্ড লাগতে পারে)।
3. Environment-এ `.env.example` দেখে সব variable বসান:
   - `BDSMM_API_KEY` — BD SMM Panel API key
   - `MARKUP_PERCENT` — আপনার লাভের % (default 30)
   - `USD_BDT_RATE` — ডলারের রেট (default 120)
   - `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
   - `ADMIN_EMAILS` — আপনার login email (comma দিয়ে একাধিক)
   - `BKASH_NUMBER` — যে bKash নম্বরে user টাকা পাঠাবে
4. Deploy শেষে `https://<your-app>.onrender.com/api/health` খুলে দেখুন — দুটো `configured` true আসা চাই।

### ৪) প্রথম test
1. নিজের email দিয়ে signup করুন (ADMIN_EMAILS-এ থাকলে Admin tab দেখবেন)।
2. Add Funds থেকে ছোট deposit request দিন → Admin tab থেকে approve করুন → balance যোগ হয়েছে কিনা দেখুন।
3. সবচেয়ে সস্তা একটা service-এ ছোট অর্ডার দিয়ে test করুন, My Orders-এ status refresh করুন।

## Files
- `server.js` — Express backend (services / order / orders / deposit / admin API)
- `public/index.html` — বাংলা+English mobile-first frontend
- `setup.sql` — Supabase tables (`smm_profiles`, `smm_orders`, `smm_deposits`), RLS, atomic balance functions
- `.env.example` — সব environment variable-এর তালিকা

## সতর্কতা
- Fake follower/like বিক্রি Facebook/YouTube-এর নিয়মের বাইরে — পেজ/চ্যানেলের reach বা monetisation-এর ক্ষতি হতে পারে, customer-কে এটা জানিয়ে বিক্রি করুন।
- Deposit approve করার আগে নিজের bKash-এ টাকা আর TrxID মিলিয়ে নিন — ভুয়া TrxID দিয়ে balance নেওয়ার চেষ্টা হবেই।
- BD SMM Panel অ্যাকাউন্টে সবসময় কিছু balance রাখুন, নাহলে অর্ডার আটকে যাবে।

## Admin-controlled settings & prices (v5)
Run `settings.sql` once in Supabase SQL Editor. Then from the Admin Panel
(skysmm-admin) Akash can change markup %, dollar rate, bKash number, min
deposit, and every service's price per 1000 BDT / on-off / name.
Public site reads `smm_settings` + `smm_service_overrides` (30s cache),
order charge uses the same price. Env values are fallback if tables missing.

## v6 — bdsmmpanel-style full dashboard
All sidebar pages real: Updates, New order, My Order (search/filter, refill/cancel),
Add Balance (bKash, method cards, quick amounts, honest no-bonus note),
Support tickets, Services List (full searchable/filterable table + pagination + Order button),
Statistics (own stats + real completed feed), Mass order (service|link|quantity per line),
Best Services, Earn & Rewards, Child panel (coming soon), Affiliates (code/link, commission coming soon),
API (own key, hashed, POST /api/v2 services/add/status/balance/refill/cancel in BDT),
Terms, Notifications, Account. Tiny prices never show ৳0 (min ৳0.01, 4-decimal rates).
**Deploy:** run `tickets.sql` once in Supabase SQL Editor, then redeploy.
