# Confirmation and reminder messages (drafts)

**Status: drafts only. Nothing is sent and no call is placed.** There is no SMS or phone provider wired in. Each booking produces
the exact text a sender would deliver, stored as `READY` in `message_drafts` and visible to staff
in the dashboard's **Messages** tab and at `GET /restaurants/:id/messages`. Switching on real
delivery later means adding a sender that reads `READY` rows whose `send_at` has passed and sets
them to `SENT` or `FAILED`. The drafting side does not change.

## What gets drafted

| Event | Draft | Due (`send_at`) |
|---|---|---|
| Booking created (`create_reservation`, REST or AI tool) | `CONFIRMATION` | now |
| | `REMINDER` | `reminder_lead_minutes` before the booking (default 180) |
| Booking changed (`modify_reservation`) | waiting drafts are retired (`SUPERSEDED`), then a new `CONFIRMATION` worded "has been changed" and a new `REMINDER` | as above |
| Booking cancelled | waiting drafts are retired (`SUPERSEDED`). No cancellation text is drafted. | n/a |

- A booking made less than the lead time before it starts gets **only** the confirmation, since it
  already serves as the reminder.
- Drafts are written inside the booking's own database transaction, so a booking and its drafts
  succeed or fail together. A retry with the same idempotency key creates no second set.
- Orders do not produce messages.

## Confirmation calls (table bookings)

A restaurant can also have an automated **confirmation call** for each table booking, drafted next
to the text. It is off by default (`restaurants.confirmation_call_enabled`) and, like everything
here, only a draft: no provider is connected and no call is placed.

- **What it says:** information only. The booking is confirmed (or changed), the day, the time and
  the number of guests, then thanks. **No price** and **no keypad question**. Guest names are never
  spoken.
- **Language:** the restaurant's `message_language`. Nepali is the main one, built from clips (see
  `docs/VOICE_SCRIPTS.md`); English is a plain sentence for restaurants that ask for it.
- **Two forms of the same script:** `body` is the script as text (for a text-to-speech voice), and
  `segments` is the same script as ordered clips: fixed phrases, numbers 0 to 59, and the
  restaurant's name. A recorded-voice sender plays one clip per segment.
- **When:** now, but never at night. Calls only go out between 08:00 and 20:00 restaurant time
  (`CALL_WINDOW_START` / `CALL_WINDOW_END`), and one that is due outside that waits for the window to
  open. If the window would only open after the booking starts, there is no call (the text already
  covers it). "Today" / "tomorrow" in the script are relative to the day the call is placed.
- **Follows the booking:** changing a booking replaces the waiting call with one worded "changed";
  cancelling, completing or a no-show retires it. A retried request creates no second call.

### Tracking who has been sent a text and who is pending

The dashboard's **Messages** tab is the record. One row per text, showing the guest (name and
phone), the booking it belongs to (date, time, party size), when it is due, its type and its
status, with filters and counts for **Pending**, **Sent**, **Failed** and **Replaced** (a text that
was swapped for a new one because the booking changed or was cancelled). It lists every date, not just
the one chosen in the date picker, and pending texts are always listed first, so a long history
never hides who is still waiting.

- **Pending** (stored as READY, or SENDING while a provider is handling it) means waiting to be sent.
- **Today every automatic text is pending**, because nothing sends yet (quick notices, below, are
  handed off by hand and show as sent). A text moves to **Sent** (with the
  time) or **Failed** (with the attempts and the error) only once a provider is connected and the
  dispatcher runs.
- The guest's name is shown here for staff, even though Nepali texts do not use it.
- **The red number on the tab** counts failed texts that nobody has looked at yet, like an unread
  count. Opening the **Failed** list clears it (for everyone using that dashboard), the failed texts
  stay in that list, and it comes back when a new text fails. It is not cleared by merely opening the
  Messages tab or looking at the All list.

### Quick notices: telling a delivery customer, sent from the restaurant's own phone

A restaurant that delivers usually phones the customer when the order leaves. The **Notify** tab
covers that without any provider or integration:

