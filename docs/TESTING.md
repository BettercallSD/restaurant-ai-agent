# Testing

Status: suite built in Phase 15, extended through Phase 17, and complete as of Phase 18's
end-to-end pass (103/103 automated tests, plus a live full-system run — see below).

## Strategy

- **Unit tests** for pure business logic that doesn't need a database: table allocation selection
  algorithm, pricing math, state-transition validation, alternative-time search.
- **Integration tests** (Jest + Supertest) against a real disposable PostgreSQL database
  (`DATABASE_URL_TEST`), migrated fresh before the suite runs. Each test runs inside a transaction
  that's rolled back afterward, so tests don't leak state into each other.
- **AI tool integration tests** specifically exercise the full `tool endpoint → service →
  repository → database` path, asserting the exact structured JSON shape documented in
  `AI_TOOLS.md` — these are what prove the AI genuinely can't bypass business logic, not just that
  the HTTP route exists.
- **End-to-end (Phase 18)**: all of the above runs each piece in isolation (a fresh transaction per
  test, each engine tested on its own). Phase 18 added one more layer on top: a single continuous
  run of every `DEMO_SCENARIOS.md` scenario, in order, as one AI session against one live,
  freshly-migrated-and-seeded server — the same way a real phone call would actually exercise the
  system, state carried from one tool call to the next, rather than each case starting from a
  clean slate. This is what actually proved the full check→book→modify→cancel lifecycle, the
  menu→order flow, and every Phase 17 security fix hold up identically when run together instead
  of independently. Not committed as a Jest suite (it drives a running server over real HTTP and
  is meant to be re-run by hand before a demo, not on every `npm test`) — see
  `DEVELOPMENT.md`'s Phase 18 entry for what it covered and found.

## Required cases (tracked here, checked off as implemented)

- [x] Valid reservation (covered many times over since Phase 7 — checking off an earlier oversight)
- [x] Unavailable table → alternatives returned (`tests/integration/reservationEngine.test.js`)
- [x] Invalid party size (0 — DB check constraint). Negative/absurdly-large covered at the Phase
      11 validator layer once zod schemas exist; the service layer already rejects 0 via Postgres.
- [x] Invalid date (past date). Malformed string covered at the Phase 11 validator layer (zod).
- [x] Duplicate reservation (same idempotency key, same body) → same result, no second row
- [x] Duplicate reservation (same idempotency key, different body) → rejected
- [x] Cancellation (valid transition, and idempotent re-cancellation)
- [x] Invalid reservation state transition (modifying/re-transitioning a CANCELLED reservation)
- [x] Modification (valid, re-checks availability)
- [x] Valid order (priced from the database, a smuggled client-side price field ignored)
- [x] Unavailable menu item → rejected
- [x] Invalid quantity (0, negative, over-max) — unit-tested in Phase 6 and enforced by the Phase
      11 zod schema (1-20) at the HTTP layer
- [x] Unauthorized request (no/invalid/garbage/expired token) → 401, verified live and in
      `tests/integration/api.test.js`
- [x] Cross-restaurant access attempt → 404, both at the service layer and the full HTTP layer (a
      valid staff token for restaurant A used against restaurant B's resource; a valid AI session
      token for one session used to read a *different* session's data — `authorizeActor.js` /
      `sessionController.js`)
- [x] SQL injection attempt in a text field (`' OR '1'='1`, a `DROP TABLE` payload in a name field)
      → treated as literal string data, no behavior change — verified live against a running
      server, not just asserted
- [x] XSS payload in a text field (`<script>alert(1)</script>`) → stored/returned as literal text,
      verified it comes back verbatim as a JSON string value
- [x] Path traversal / malformed-id attempt in an id-like field (`../../etc/passwd`, `not-a-uuid`)
      → fails zod UUID validation, 400 (not a raw Postgres error) — both route params
      (`validateUuidParam`) and body fields (`menuItemId`, `reservationId`)
- [x] Negative quantity on an order (unavailable item, unknown item id, and idempotency
      replay/mismatch all covered in `tests/integration/orderEngine.test.js`)
- [x] Invalid/malformed ids (non-UUID strings) — see path traversal row above
- [x] Unexpected extra fields in a request body (mass-assignment attempt, e.g. a client trying to
      set `status` or `restaurantId` directly) → silently stripped by zod, verified live
