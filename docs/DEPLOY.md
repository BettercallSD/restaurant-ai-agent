# Trying Servora with Supabase and n8n

Servora keeps its data in Postgres. **Supabase** gives you a hosted Postgres. **n8n** is where the
automatic texts are actually sent from: Servora hands each due text to an n8n workflow, and the
workflow sends the SMS or WhatsApp message and answers "done".

```
  you (laptop or Render)            Supabase                     n8n
  Servora app + dashboard  <--->  Postgres database
        |                                                     (webhook)
        +------ due text ---------------------------------->  workflow  --> your SMS / WhatsApp
        <----- { "ok": true } ---------------------------------'
```

Servora only ever calls n8n, and n8n answers on the same request. So Servora does **not** have to
be reachable from the internet: it works from your laptop with an n8n that lives anywhere.

**Everything below was written and tested against a stand-in n8n and a local Postgres. Nothing was
run against a real Supabase project, a real n8n or Render** (they cannot be reached from where this
was built), so expect to fix small things on the first real run. Section 10 lists what is untested.

## 0. See it work first, with no accounts (5 minutes)
**What Supabase and n8n do, in plain words.** Neither changes how the dashboard looks, so if you open it and
everything seems the same, that is expected.
- **Supabase** only changes *where the data is stored* (a database in the cloud instead of on your computer). Same screens,
  same bookings. You can only tell by looking in Supabase's Table editor, where the rows appear.
- **n8n** is what *sends the texts for you*. Without it, a confirmation text waits as **Pending** until staff send it by
  hand. With it switched on, the text moves from **Pending** to **Sent** by itself, and n8n is the thing that would send the SMS
  or WhatsApp. Both are **off until you switch them on**, so nothing changes until you do.

To see the "Pending turns into Sent by itself" part on your own computer, with no Supabase, n8n or SMS provider, use the
stand-in n8n that ships with the project. It only prints what Servora hands it; nothing is sent to anyone.

1. Add these two lines to `.env` (any long secret you like; the address must be localhost):
   ```
   N8N_WEBHOOK_URL=http://localhost:5678/webhook/servora-messages
   N8N_WEBHOOK_SECRET=any-long-secret-you-like
   ```
2. Open three Git Bash windows in the project folder.
   - Window 1: `npm run demo:n8n` (leave it running. It prints each message it is handed.)
   - Window 2: `npm run dev` (its log should say `automatic sending through n8n is configured`)
   - Window 3: `npm run autosend -- on`, then make a booking: `npm run demo:data` makes sample ones.
3. Open the dashboard, **Messages** tab. The note at the top now says "Automatic sending is ON". Within about a minute the
   confirmation texts change from **Pending** to **Sent** ("Sent Dec 17, 8:58 PM") without anyone doing anything, and window 1
   prints each message: `CONFIRMATION to +977... -> <the Nepali text>`. A reminder stays Pending until its time (3 hours before
   the booking), which is correct.
4. Turn it off with `npm run autosend -- off` (the note says OFF again and nothing more is sent).

Old sample bookings in the past are not texted: their waiting messages are marked **Replaced** with the reason "Not sent: the
booking had already started". Bookings still to come are sent.

Moving on to the real thing: **Supabase** (section 2) replaces the database, and a **real n8n** workflow (sections 4 to 6)
replaces the stand-in, then your SMS or WhatsApp node does the actual sending.

## 1. What you need
- A computer with this project (`git pull`, then `npm ci`).
- A Supabase account, and an n8n you control (your own, or a test one). **Do not send real guests'
  numbers through someone else's n8n** without the restaurant's agreement.
- For the first test you need no SMS provider: the workflow starts in "dry run" and only pretends.

## 2. Supabase: the database
1. Create a project. Choose the region nearest your guests (guest names and numbers are personal
   data: tell the restaurant where they are stored). Choose a strong database password.
2. Press **Connect** and copy the **Session pooler** connection string. It looks like
   `postgres://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres`.
   - Use the **session** pooler (port **5432**). Not the transaction pooler (6543): Supabase's docs say it
     loses session state (such as advisory locks), which the migration tool can rely on. Not the "direct"
     address: it is IPv6-only on many networks.
   - If the password has characters like `@ : / ? #`, replace them with their `%` codes
     (for example `@` becomes `%40`).
3. Put it in `.env` as `DATABASE_URL`, and add `?sslmode=no-verify` at the end. That encrypts the
   connection but does not check the server's identity. For full checking, download Supabase's
   certificate (Database settings, SSL) and use `?sslmode=verify-full&sslrootcert=/path/to/cert.crt`
   instead. (`sslmode=require` does not work with this driver: it makes it check the certificate
   against the system's trusted list, and Supabase's certificate is not on that list.)
