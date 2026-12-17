'use strict';

/**
 * Spoken Nepali for automated calls: numbers, clock times and days, as an ordered list of
 * SEGMENTS. A segment is either a fixed phrase (a clip a voice artist records once), a number
 * (one clip per value), the restaurant's name, or plain text. A text-to-speech sender can speak
 * the joined text; a recorded-voice sender can play one clip per segment. See docs/VOICE_SCRIPTS.md
 * for the full list of clips to record.
 *
 * REVIEW STATUS: every Nepali word below was written by an AI assistant and has NOT been checked
 * by a native speaker. Do not use it with real guests until someone has. Only the numbers 0-59 are
 * covered because that is all a table-booking call needs (clock hours and minutes, party size up to
 * 50, a day of the month); anything larger falls back to Devanagari digits.
 */

const NUMBER_WORDS = [
  'शून्य', 'एक', 'दुई', 'तीन', 'चार', 'पाँच', 'छ', 'सात', 'आठ', 'नौ',
  'दश', 'एघार', 'बाह्र', 'तेह्र', 'चौध', 'पन्ध्र', 'सोह्र', 'सत्र', 'अठार', 'उन्नाइस',
  'बीस', 'एक्काइस', 'बाइस', 'तेइस', 'चौबीस', 'पच्चीस', 'छब्बीस', 'सत्ताइस', 'अठ्ठाइस', 'उनन्तीस',
  'तीस', 'एकतीस', 'बत्तीस', 'तेत्तीस', 'चौंतीस', 'पैंतीस', 'छत्तीस', 'सैंतीस', 'अठतीस', 'उनन्चालीस',
  'चालीस', 'एकचालीस', 'बयालीस', 'त्रिचालीस', 'चौवालीस', 'पैंतालीस', 'छयालीस', 'सतचालीस', 'अठचालीस', 'उनन्चास',
  'पचास', 'एकाउन्न', 'बाउन्न', 'त्रिपन्न', 'चौवन्न', 'पचपन्न', 'छपन्न', 'सन्ताउन्न', 'अन्ठाउन्न', 'उनान्साठी',
];
const MAX_SPOKEN_NUMBER = NUMBER_WORDS.length - 1;

const DEVANAGARI_DIGITS = ['०', '१', '२', '३', '४', '५', '६', '७', '८', '९'];
const toDevanagariDigits = (value) => String(value).replace(/\d/g, (d) => DEVANAGARI_DIGITS[Number(d)]);

/** Every fixed phrase a call can use, by id. This is the recording list (docs/VOICE_SCRIPTS.md). */
const PHRASES = {
  hello: 'नमस्ते।',
  speaking_from: 'बाट बोल्दैछौं।',
  booking_confirmed: 'तपाईंको टेबल बुकिङ पक्का भएको छ:',
  booking_changed: 'तपाईंको टेबल बुकिङ परिवर्तन गरिएको छ:',
  for_people: 'जनाको लागि।',
  thanks: 'धन्यवाद।',
  today: 'आज',
  tomorrow: 'भोलि',
  day_0: 'आइतबार',
  day_1: 'सोमबार',
  day_2: 'मंगलबार',
  day_3: 'बुधबार',
  day_4: 'बिहीबार',
  day_5: 'शुक्रबार',
  day_6: 'शनिबार',
  month_1: 'जनवरी',
  month_2: 'फेब्रुअरी',
  month_3: 'मार्च',
  month_4: 'अप्रिल',
  month_5: 'मे',
  month_6: 'जुन',
  month_7: 'जुलाई',
  month_8: 'अगस्ट',
  month_9: 'सेप्टेम्बर',
  month_10: 'अक्टोबर',
  month_11: 'नोभेम्बर',
  month_12: 'डिसेम्बर',
  period_morning: 'बिहान',
  period_day: 'दिउँसो',
  period_evening: 'बेलुका',
  period_night: 'राति',
  oclock: 'बजे',
  oclock_and: 'बजेर',
  minute_word: 'मिनेट',
  quarter_past: 'सवा',
  half_past: 'साढे',
  quarter_to: 'पौने',
};

const phrase = (id) => {
  if (!(id in PHRASES)) throw new Error(`Unknown spoken phrase: ${id}`);
  return { type: 'phrase', id, text: PHRASES[id] };
};

/** One clip per value 0-59; larger values (not expected in table bookings) are read as digits. */
function number(value) {
  if (Number.isInteger(value) && value >= 0 && value <= MAX_SPOKEN_NUMBER) {
    return { type: 'number', id: `num_${value}`, value, text: NUMBER_WORDS[value] };
  }
  return { type: 'text', text: toDevanagariDigits(value) };
}

const text = (value) => ({ type: 'text', text: String(value) });
const name = (value) => ({ type: 'name', text: String(value) });

/** Part of the day, from the hour of the booking (restaurant-local, 24-hour). */
function periodId(hour24) {
  if (hour24 >= 4 && hour24 < 11) return 'period_morning';
  if (hour24 >= 11 && hour24 < 16) return 'period_day';
  if (hour24 >= 16 && hour24 < 20) return 'period_evening';
  return 'period_night';
}

/**
 * 'HH:mm[:ss]' -> segments, e.g. "बेलुका सात बजे", "बेलुका साढे सात बजे", "बेलुका पौने आठ बजे", or for any
 * other minute "बेलुका सात बजेर बीस मिनेट".
 */
function timeSegments(timeStr) {
  const [hour24, minute] = timeStr.split(':').map(Number);
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const segments = [phrase(periodId(hour24))];

  if (minute === 0) return [...segments, number(hour12), phrase('oclock')];
  if (minute === 15) return [...segments, phrase('quarter_past'), number(hour12), phrase('oclock')];
  if (minute === 30) return [...segments, phrase('half_past'), number(hour12), phrase('oclock')];
  if (minute === 45) return [...segments, phrase('quarter_to'), number(hour12 === 12 ? 1 : hour12 + 1), phrase('oclock')];
  return [...segments, number(hour12), phrase('oclock_and'), number(minute), phrase('minute_word')];
}

const MS_PER_DAY = 86_400_000;
const utcDay = (dateStr) => Date.parse(`${dateStr}T12:00:00Z`);

/**
 * 'YYYY-MM-DD' -> "आज" / "भोलि" / a weekday for the next few days / otherwise "२० नोभेम्बर"-style
 * (Gregorian month names, not the Bikram Sambat calendar). `todayStr` is the restaurant's own today.
 */
function daySegments(dateStr, todayStr) {
  const diff = Math.round((utcDay(dateStr) - utcDay(todayStr)) / MS_PER_DAY);
  if (diff === 0) return [phrase('today')];
  if (diff === 1) return [phrase('tomorrow')];
  const date = new Date(utcDay(dateStr));
  if (diff >= 2 && diff <= 6) return [phrase(`day_${date.getUTCDay()}`)];
  return [number(date.getUTCDate()), phrase(`month_${date.getUTCMonth() + 1}`)];
}

/** The text a text-to-speech voice would read: the segments joined with spaces. */
const joinSegments = (segments) => segments.map((s) => s.text).join(' ');

module.exports = {
  NUMBER_WORDS,
  MAX_SPOKEN_NUMBER,
  PHRASES,
  phrase,
  number,
  text,
  name,
  periodId,
  timeSegments,
  daySegments,
  joinSegments,
  toDevanagariDigits,
};