- [x] The same idempotency key racing itself (two concurrent identical creates — both reservations
      and orders) → exactly one row survives, and **both** concurrent calls get the same success
      response, not one success and one raw database error. This was a real bug, found with an
      actual reproduction script, not written speculatively: fixed in both services by catching the
      unique-constraint violation and recovering — see `DECISIONS.md` and
      `tests/integration/{reservationEngine,orderEngine}.test.js`.
- [x] Invalid AI tool arguments (wrong types, missing required fields) → `VALIDATION_ERROR`, no
      service/repository code reached — `tests/integration/aiTools.test.js`
- [x] A staff JWT against an AI tool endpoint is rejected (403) — tool endpoints are AI-only
- [x] AI tool authorization/tenant isolation — a reservation id for a different restaurant 404s
      through the tool layer the same as through the plain REST API
- [x] AI never gets a success response for an action the backend didn't actually confirm — proven
      by the overflow-booking test in `aiTools.test.js` (every table deliberately filled first,
      then `create_reservation` asserted to return 409 with alternatives, never a false 200)
- [x] Concurrent reservation attempt for the same table/slot → exactly one succeeds, the other
      gets `RESERVATION_UNAVAILABLE`. Verified with a genuine `Promise.allSettled` race against a
      real Postgres connection pool (not mocked) in
      `tests/integration/reservationEngine.test.js` — two parties of 8 racing for the one
      remaining table after every other table is deliberately filled first.

## Manual verification checklist (independent, by hand)

A third layer on top of the automated suite and the Phase 18 scripted end-to-end run: a fresh
clone, set up and walked through manually by hand, end to end, as a sanity check that an outside
developer following only the README actually gets a working system — not just that the commands
in `DEVELOPMENT.md`'s phase log happen to work in the environment that wrote them.

- [x] **Project setup** — installed Node dependencies, created `.env` from `.env.example`, set up
      PostgreSQL, created both databases (`DATABASE_URL` and `DATABASE_URL_TEST`), ran migrations,
      seeded sample restaurant data.
- [x] **Server start** — API running at `localhost:3000`; `GET /health` confirmed.
- [x] **Restaurant APIs** (public, no auth) — restaurant info, menu, tables all returned correctly.
- [x] **Staff login** — logged in as the restaurant owner, received a JWT; confirmed protected
      endpoints reject an expired token (the specific case `TESTING.md`'s required-cases list
      above already tracks, independently re-confirmed by hand here).
- [x] **Reservations** — created, retrieved, modified, cancelled; duplicate creation under the same
      idempotency key correctly prevented (no second row).
- [x] **Orders** — created with menu items, total computed correctly from DB prices (not a
      client-supplied value), retrieved, modified, cancelled.

**Not yet covered by this manual pass** (flagged rather than assumed fine just because the
automated suite covers it):
- The idempotency-key check in the *other* direction — same key, a **different** body — correctly
  rejected with a 409, rather than only verifying the same-key/same-body replay case above. This
  is the subtler of the two halves: a real concurrency bug was found and fixed here in Phase 15
  (see `DECISIONS.md`), so it's worth confirming by hand too, not just trusting the automated test.
- The **AI tool endpoints** (`POST /api/v1/ai/tools/*`) — a separate auth path (AI session token
  from `POST /restaurants/:id/sessions`, no staff JWT) and a narrower response shape than the
  plain REST endpoints exercised above. This is the surface the voice/orchestration layer will
  actually call, so it's the natural next manual pass once the above is confirmed.

## Status changes
`tests/integration/statusUpdates.test.js`: the full order flow with audit rows, no-op on repeat,
skipped steps (409), cancelled / completed orders, rejected statuses (400), staff-only (401 /
403), unknown ids (404), the conditional update, table labels on the order list, booking
completed (reminder retired), no-show only after the start time, and invalid booking changes.

The simple flow (New → Done in one step, middle steps rejected, an order already in a middle status
still finishable) and the transition rules for both flows are covered in the same file and in
`tests/unit/stateTransitionService.test.js`.

Manual check (browser): Orders tab, finish an order with one tap (simple flow), switch
`order_flow` to `FULL` and walk an order New → Accepted → Cooking → Completed, place an order from
another window and confirm the banner, page-title count and highlight appear (and the chime, once
Sound is on), open the page and change the date and confirm neither alerts. Then: confirm the filter
counts move, search, switch to Table view, Export CSV, and check that a customer named
`=1+1` is exported as `'=1+1`.

