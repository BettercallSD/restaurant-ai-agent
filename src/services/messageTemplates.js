/**
 * Pure text rendering for guest-facing messages: no database, no clock, no network. Everything a
 * message says comes in through `render`'s argument, which keeps the wording easy to review and
 * to test.
 *
 * Dates are written the way the reservation is stored (Gregorian), e.g. "Fri, 20 Nov". Nepali
 * texts keep that date and the 12-hour time in Latin characters around Nepali sentences, which
 * is how mixed Nepali SMS is commonly written, and avoids converting to the Bikram Sambat
 * calendar here. The Nepali wording below has NOT been reviewed by a native speaker yet (see
 * docs/MESSAGES.md) and must be before real guests receive it.
 */

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const MAX_NAME_LENGTH = 30;
const MAX_FIELD_LENGTH = 120;

// Control characters plus the Unicode line/paragraph separators, built with explicit escapes.
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]', 'g');

/**
 * Anything that came from a caller (their name) or an admin (restaurant name, address) ends up
 * inside an SMS body. Collapse all whitespace, including newlines, into single spaces and drop
 * control characters so a value can never inject extra lines or odd characters into a message,
 * and cap its length so one field can't blow the message up to many segments.
 */
function clean(value, max = MAX_FIELD_LENGTH) {
  if (value === null || value === undefined) return '';
  return String(value).replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** 'YYYY-MM-DD' -> 'Fri, 20 Nov'. Noon UTC avoids any timezone edge when reading the weekday. */
function formatDate(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** 'HH:mm[:ss]' -> '7:00 PM'. */
function formatTime(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, '0')} ${suffix}`;
}

const TEMPLATES = {
  en: {
    greeting: (name) => (name ? `Hi ${name},` : 'Hello,'),
    guests: (n) => `${n} ${n === 1 ? 'guest' : 'guests'}`,
    confirmation: ({ greeting, restaurant, when, guests }) =>
      `${greeting} your table at ${restaurant} is confirmed: ${when}, ${guests}.`,
    changed: ({ greeting, restaurant, when, guests }) =>
      `${greeting} your booking at ${restaurant} has been changed: ${when}, ${guests}.`,
    reminder: ({ restaurant, when, guests }) => `Reminder: your table at ${restaurant} is booked for ${when}, ${guests}.`,
    table: (labels) => `Table ${labels}.`,
    address: (address) => `Address: ${address}.`,
    contact: (phone) => (phone ? `To change or cancel, please call ${phone}.` : 'To change or cancel, please call us.'),
    reminderContact: (phone) => (phone ? `Can't make it? Please call ${phone}.` : `Can't make it? Please call us.`),
  },
  ne: {
    // No guest name in Nepali texts: a name heard over a phone line can be wrong or garbled.
    greeting: () => 'नमस्ते,',
    guests: (n) => `${n} जना`,
    confirmation: ({ greeting, restaurant, when, guests }) =>
      `${greeting} ${restaurant} मा तपाईंको booking भएको छ: ${when}, ${guests}।`,
    changed: ({ greeting, restaurant, when, guests }) =>
      `${greeting} ${restaurant} मा तपाईंको booking परिवर्तन गरिएको छ: ${when}, ${guests}।`,
    reminder: ({ restaurant, when, guests }) => `सम्झना: ${restaurant} मा ${when}, ${guests}को booking छ।`,
    table: (labels) => `टेबल ${labels}।`,
    address: (address) => `ठेगाना: ${address}।`,
    contact: (phone) =>
      phone ? `परिवर्तन वा रद्द गर्न ${phone} मा फोन गर्नुहोस्।` : 'परिवर्तन वा रद्द गर्न हामीलाई फोन गर्नुहोस्।',
    reminderContact: (phone) =>
      phone ? `आउन नसक्ने भए ${phone} मा फोन गर्नुहोस्।` : 'आउन नसक्ने भए हामीलाई फोन गर्नुहोस्।',
  },
};

// Quick notices written by staff: an order has been dispatched, or it is running late. The Nepali
// wording is unreviewed, like the rest (docs/MESSAGES.md), and uses "order" in English the way
// the booking texts use "booking".
const NOTICES = {
  en: {
    dispatched: ({ restaurant, minutes, amount }) =>
      `${restaurant}: your order is on its way and should arrive in about ${minutes} minutes.${amount ? ` Total: Rs ${amount}.` : ''}`,
    delayed: ({ restaurant, minutes }) =>
      `${restaurant}: sorry, your order is running late. It should arrive in about ${minutes} more minutes.`,
  },
  ne: {
    dispatched: ({ restaurant, minutes, amount }) =>
      `नमस्ते, ${restaurant} बाट तपाईंको order पठाइसकिएको छ र लगभग ${minutes} मिनेटमा पुग्नेछ।${amount ? ` कुल रकम रु ${amount}।` : ''}`,
    delayed: ({ restaurant, minutes }) =>
      `नमस्ते, ${restaurant} बाट। तपाईंको order पुग्न केही ढिलो भएको छ, लगभग ${minutes} मिनेट थप लाग्नेछ। असुविधाको लागि माफ गर्नुहोस्।`,
  },
};

const NOTICE_KINDS = ['DISPATCHED', 'DELAYED'];

/** 2400 -> "2,400" (Indian grouping, as Nepal writes it: 120000 -> "1,20,000"). */
const formatAmount = (rupees) => new Intl.NumberFormat('en-IN').format(rupees);

/**
 * @param {object} input
 * @param {'DISPATCHED'|'DELAYED'} input.kind
 * @param {'en'|'ne'} input.language
 * @param {string} input.restaurantName
 * @param {number} input.minutes whole minutes until arrival
 * @param {number} [input.amount] whole rupees; only DISPATCHED mentions it
 */
function renderNotice(input) {
  const t = NOTICES[input.language];
  if (!t) throw new Error(`Unsupported message language: ${input.language}`);
  if (!NOTICE_KINDS.includes(input.kind)) throw new Error(`Unsupported notice kind: ${input.kind}`);
  const parts = {
    restaurant: clean(input.restaurantName),
    minutes: Math.round(input.minutes),
    amount: input.kind === 'DISPATCHED' && input.amount ? formatAmount(input.amount) : '',
  };
  return input.kind === 'DISPATCHED' ? t.dispatched(parts) : t.delayed(parts);
}

const SUPPORTED_LANGUAGES = Object.keys(TEMPLATES);

/**
 * @param {object} input
 * @param {'CONFIRMATION'|'REMINDER'} input.kind
 * @param {'en'|'ne'} input.language
 * @param {boolean} [input.updated] CONFIRMATION only: the booking was changed, not newly made.
 * @param {string} input.restaurantName
 * @param {string} [input.restaurantPhone]
 * @param {string} [input.restaurantAddress]
 * @param {string} [input.customerName]
 * @param {string} input.date 'YYYY-MM-DD'
 * @param {string} input.time 'HH:mm[:ss]'
 * @param {number} input.partySize
 * @param {string[]} [input.tableLabels]
 * @param {boolean} [input.showTable] Only names the table when the restaurant opted in.
 */
function render(input) {
  const t = TEMPLATES[input.language];
  if (!t) throw new Error(`Unsupported message language: ${input.language}`);

  const restaurant = clean(input.restaurantName);
  const phone = clean(input.restaurantPhone, 30);
  const address = clean(input.restaurantAddress);
  const name = clean(input.customerName, MAX_NAME_LENGTH);
  const when = `${formatDate(input.date)}, ${formatTime(input.time)}`;
  const guests = t.guests(input.partySize);
  const parts = { greeting: t.greeting(name), restaurant, when, guests };

  const tableLabels = (input.tableLabels ?? []).map((l) => clean(l, 20)).filter(Boolean);
  const tableLine = input.showTable && tableLabels.length > 0 ? t.table(tableLabels.join(', ')) : '';

  if (input.kind === 'CONFIRMATION') {
    const head = input.updated ? t.changed(parts) : t.confirmation(parts);
    return [head, tableLine, address ? t.address(address) : '', t.contact(phone)].filter(Boolean).join(' ');
  }
  if (input.kind === 'REMINDER') {
    return [t.reminder(parts), tableLine, t.reminderContact(phone)].filter(Boolean).join(' ');
  }
  throw new Error(`Unsupported message kind: ${input.kind}`);
}

module.exports = { render, renderNotice, formatDate, formatTime, clean, NOTICE_KINDS, SUPPORTED_LANGUAGES };
