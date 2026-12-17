# Decisions

Architecture Decision Record. Newest first.

## Idempotency races recover by catching the unique-constraint violation, not by locking

**Decision**: `reservationService.createReservation` and `orderService.createOrder` wrap their
insert transaction in a try/catch. If the insert fails with a unique-constraint violation on the
idempotency key specifically (`src/utils/pgErrors.js`'s `isUniqueViolation`, checking both
`err.code === '23505'` and the exact constraint name), the catch block re-fetches the row by that
key and returns it as a success — instead of locking anything up front to prevent the race from
happening at all.

**Why this surfaced**: the original check-then-insert code (`findByIdempotencyKey`, then insert if
not found) has the same race shape as the table-booking problem in `DATABASE.md` — two concurrent
requests with the *same* key can both pass the "not found" check before either commits. Proven with
a real reproduction script, not just reasoned about: two `Promise.allSettled` calls with an
identical idempotency key, and the loser came back with a raw `duplicate key value violates unique
constraint` error instead of the same success response the winner got. The data was never at risk
— Postgres's unique constraint guarantees exactly one row regardless — but the *API contract* for
idempotency failed exactly when it mattered most (a genuine concurrent retry).

**Why recover-after-conflict instead of lock-then-check** (e.g. an advisory lock keyed on the
idempotency key before the `findByIdempotencyKey` read): a lock has to be acquired on every call,
including the overwhelming majority that aren't racing anyone, for a race that's rare by
construction (it requires the same caller to send the same key twice within the same few
milliseconds). Catching the specific constraint violation only does extra work on the rare path
that actually hits it, and reuses a guarantee the database was already providing rather than adding
a second, application-level one that could drift out of sync with it.

## Hand-written function-calling schemas, not a generated ones

**Decision**: `src/tools/schemas.js` hand-writes the 13 OpenAI-style function-calling JSON Schemas
for the partner's orchestrator, rather than generating them from the `zod` validators in
`src/validators/aiToolValidators.js` via a library like `zod-to-json-schema`.

**Why**: 13 small, stable schemas don't justify a new dependency. The real enforcement is still the
backend's own zod validation — if `schemas.js` ever drifts from a validator, the worst case is the
AI sends something the backend rejects with `VALIDATION_ERROR` (annoying, recoverable), never a
security or correctness gap, since the zod schema is what actually runs. Documented as a drift risk
to watch, not eliminated — acceptable for 13 schemas that rarely change.

## AI-facing tool responses are narrower than the equivalent REST responses

**Decision**: `get_reservation`'s tool output returns table *labels* ("T5"), never the raw table
UUIDs the plain REST API's equivalent response includes.

**Why**: "never send unnecessary data to the AI" is a stated principle, not just a security one —
the AI only ever needs to say a table number out loud, never reason about or forward an internal
id. Rather than reuse `reservationService.formatReservation`'s output verbatim for both the
dashboard-facing REST endpoint and the AI tool, `aiToolController.js` reshapes it per tool,
intentionally keeping the two response shapes allowed to diverge.

## Session creation is public; everything else requires auth

**Decision**: `POST /restaurants/:id/sessions` has no authentication — it's reachable with no
token at all, scoped only by the restaurant id in the URL. Every other session route (`GET`,
`PATCH`, `POST .../messages`), and every reservation/order route, requires an `Authorization:
Bearer` token (a staff JWT or the AI session token this endpoint issues).

**Why**: this endpoint's entire job is to issue the credential (`aiToken`) everything downstream
checks — there's no token to present yet when a call first comes in, the same way a login endpoint
can't itself require being logged in. The real security boundary here is the assumption that only
the partner's own trusted telephony/orchestration backend calls this endpoint server-to-server,
not the untrusted AI or a public client. A production deployment would gate it behind a
restaurant-specific API key issued to that integration; building a whole second API-key auth
system was judged out of scope for the hackathon on top of staff JWT + AI session tokens, which
`SECURITY.md` already commits to as the two auth mechanisms. `sessionCreateLimiter` (a stricter
rate limit than other endpoints) is the compensating control in the meantime.

## Two JWT secrets, not one