## Confirmation calls
`tests/unit/nepaliSpeech.test.js`, `tests/unit/voiceTemplates.test.js`, the call cases in
`tests/unit/messageDraftService.test.js` and `tests/integration/voiceConfirmations.test.js`: number
words, clock times (including quarter past / half past / quarter to and the twelve-to-one wrap),
days, the Nepali and English scripts (no digits, no price, injection-safe name, every clip on the
recording list), the calling window and what "today" means when a call is deferred, no call when the
window opens after the booking, the call following the booking (changed / cancelled / retried),
the staff endpoint's channel filter, and the dispatcher: a call handed over once, three workers at
once placing it once, calls outside the window or for cancelled bookings never claimed, retry with
a delay then give up, non-retryable failures, a throwing provider not retried, and a worker that
died leaving the draft SENDING.

The outbox's guest and booking details, the status list filter, pending-first ordering, the counts
endpoint and `sent_at` are covered in `tests/integration/messageDrafts.test.js` and
`tests/integration/voiceConfirmations.test.js`.

Manual check (browser): switch `confirmation_call_enabled` on for the restaurant, book a table, open
the dashboard's **Messages** tab and confirm a row with channel **Call** and the Nepali script, and
that a changed booking shows the "changed" wording. Have a Nepali speaker read the scripts.

## Dashboard notifications (manual, in a browser)
Open the dashboard on the Orders tab, then from another window: place an order through the API (or
run `npm run demo:data`), and in pgAdmin set pending texts to SENT or FAILED
(`UPDATE message_drafts SET status = 'FAILED', attempts = 3, last_error = 'number not reachable' ...`).
Within 15 seconds you should see:
- a purple **New order** toast that stays (tap it: the Orders tab opens and the card stops pulsing);
- a red **Text failed** toast that stays, or one grouped "N messages failed" toast if several fail
  together (tap it: the Messages tab opens on the Failed list);
- **nothing** for texts set to SENT, however many, and nothing when you tap Mark done;
- a red number on the Messages tab counting failed texts you have not looked at: it stays while you
  look at the All list, disappears when you open the **Failed** list (the failures stay listed),
  and comes back as 1 when a new text fails.

Also check that opening the page or changing the date never pops anything up, that the header's
Refresh button is never covered on a computer, that on a phone (about 390px wide) at most two toasts
show at the top right, and that tapping or swiping a toast dismisses it.