4. Create the tables, close Supabase's automatic web API, and add the sample restaurant:
   ```
   npm run migrate
   npm run db:lock-api
   SEED_OWNER_EMAIL=you@example.com SEED_OWNER_PASSWORD=choose-12-or-more npm run seed
   ```
   **`db:lock-api` matters.** Supabase publishes every table in the `public` schema through an
   automatic web API that anyone holding the project's public "anon" key can read, unless Row Level
   Security is on. These tables hold guests' names and phone numbers. The script switches RLS on and
   removes that access (Servora itself connects directly and is not affected). Run it after every
   `npm run migrate`. Check any time with `npm run db:lock-api -- --check`.
5. Never put the connection string, the database password or Supabase's `service_role` key anywhere
   a browser can see them.

The free plan pauses a project after about a week of low activity and limits it to 500 MB. Fine for a
trial. For a live restaurant use a paid plan so it is never paused. Keep Servora's database and n8n's
database in **separate** Supabase projects: n8n's run history holds guests' numbers and message text.

## 3. Start Servora
```
npm run dev
```
Sign in at http://localhost:3000/dashboard/ with the email and password you seeded. The log says
`automatic sending is OFF` until section 5.

## 4. n8n: the workflow
1. In n8n choose **Import from file** and pick `integrations/n8n/servora-messages.workflow.json`.
   (It was written from n8n's file format and could not be test-imported. If it will not import,
   build it by hand: a **Webhook** node, method POST, path `servora-messages`, Authentication
   "Header Auth", Respond "Using 'Respond to Webhook' Node"; then a **Code** node that returns
   `[{ json: { ok: true } }]`; then a **Respond to Webhook** node answering with JSON `{{ $json }}`.)
2. Create a credential of type **Header Auth**: name `X-Servora-Secret`, value a long random secret
   (`openssl rand -base64 32`). Select it in the Webhook node.
3. **Activate** the workflow, then copy the **Production URL** from the Webhook node (not the Test URL:
   that one only answers while you watch the editor).
4. Put both in Servora's `.env`, then restart `npm run dev`:
   ```
   N8N_WEBHOOK_URL=https://your-n8n.example.com/webhook/servora-messages
   N8N_WEBHOOK_SECRET=the-same-secret
   ```
   The log now says `automatic sending through n8n is configured`.

## 5. Switch it on, and test with the dry run
Automatic sending is **off for every restaurant** until you switch it on for that one. In Supabase's
SQL editor (or any SQL tool):
```sql
UPDATE restaurants SET auto_send_enabled = true WHERE slug = 'himalayan-bites';
```
Now make a booking (`npm run demo:data` makes some, with made-up numbers). Within a minute the
**Messages** tab shows the confirmation as **Sent** and n8n's execution list shows a run. Nothing
reached a phone: the workflow only pretended (`dry-run:...` is stored as the reference).

Turn it off at once with `UPDATE restaurants SET auto_send_enabled = false ...` or by emptying
`N8N_WEBHOOK_URL`.

What the sender will **never** do: message a restaurant that has not switched it on; message about a
booking that has already started (those texts are retired and shown as Replaced); message a cancelled
or finished booking; send a staff-written quick notice; send a call script; or send the same text twice.
If n8n does not answer in time, the text is marked **Failed** with "check whether it was sent before
sending again" and is **not** retried, because it may already have gone out.

## 6. Sending real texts
Replace the **Pretend to send** node with your SMS or WhatsApp node. Servora gives the workflow, in
the request body: `to` (like `+9779841234567`), `text` (the finished message), `language`, `kind`
(`CONFIRMATION` or `REMINDER`), `messageId`, `restaurantId`, `reservationId`, `attempt`. The
`Idempotency-Key` header repeats `messageId`. The workflow must always end by answering:
- worked: `{ "ok": true, "providerRef": "your-provider-id" }`
- did not work: `{ "ok": false, "error": "why" }`, and add `"retryable": true` only if you are sure
  nothing was sent (Servora then tries again after 10 minutes, three times in all).

If the workflow answers anything else, Servora marks the text Failed and says how to fix it (an answer
like "Workflow was started" would otherwise look like success). What the SMS or WhatsApp provider costs,
whether you need an approved sender or templates in Nepal, and the rules on automated messages are
**not** settled here: check them before real guests receive anything. WhatsApp in particular needs a
business account and approved templates for messages you start.