**Decision**: staff JWTs are signed with `JWT_SECRET`; AI session tokens are signed with a
separate `AI_SESSION_SECRET`.

**Why**: the two tokens mean very different things — "this is an authenticated dashboard user" vs
"this is the orchestrator for one specific phone call, scoped to one restaurant and (for session
routes) one session id". Using one secret for both would mean a bug that accepts one token type
somewhere it shouldn't could cross those boundaries. With separate secrets, `authenticate.js` can
even use *which* secret verifies a token as the signal for which kind of actor it is.

## No ORM — raw `pg` with parameterized queries

**Decision**: Use `pg` directly with hand-written parameterized SQL in the repository layer, no
Prisma/Sequelize/Knex.

**Why**: The brief's non-negotiable is "parameterized SQL queries or a suitable query
builder/ORM" — both are acceptable, but raw parameterized SQL makes the actual safety mechanism
(`$1, $2, ...` placeholders) visible and explainable line-by-line, which matters for the teaching
requirement and for being able to defend every query during the hackathon judging. It also avoids
pulling in a second ORM's conventions into a project that already borrows nothing from the
sibling Funtasy League repo (which uses Prisma) — keeping the two projects' stacks independent
avoids confusing the two codebases' idioms.

## UUID primary keys, not serial integers

**Decision**: every table's PK is `uuid default gen_random_uuid()`.

**Why**: sequential integer IDs are enumerable — an attacker (or a curious AI tool argument) can
try `reservationId: 124` after seeing `123`. UUIDs close that off for free, which matters more
here than in a typical CRUD app because tool arguments are *untrusted AI output*, not just
untrusted HTTP input.

## Prices in integer cents, snapshotted at order time

**Decision**: `menu_items.price_cents` is the only source of truth; `order_items.unit_price_cents`
copies it at order-creation time rather than joining live.

**Why**: floats lose cents over enough additions; snapshotting avoids a later menu price edit
silently rewriting historical order totals. This is also the concrete enforcement of "never trust
a client/AI-supplied price" — the order service reads the price itself and ignores any price field
if one is even present in the request.

## Row-level locking (`SELECT ... FOR UPDATE`) for double-booking, not a declarative exclusion constraint

**Decision**: reservation creation/modification runs inside a transaction that locks the specific
candidate `tables` rows (`FOR UPDATE`), re-checks for overlapping active reservations on those
tables while holding the locks, then inserts — rather than a declarative
`EXCLUDE USING gist (table_id WITH =, time_range WITH &&)` constraint.

**Why considered first**: a GiST exclusion constraint is the more "set it and forget it" option
and was the original plan — but it needs a single row carrying both `table_id` and `time_range`
together. Once table combination (`allow_table_combination`) requires a `reservation_tables` join
table (a reservation can occupy more than one table), neither `time_range` nor `status` lives on
that join row, so the constraint would need those columns denormalized onto
`reservation_tables` and kept in sync via a trigger on every possible mutation of the parent
reservation (date, time, duration, status). That's real ongoing complexity and a second source of
truth that can drift.