1. Staff pick **Dispatched** or **Running late**, type the customer's phone number (a Nepal mobile like
   `9841234567`, a landline like `01-4123456`, or a full `+...` number), the minutes, and optionally the
   name and the total in rupees. **Without a country code a number may not have more than 10 digits**
   (a mobile is exactly 10, starting with 9; a landline starts with 0). With `+977` the part after it
   must be 10 digits (mobile) or 8 (landline). The form warns while typing, refuses on submit, and the
   server checks again, each with a message saying what is wrong and what to do (for example "That is
   11 digits. Without +977 a Nepal number has at most 10 digits... If it includes the country code,
   start it with +977."). A Running late notice never mentions money.
2. The server writes the message in the restaurant's language
   (`नमस्ते, Himalayan Bites बाट तपाईंको order पठाइसकिएको छ र लगभग 40 मिनेटमा पुग्नेछ। कुल रकम रु 2,400।`)
   and stores it as a **Ready to send** notice.
3. Staff tap **Text**, **WhatsApp** or **Call** on the notice, or **Copy** to paste it into Viber or
   anything else. Each is a plain link (`sms:`, `https://wa.me/...`, `tel:`) that opens the phone's own
   app with the message filled in, so it goes from the restaurant's own number, costs nothing extra and
   needs no provider.
4. The tap is recorded: the notice moves to **Handed off recently** and shows in the Messages tab as
   Sent, "Sent by hand via WhatsApp" (or text, call, another app).

What this does **not** do:
- **It does not send anything itself and cannot tell whether it was sent.** We record the tap. If a
  staff member opens WhatsApp and closes it without pressing Send, it still shows as handed off. The
  dashboard says so.
- **It does not work from a computer without a phone app.** `sms:` and `tel:` need a phone or a
  linked app; on a desktop browser they may do nothing, but the tap is still recorded. Use it on the
  phone staff already carry. Not tested on real phones, only in a desktop browser.
- **WhatsApp opens a chat with the text filled in; staff press Send.** One third-party guide says
  WhatsApp cuts a pre-filled message at about 140 characters; I could not confirm that against
  WhatsApp's own documentation. The Nepali dispatch text is roughly 100 characters, but check a real
  phone.
- **Fully automatic sending from the restaurant's own SIM or an unofficial WhatsApp tool is not
  offered:** carrier and WhatsApp terms risk, and a number that can be banned. The official WhatsApp
  Business Platform is the proper route; it needs business verification, approved templates and costs
  per message (Meta lists lower utility rates for Nepal; third-party figures conflict, so check Meta's
  rate card). Whether the restaurant's existing WhatsApp Business app can share a number with the
  platform ("coexistence") is not confirmed.
- **Quick notices never go through the automatic sender:** they belong to no booking, and the
  dispatcher only claims drafts that do (also guarded by `manual = false`).
- **The Nepali wording is unreviewed**, like the rest of this file.

Staff can **Discard** a notice written by mistake (it shows under Replaced).

### Automatic sending through n8n (off until you switch it on)
Setup, with Supabase and n8n, is in `DEPLOY.md`. In short: when `N8N_WEBHOOK_URL` and `N8N_WEBHOOK_SECRET` are set, the
server starts a scheduler (every `NOTIFY_INTERVAL_SECONDS`, default 30) that hands each due **text** to an n8n workflow
and waits for its answer on the same request. Servora only calls n8n, never the other way, so it works from a laptop.

- **Opt-in, per restaurant.** The sender only works on restaurants with `auto_send_enabled = true` (off by default). Connecting
  n8n can therefore never message the guests of a demo restaurant or of any restaurant that has not agreed.
- **What it never sends:** a message about a booking that has already started (retired and shown as Replaced, "Not sent: the
  booking had already started"), a cancelled or finished booking, a staff-written quick notice, a call script, or the same
  text twice (a message is claimed atomically before it is handed over, so several servers at once still send it once).
- **What "Sent" means:** n8n answered `{ "ok": true }`. It does not mean the phone received it.
- **Outcomes.** Answered `{ ok: true }`: Sent. Answered `{ ok: false, error, retryable? }`: Failed, retried only if the workflow
  says so. Could not connect (refused, DNS) or HTTP 503/429: retried after 10 minutes, up to three tries. Anything else
  (no answer in time, a dropped connection, any other status, an answer without `ok: true`): Failed and **not** retried, because the
  message may already have gone out; the reason is shown on the Failed list and a person checks first.
- **The request** is a POST with `X-Servora-Secret` (shared secret), `Idempotency-Key` (the message id, the same on every try) and a
  JSON body `{ event: "message.send", messageId, kind, channel: "SMS", to, language, text, restaurantId, reservationId, attempt }`.
  Redirects are never followed, plain `http://` is accepted only for localhost, and nothing in the logs contains a phone number,
  message text or the secret.
- **Not built:** n8n calling Servora (no service keys or inbound webhooks yet), delivery receipts, WhatsApp templates, and sending
  calls.

### How a call or a text is chosen, and how you would know a call happened

- **Today there is no per-guest choice.** The only switch is per restaurant
  (`confirmation_call_enabled`): off, a booking gets texts only; on, every booking also gets a call
  draft. Calls are on hold: until restaurant owners say they want them, keep the setting off. The
  dashboard hides call drafts while it is off (any earlier ones stay stored).
- **Nothing is called, so there is nothing to confirm.** A draft's status "Drafted" (stored as
  READY) only means the script exists. Once a provider is connected the status moves to Sending,
  then Sent or Failed, with the number of attempts, the provider's reference and the last error.
- **Not built:** what happened on the call itself (answered, no answer, busy). That needs the
  provider to report back. Per-guest rules (for example call only large parties, or only guests
  who did not react to the text) are ideas to ask owners about, not features.

### Plugging in a provider later

`src/services/notificationDispatcher.js` is the seam. Nothing calls it today. A provider is a small
object with a `channels` list (`'SMS'`, `'VOICE'`) and a `send(draft)` function; a scheduler would
call `dispatchDue(provider)` every minute or so. The dispatcher guarantees a guest is never
contacted twice by mistake:

- a draft is claimed (READY to SENDING) in one atomic step before the provider is called, so two
  workers cannot send the same one;
- a draft whose worker died mid-call stays SENDING and is never handed out again;
- a provider that throws is treated as "outcome unknown" and is **not** retried; only a provider
  that returns `retryable: true` (it knows nothing was placed) is retried, after 10 minutes, up to 3
  attempts;
- calls are only claimed inside the calling window, and never for a booking that is no longer active.

Providers must not log the phone number or the script. Delivery states: READY, SENDING, SENT,
FAILED, SUPERSEDED.

**Nepali texts do not use the guest's name** (the greeting is just "नमस्ते,"), because a name heard
over a phone line can be wrong or garbled. They say "booking" in English, the way people speak:
"नमस्ते, Himalayan Bites मा तपाईंको booking भएको छ: ..." English texts still greet by name. The call
scripts still say "टेबल बुकिङ पक्का भएको छ" and could be aligned to the same wording.

## Per-restaurant settings (columns on `restaurants`)

| column | default | effect |
|---|---|---|
| `message_language` | `en` | `en` or `ne`. Language of every guest-facing text. |
| `message_show_table` | `false` | When `true`, texts include "Table T5." Off by default: tables are often re-arranged during service, so naming one can promise something the restaurant cannot keep. |
| `reminder_lead_minutes` | `180` | 15 to 1440. |
| `confirmation_call_enabled` | `false` | Also draft an automated confirmation call for each table booking. |

There is no staff endpoint to change these yet. Set them in the database (the same way tables,
menu and hours are set today).

## Wording

English, 12-hour time, Gregorian date:

> Hi Sharma, your table at Himalayan Bites is confirmed: Fri, 20 Nov, 7:00 PM, 4 guests. Address:
> Durbar Marg, Kathmandu. To change or cancel, please call +977-1-4123456.

> Reminder: your table at Himalayan Bites is booked for Fri, 20 Nov, 7:00 PM, 4 guests. Can't make
> it? Please call +977-1-4123456.

The text is built by `src/services/messageTemplates.js` (pure, no database or clock) and decided by
`src/services/messageDraftService.js`. Caller-supplied values (the guest's name) and admin-entered
values are stripped of control characters and newlines and length-capped before they are placed in
a message, so a name cannot inject extra lines.

## Things to know before real guests receive these

- **The Nepali wording has not been reviewed by a native speaker.** Have it checked before use.
- **Nepali (Devanagari) text costs more per SMS.** A message with Devanagari characters is sent as
  Unicode, which fits about 70 characters per segment instead of 160, so a Nepali confirmation may
  take several segments. Check your provider's pricing.
- **Dates are Gregorian**, not Bikram Sambat. A guest used to Nepali dates may read "20 Nov"
  differently from how the call went. Decide whether to add BS dates.
- **A confirmation is also an error check.** If the voice system misheard a date or name, the
  guest sees it in the text. Delivery should include a way for them to correct it.
- **Consent and scope.** Send only booking-related messages to the number given for that booking.
  Marketing messages need separate consent.
- **The call scripts and every clip are unreviewed Nepali.** See `docs/VOICE_SCRIPTS.md`.
- **A phone route is still needed.** A real call needs a carrier or provider in Nepal, and automated
  calls may have rules of their own (ask the Nepal Telecommunications Authority and Nepal Telecom).
  Only call numbers given for that booking, within the calling window.
- **Privacy.** A draft stores the guest's phone number and name inside its text. It is deleted with
  its reservation (cascade). There is no retention schedule yet. Bodies are never logged.
- **SMS provider, sender ID and prices** have not been researched or chosen.

## API

`GET /restaurants/:restaurantId/messages?status=&channel=&date=` — **staff only** (an AI session token gets
403; the AI tool layer never sees message text). `status` is one of `READY`, `SENT`, `FAILED`,
`SUPERSEDED`, `SENDING`. `channel` is `SMS` or `VOICE`. `date` (`YYYY-MM-DD`) filters on the day a
draft is *due*, not the booking date. Returns up to 500 drafts, soonest first:
`{ success, messages: [{ id, reservationId, customerId, kind, channel, toPhone, language, body, segments, sendAt, status, attempts, providerRef, lastError, createdAt }] }`
(`segments` is only set for calls).

`sendAt` is a restaurant-local wall-clock time (`YYYY-MM-DD HH:mm:ss`), like reservation dates
(see `DATABASE.md`).