## Automatic sending through n8n
Automated: `tests/unit/n8nProvider.test.js` (what is sent, every kind of answer and failure, redirects, timeouts, no secrets or
numbers in results, URL and secret checks) against a stand-in n8n (`tests/helpers/fakeN8n.js`);
`tests/integration/n8nSending.test.js` (the opt-in switch, no double sends even with three senders at once, past, cancelled,
manual and call drafts never sent, retry then give up, "may have been sent" never repeated, the scheduler's timing, no overlap,
carrying on after a failure and stopping cleanly); `tests/unit/envConfig.test.js`; `tests/unit/trustProxy.test.js`;
`tests/integration/lockPublicApi.test.js` (the Supabase lock-down against stand-in `anon` and `authenticated` roles). Each safety
guard was checked by removing it and seeing a test fail.
End to end (by hand, with a script): the real server with the scheduler on and a separate stand-in n8n process: switch off means
nothing is sent, switch on sends the waiting text once with the reference n8n gave, a refusing n8n gives a Failed row with its reason and
no repeat, the dashboard shows Sent and Failed correctly, switching off again stops it, the server shuts down cleanly and its
log holds no secret, guest number or message text.
`tests/integration/health.test.js` and `tests/unit/senderStatus.test.js` cover the two health endpoints: a 503 when the database is down or slow (with no error text leaked) or the sender has stalled, and no alarm while it starts or while a slow n8n keeps a round busy. Checked live too: the real server answers `starting`, then `ok` after a round, and `off` with no n8n.
`tests/integration/demoScripts.test.js` covers `npm run autosend` (on/off, counts only the texts that would really go out, unknown slug, no SQL injection) and `npm run demo:n8n` (Servora's real provider against it, wrong secret, odd requests). The whole walkthrough in `DEPLOY.md` section 0 was also run by hand with three processes.
Not covered: a real Supabase, n8n, Render or SMS/WhatsApp provider, or UptimeRobot itself (`DEPLOY.md`, section 10).

## Customers, Insights, search, table board, print, phone layout
Backend: `tests/integration/customers.test.js`, `insights.test.js`, `search.test.js` (including injection strings,
a rate-limit probe, tenant isolation and staff-only), the order-number block in `orderEngine.test.js`
(consecutive, concurrent, replay, rollback), `tests/unit/rejectNullChars.test.js`, and the installable-app block in
`dashboard.test.js`. The screens are checked by hand in a browser:
- **Order numbers:** order cards show `#N`, three new orders get three consecutive numbers, `#N` in the order
  search finds one.
- **Print:** Print on an order shows a ticket (number, guest, items, total) and the print layout hides the rest of
  the page; "Print day sheet" lists the day's bookings without cancelled ones. Test with the browser's real print
  preview: the automated check stands in for the dialog.
- **Table board:** a table with a booking covering this moment says "Booked now, until ...", one with only a later
  booking says "Free until ...", cancelled bookings are not shown, another day shows booking counts.
- **Customers:** search, VIP only, open a guest, set VIP and a note, Save says "Saved", an auto-refresh does not
  wipe unsaved edits, a `<img onerror>` note stays text.
- **Search:** a guest, a booking (jumps to its day), an order (opens Orders), `#N`, one letter does nothing,
  Escape and clicking elsewhere close it.
- **Phone (about 390px):** the tabs are a bar fixed to the bottom, every tab 44px or taller, the end of each tab
  is not hidden behind the bar, nothing sticks out sideways on any tab, the search results fit.
- **Installable:** the manifest and all icons load, the service worker is active and caches nothing, and the
  browser reports no installability errors. Adding it to a real phone's home screen is not covered.

## Quick notify (manual, in a browser)
Covered by `tests/unit/phoneNumber.test.js`, the quick-notice block in
`tests/unit/messageTemplates.test.js` and `tests/integration/quickNotices.test.js` (writing, phone
normalising, validation, staff-only, hand-off, double taps, conflicts, discard, tenant isolation,
the automatic sender never claiming one). The links and layout are checked by hand in a browser:
open the **Notify** tab, write a notice, and check that Text, WhatsApp and Call open the right app with
the message filled in (on a real phone: not covered by the tests), that Copy puts the exact text on the
clipboard, that the notice then moves to "Handed off recently" and shows in Messages as "Sent by hand
via ...", and that on a phone-width screen nothing sticks out past the edge.

## Message drafts
Covered in `tests/unit/messageTemplates.test.js`, `tests/unit/messageDraftService.test.js` and
`tests/integration/messageDrafts.test.js`: wording (English and Nepali), table opt-in, name
sanitising, reminder timing (including across midnight and inside the lead window), drafts
created / replaced / retired with the booking, no duplicates on an idempotent retry, none left
behind by a failed booking, and the staff-only endpoint (401 / 403 / 400 / 404).

Manual check: book a table, open the dashboard's **Messages** tab, confirm the confirmation draft
reads correctly and shows as `READY`; move the date picker to the booking date to see the
reminder; modify the booking and confirm the old drafts show as `SUPERSEDED`.

## Commands

```bash
npm test                # migrates + resets + seeds the test DB, then runs the full suite against it
npm run test:unit       # business-logic unit tests only, no DB required
npm run migrate:test    # apply migrations to the test database
npm run reset:test      # truncate dynamic tables (reservations, orders, sessions, ...) in the test DB
npm run seed:test       # seed Himalayan Bites into the test database
```

`npm test` is self-contained — it migrates, resets, and seeds `DATABASE_URL_TEST` before running
Jest, so a fresh checkout only needs that env var set to a real Postgres database, empty or not.
The reset step exists because tests pick a random future date per run to avoid colliding with a
*previous* run's own leftover rows — that works within reasonable bounds, but across enough
repeated runs a random collision became observable in practice (caught during Phase 15, not
theorized about). Resetting the dynamic tables before every run removes the root cause instead of
just making collisions rarer. `src/db/resetTestData.js` refuses to run outside `NODE_ENV=test`.

(Exact script names finalized when `package.json` lands in Phase 3; this file is updated then.)
