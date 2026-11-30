# Confirmation and reminder messages (drafts)

**Status: drafts only. Nothing is sent.** There is no SMS provider wired in. Each booking produces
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

## Per-restaurant settings (columns on `restaurants`)

| column | default | effect |
|---|---|---|
| `message_language` | `en` | `en` or `ne`. Language of every guest-facing text. |
| `message_show_table` | `false` | When `true`, texts include "Table T5." Off by default: tables are often re-arranged during service, so naming one can promise something the restaurant cannot keep. |
| `reminder_lead_minutes` | `180` | 15 to 1440. |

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
- **Privacy.** A draft stores the guest's phone number and name inside its text. It is deleted with
  its reservation (cascade). There is no retention schedule yet. Bodies are never logged.
- **SMS provider, sender ID and prices** have not been researched or chosen.

## API

`GET /restaurants/:restaurantId/messages?status=&date=` — **staff only** (an AI session token gets
403; the AI tool layer never sees message text). `status` is one of `READY`, `SENT`, `FAILED`,
`SUPERSEDED`. `date` (`YYYY-MM-DD`) filters on the day a draft is *due*, not the booking date.
Returns up to 500 drafts, soonest first:
`{ success, messages: [{ id, reservationId, customerId, kind, channel, toPhone, language, body, sendAt, status, createdAt }] }`.

`sendAt` is a restaurant-local wall-clock time (`YYYY-MM-DD HH:mm:ss`), like reservation dates
(see `DATABASE.md`).