## 7. Running it on Render (optional)
`render.yaml` describes the service. Create a Blueprint from the repository, then fill in
`DATABASE_URL`, `N8N_WEBHOOK_URL` and `N8N_WEBHOOK_SECRET` in Render's dashboard, and seed the owner
(`SEED_OWNER_EMAIL` and `SEED_OWNER_PASSWORD` set, `npm run seed` from your laptop against the same
database; with `NODE_ENV=production` the seed refuses the default password).
- On the free plan the service sleeps after 15 minutes and the automatic sender only runs while it is
  awake. For a real restaurant use a paid plan.
- `TRUST_PROXY=1` is set so each visitor gets their own rate limit instead of all sharing Render's.
- Render's own free Postgres is not used: it expires after 30 days.

## 8. Watching it with UptimeRobot
UptimeRobot (or any uptime monitor) calls a web address every few minutes and emails you when it stops
answering. Servora has two addresses for it:
- `GET /health`: "the server is running". Always answers, touches nothing. Use it for Render's own health check.
- `GET /health/ready`: "it is actually working". It tries the database (3 second limit) and, if n8n is configured,
  checks that the automatic sender is still finishing rounds. It answers `200 {"status":"ok","database":"ok","sender":"ok"}`
  or **503** with `"database":"down"` (Supabase paused or unreachable) or `"sender":"stalled"` / `"failing"` (texts have
  stopped going out). `"sender":"off"` means no n8n is configured, and `"starting"` is normal for the first minutes. It shows
  nothing else: no addresses, versions or error text.

Set it up: UptimeRobot, **Add New Monitor**, type **HTTP(s)**, URL `https://your-servora-address/health/ready`, interval
5 minutes, and add your email as the alert contact. A second monitor on your n8n's health address (`/healthz` on n8n) tells you when
the workflow side is down.

**Does it also keep free hosting awake? Technically yes, but I would not rely on it.**
- A visit every 5 minutes is more often than Render's 15-minute sleep timer, so it stops a free Render service sleeping.
  But a Render staff member has said keeping a free service awake this way is abuse of the free tier and told people to pay;
  a service that never sleeps also uses almost all of the 750 free hours Render gives a workspace each month, and a free service can still
  be restarted at any time. Render could change what it allows.
- It would also keep Supabase busy (the readiness check queries the database, and the sender does every 30 seconds), which may stop the
  free project being paused after a week of low activity. Supabase does not promise that, so a paid plan is the safe answer.
- UptimeRobot's own terms for the free plan are unclear to me: its pages say commercial sites are fine, a third-party
  post says the free plan became non-commercial in late 2024. Read their current terms.

So: fine for a short trial (or run Servora on your own computer while you test). For a live restaurant, pay for always-on Render
and a paid Supabase project, and keep UptimeRobot for what it is good at: telling you when something is wrong. A monitor cannot
tell you whether a text reached a phone.

## 9. When something is Failed
Open the **Failed** list on the Messages tab; each row says why.
| It says | Meaning and fix |
|---|---|
| could not reach n8n (...) | n8n is down or the address is wrong. Retried automatically. Check `N8N_WEBHOOK_URL`. |
| n8n is busy or waking up (HTTP 503 / 429) | Retried automatically. A sleeping n8n on a free host does this. |
| n8n refused the secret | The Header Auth credential does not match `N8N_WEBHOOK_SECRET`. |
| n8n has no such webhook | Use the **Production** URL and make sure the workflow is **active**. |
| n8n did not answer within Ns | The workflow is too slow or stuck. It may have been sent: check n8n's executions before sending again. |
| n8n answered without {"ok": true} | End the workflow with a **Respond to Webhook** node returning `{ "ok": true }`. |
| n8n redirected the request | The URL is not the exact webhook URL (often http instead of https). |

To send a failed text again after checking, set that row back: `UPDATE message_drafts SET status = 'READY', attempts = 0, last_error = NULL WHERE id = '...';`

## 10. What is and is not verified
Tested here (automatic tests plus a browser run): the provider against a stand-in n8n (success,
refusals, busy, no answer, dropped connection, redirects, wrong replies), the opt-in switch, no
double sends, no messages about past bookings, the scheduler, the settings checks, the Supabase
lock-down against stand-in API roles, and the proxy setting.
**Not tested:** a real Supabase project (connection, SSL, the lock-down on its real roles, pausing),
a real n8n (the workflow import, the Header Auth check, the Respond to Webhook reply format), Render,
and any real SMS or WhatsApp send. The Nepali wording of the texts is unreviewed by a native speaker.

## 11. Before real guests
Native-speaker review of the Nepali texts; an SMS or WhatsApp provider you have read the terms of;
consent and an opt-out for the messages you send; the restaurant's agreement on where data is stored;
n8n's licence if you run it for restaurants (ask n8n); backups (a paid Supabase plan); change every
default password.