**Why row locking instead**: `SELECT ... FOR UPDATE` on the exact table row(s) being considered
serializes any two transactions that touch the same table — the second one blocks until the first
commits, at which point its re-check correctly sees the new reservation and reports
`RESERVATION_UNAVAILABLE`. This is standard, explainable PostgreSQL locking (see
`DATABASE.md`'s concurrency section), works identically for one table or several, and needs no
denormalization. The tradeoff accepted: correctness now depends on every reservation-writing code
path going through the same locking service method — there's exactly one such path
(`reservationService`), so this is enforced by having no other way to write a reservation, not by
reviewer discipline.

## JavaScript, not TypeScript

**Decision**: plain Node.js/Express/JS, per the brief's preferred stack and to minimize build
tooling for a hackathon timeline.

## Idempotency via a client-supplied key + unique constraint, not a generic middleware cache

**Decision**: `Idempotency-Key` header, stored per-restaurant-unique on `reservations`/`orders`;
a repeated key returns the original row. A mismatched body on a reused key is rejected
(`IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY`) rather than silently returning stale data for a
genuinely different request.

**Why considered and rejected**: a generic "cache every POST response for N minutes keyed by
request hash" middleware would also cover GETs that don't need it and adds a cache-invalidation
surface; scoping idempotency to the two actually-dangerous mutations (create reservation, create
order) is simpler and matches exactly what the brief calls out as priority.

## Short-lived JWT with no refresh rotation (v1)

**Decision**: staff JWT access tokens are short-lived (documented expiry in `SECURITY.md`'s auth
section) with no refresh-token flow yet.

**Why**: the dashboard is the partner's surface and isn't the thing being judged on security depth
in this hackathon; a refresh-token rotation system is real work that doesn't change whether the
*agentic* core (reservation/order/AI-tool path) is secure. Documented here explicitly as a known
v1 simplification rather than an oversight — see Definition of Done tracking in `DEVELOPMENT.md`.

## Guest text messages are drafted inside the booking transaction, and nothing is sent yet

**Decision**: creating, changing or cancelling a reservation also writes (or retires) its
confirmation and reminder drafts in `message_drafts`, in the same transaction. No SMS provider is
connected; drafts wait in `READY`.

**Why**: drafting inside the transaction means a booking can never exist without its texts (or
the reverse), and a retried request cannot double them. Storing the finished text, not just "a
message is due", means staff can review exactly what a guest will receive, and the wording can be
reviewed (and the Nepali checked by a native speaker) before any provider or per-message cost is
committed to. A separate sender can be added later without touching the booking path.

**Also decided**: the table number is left out of texts unless the restaurant opts in
(`message_show_table`), because tables are often re-arranged during service. A booking made
inside the reminder window gets only the confirmation. A cancellation drops the waiting reminder
but drafts no cancellation text.

## Staff status changes are separate staff-only endpoints with a conditional update

**Decision**: moving an order along the kitchen flow, or marking a booking completed / no-show,
goes through `POST .../orders/:id/status` and `POST .../reservations/:id/status`. They are
staff-only (an AI session cannot advance an order), cancelling keeps its own endpoint, and each
change is written to `audit_logs`.

**Why**: the state machine in `stateTransitionService` existed from the start but nothing used it
beyond cancelling, so every order stayed `PENDING` forever. The change is applied with
`WHERE status = <the status just read>`, so two staff acting on the same order cannot overwrite
each other; the loser gets a 409 telling them to refresh. Asking for the status an order already
has is a no-op, so a double tap is harmless. A no-show can only be recorded after the booking's
start time, so the no-show figure cannot be inflated by a stray tap. These endpoints have their
own, looser rate limit (300 per 15 minutes), because a busy service needs several taps per order.

**Dashboard**: orders can be shown as cards (kitchen view) or a table, filtered by status with
counts, searched, and exported to CSV. Active orders are listed first, oldest first. The UI labels
are New / Accepted / Cooking / Completed / Cancelled; the API values are unchanged. "Payment
status" and "takeaway / dine-in" are deliberately not shown: the system has no payments and does
not record an order type.

## Two order flows per restaurant: SIMPLE (default) and FULL

**Decision**: `restaurants.order_flow` is `SIMPLE` (New → Done) or `FULL` (New → Accepted →
Cooking → Completed). New restaurants get `SIMPLE`. The full flow stays complete in the backend
(`stateTransitionService`) and in the dashboard (`ORDER_NEXT_FULL`, `ORDER_LABEL_FULL`), selected
per restaurant, instead of being commented out.

**Why**: most small kitchens will not tap "accepted" and "cooking" on every order, and an order
that nobody updates just sits at New. One tap to finish is realistic; the extra steps are for
restaurants with a separate kitchen that wants them. A setting keeps both working and tested, where
commented-out code would rot and need editing to switch back on. The stored statuses are the same
in both flows; the flow only decides which changes are allowed, so an order already moved on under
`FULL` can still be finished after a restaurant switches to `SIMPLE`.

**New-order alert**: the dashboard shows a banner, a count in the page title and a pulsing card when
an order arrives after the page was opened (opening the page, or changing the date, never alerts),
with an optional chime (off by default; browsers only allow sound after the page has been touched).
It works by polling, so it can lag by up to one refresh (15 s), and a hidden browser tab may be
throttled, so the dashboard is meant to stay open on a visible screen. There is no push
notification and no sound when the page is closed.

**Not built**: a kitchen-only login with a stripped-down screen (the roles exist in the database
but the dashboard does not yet limit what each role sees), printed kitchen tickets, and a setting
endpoint for `order_flow` (set it in the database, like the other restaurant settings).

## Confirmation calls: information only, Nepali clips, a provider seam, at-most-once

**Decision**: a table booking can also get an automated confirmation call, drafted in the same
outbox as the text (`message_drafts`, channel `VOICE`). It only gives information: no price, no
keypad question, no guest name. Nepali is the main language; English is a plain sentence for
restaurants that ask for it. Off by default per restaurant.

**Why information only**: the hard part of Nepali on the phone is understanding the caller, and no
speech engine we tested is reliable for it. A call that only speaks, with no replies to interpret,
avoids that. Prices are left out of table calls because they do not belong in a booking
confirmation. A keypad question (for example cash on delivery or online payment, for home orders)
is a later, separate step and is not built.

**Why clips**: each call is stored as a script (`body`) and as ordered clips (`segments`: fixed
phrases, numbers 0 to 59, the restaurant's name). A text-to-speech voice reads `body`; a recorded
voice plays one clip per segment. Nepali numbers are all distinct words, so recorded numbers need a
clip each, and a synthetic Nepali voice may misread times and numbers; keeping both options open
avoids committing before a listening test. The clip list is generated from the code
(`npm run voice:checklist`, `docs/VOICE_SCRIPTS.md`).

**Why a dispatcher seam with no provider**: the phone route in Nepal (a carrier, a number, the rules
for automated calls) is unresolved. `notificationDispatcher.js` defines what a provider must
provide and enforces the safety rules (a draft is handed over at most once, a provider that throws
is not retried because a call may already have been placed, calls only in the 08:00 to 20:00
window, nothing for inactive bookings), so adding a provider later means writing an adapter only.
The same outbox serves text, so another kind of business can reuse it by raising its own events.

**Not built**: a real provider, a scheduler that runs the dispatcher, keypad replies, reminder
calls, calls for orders or deliveries, per-restaurant calling windows, and the recorded clips
themselves. All Nepali wording is unreviewed by a native speaker.

## The AI phone agent is on hold; its dashboard tab is hidden behind a flag

**Decision**: the AI voice agent (an AI that answers the restaurant's phone) is frozen, because no
speech-to-text engine we tested is reliable for Nepali on a phone line, and a professor researching
Nepali speech confirmed there is no such service running reliably. Nothing is deleted: the 13 AI
tools, the session endpoints and the AI Calls tab all remain. `restaurants.ai_agent_enabled`
(default off) only controls whether the dashboard shows the **AI Calls** tab and the "AI calls"
counter. Switch it on for a restaurant (or a demo) with
`UPDATE restaurants SET ai_agent_enabled = true;`.

**Not affected**: the confirmation call rows in the Messages tab. Those are drafts of a call that
only speaks (no speech recognition), a separate idea that does not depend on understanding Nepali.

**To revisit when**: a speech engine proves reliable on recorded Nepali phone calls, or an
English-first agent is worth offering to restaurants whose callers mostly speak English.

## The Messages tab is the record of who has been texted and who is pending

**Decision**: each text row shows the guest, the booking, when it is due and its status, with
Pending / Sent / Failed / Replaced filters and counts. It spans all dates (not the date picker), and
pending rows sort first. `sent_at` records when a provider accepted a message. "Pending" is the
label for READY, because the word describes what staff care about (not yet sent) better than
"Ready" or "Drafted".

**Not built**: a way for staff to mark a text as sent by hand (for a pilot that has no SMS provider
yet and has staff send the text themselves from a phone). It would be a small addition if wanted.

## Confirmation calls are on hold: texts only until restaurants ask

**Decision**: restaurants get text confirmations and reminders only. The confirmation-call feature
stays built but switched off (`confirmation_call_enabled` is off by default) and its drafts are
hidden from the dashboard while it is off. We will ask restaurant owners whether they want calls; if
they do, we switch it on for them.

**Why**: there is no per-guest rule for choosing a call over a text, only the per-restaurant switch,
and nothing places a call yet, so showing "Call" rows suggested something was happening that was not.
In the dashboard a draft now reads "Drafted", not "Ready".

**Questions for owners if calls come back**: call everyone, or only some guests (large parties,
first-time guests, guests who did not react to the text)? What would they pay per call compared with
per text?

## Notifications are small toast popups (top right), and only for what needs attention

**Decision**: the dashboard announces events with compact toast cards in the top-right corner: a
coloured card with an icon, a title, a short message, "just now / 2 mins ago" and a close button,
sliding in and out. They replace the purple banner for new orders.

**Only two things pop up**:
- **A new order** (purple): stays until dismissed; tapping it opens the Orders tab. While it is
  open the order's card pulses and the page title shows a count. Several at once are grouped.
- **A failed text** (red): stays until dismissed, with the guest, the error and the number of
  attempts; several failures at once become one toast ("4 messages failed"). Tapping it opens the
  Messages tab on the Failed list.

**Deliberately quiet**: a **sent** text never pops up. It is the normal case, and a busy restaurant
may send hundreds a day; popups for each would make staff ignore all of them. Staff's own button
taps (accept, mark done, cancel, completed, no-show) do not pop up either: the card changing is
the feedback (a failed action still shows an error toast). Instead, the **Messages tab shows a red
count of failed texts nobody has looked at yet**, so a problem is visible without interrupting anyone;
opening the Failed list clears it for everyone (`message_drafts.acknowledged_at`), and a new failure
brings it back. The full Sent list is one click away.

**Layout**: small cards (about 320px wide, two lines of message), stacked below the header so its
Refresh and Sign out buttons stay clickable. A short stack: four on a computer, two on a phone. On a
phone they stay at the top right, a little narrower; tapping a toast or swiping it right dismisses
it. Hovering pauses a countdown bar. Each toast is announced to screen readers (errors as alerts),
and with "reduce motion" on there are no slide animations.

**How it works**: the page polls every 15 seconds, so a popup can lag the event by up to that long.
It compares what it saw last time with what is there now, and the first load only records what
already exists, so opening the dashboard never pops up old events. The icons are built as SVG
elements in code and no text is ever inserted as HTML.

**Not built**: Retry and Dismiss buttons on failed texts (there is nothing to retry them yet: no
provider), browser or phone push notifications when the page is closed, live push from the server (it
would need a persistent connection), and a per-restaurant setting for which events pop up.
The dashboard must stay open on a visible screen.

## Quick notify, sent from the restaurant's own phone
- A **Notify** tab lets staff write a delivery notice ("order dispatched, about 40 minutes, total Rs 2,400"
  or "running late") and hand it off with one tap through `sms:`, `https://wa.me/...` or `tel:` links, or
  Copy. It uses the restaurant's own number and needs no provider, which is what the pilot restaurant
  said they use (their own phone or WhatsApp). The tap is recorded in the same outbox
  (`message_drafts`, `manual = true`, `sent_via`); delivery cannot be confirmed and the dashboard says
  so. Fully automatic sending from their SIM or an unofficial WhatsApp tool was rejected (carrier and
  WhatsApp terms risk, a number that can be banned). Official WhatsApp Business Platform sending is a
  later step that needs business verification, templates and per-message cost.
- A quick notice belongs to no booking (`reservation_id` is nullable, but only when `manual`), so the
  automatic sender can never pick one up. Staff can discard one written by mistake.
- The server writes the wording (so it is reviewable and testable); staff type only the phone number,
  minutes and optional amount. 387/387 tests passing.

## The rest of the POS-inspired additions (all staff-facing, none of it billing)
Taken from the pilot restaurant's own POS app, keeping to what helps bookings and messaging:
- **Readable order numbers** (#1, #2, ... per restaurant per day) so staff can say "order 12". Allocated from a
  per-day counter row inside the order's transaction (no duplicates under concurrency, no gaps on failure).
  Existing orders were numbered by creation time in the migration.
- **Customers tab**: visits, no-shows, orders, last seen, a VIP flag and a private note, plus the guest's recent
  bookings, orders and messages, and a "Send a notice" shortcut. Staff only; the AI never sees notes or VIP
  flags. The audit log records which fields changed, never the note's text.
- **Table board**: each table with the day's bookings. "Booked now" means a booking covers this moment on the
  clock; the board never says "occupied" or "seated", because nothing tells us whether guests arrived or left.
- **Insights**: counts only (bookings, no-show rate, busiest hours, orders by status, texts sent/failed). No
  revenue, no billing: that stays in the restaurant's till or POS, and Nepal may have rules for billing software
  that have not been checked.
- **Search** across guests, bookings and orders; `#12` means order 12 only.
- **Print**: a kitchen ticket per order and a day sheet of bookings, using the browser's print dialog and a print
  stylesheet; nothing is sent to a printer by the server, and there is no printer integration.
- **Phone-first**: tabs become a bottom bar on phones and the page can be added to the home screen. The service
  worker is deliberately empty and caches nothing, because the pages show guests' names and numbers. The app does
  not work offline. Installability was checked with the browser's own installability test, not on real phones.
- **Credit / amount due** from the pilot restaurant's POS was *not* built: we have no access to that data, and
  chasing money is a separate, sensitive feature. It is a question for the owner.
- **A null character anywhere in a request is a 400**, in one middleware (`rejectNullChars`). Postgres cannot
  store one, and the older booking and order endpoints used to answer 500; found while testing search.

## Supabase and n8n (trying the product)
- **n8n is a sender, not the core.** Servora keeps its own outbox and its at-most-once dispatcher; an n8n workflow is just one
  provider behind it (`src/services/n8nProvider.js`). Servora calls an n8n **webhook and waits for the workflow's reply** on
  the same request (a "Respond to Webhook" node returning `{ "ok": true }`). That keeps traffic one-directional, so it works
  from a laptop, and needs no inbound API or service keys yet. Any other webhook receiver, or a direct SMS provider, can replace it.
- **Opt-in per restaurant, off by default** (`restaurants.auto_send_enabled`), plus the sender never touches bookings that have
  already started. A provider connected to a database full of demo guests must not be able to text them.
- **An unknown outcome is never retried.** A timeout, a dropped connection, a 5xx or an odd answer marks the text Failed with
  "check whether it was sent"; only "could not connect" and 503/429 (the request never ran) are retried. Better one text a person
  has to resend than a guest messaged twice. A 2xx without `{ "ok": true }` is a failure, not a success, because "Workflow was
  started" does not mean it was sent.
- **Supabase is just Postgres here.** Servora connects straight to the database as the owner role. The one Supabase-specific risk is
  its automatic web API, which can read tables in `public` with the public key unless RLS is on: `npm run db:lock-api` turns RLS on
  for every table and removes the API roles' access (and does nothing on a Postgres without those roles). Use the **session**
  pooler (5432), `?sslmode=no-verify` or a downloaded CA with `verify-full` (the driver treats `sslmode=require` as full verification).
- **The seed refuses the default password in production** and takes `SEED_OWNER_EMAIL` / `SEED_OWNER_PASSWORD`; `TRUST_PROXY` lets
  the rate limiters see each visitor behind a hosting proxy; the Render build uses `npm ci --include=dev` so the migration tool
  (a dev dependency) is installed, instead of changing the lockfile.
- **Not verified against the real services** (Supabase, n8n, Render, an SMS or WhatsApp provider): everything was tested against a
  local Postgres and a stand-in n8n. n8n's licence for running it on behalf of restaurants is an open question to put to n8n.
- **Two health addresses.** `/health` (process up, touches nothing, for the host) and `/health/ready` (database reachable and, if configured,
  the sender still finishing rounds; 503 otherwise; says nothing else) for an uptime monitor. UptimeRobot is recommended as a watcher that
  emails you, not as a way to keep free hosting awake: Render's staff call that abuse, it eats the free hours, and Supabase gives no promise
  about what keeps a free project from pausing. A monitor cannot tell whether a text reached a phone.
- 475/475 tests passing.
