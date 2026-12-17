'use strict';

/**
 * What an automated confirmation CALL says for a table booking. Pure: no database, no clock (the
 * restaurant's "today" is passed in), no price (a table booking never mentions money), and no
 * keypad question: it only gives information.
 *
 * Returns the finished script as text (for a text-to-speech voice) and as ordered segments (for a
 * recorded-voice sender), see nepaliSpeech.js. Nepali is the main language; the English version is
 * a plain sentence for restaurants that ask for it.
 */

const { clean } = require('./messageTemplates');
const speech = require('./nepaliSpeech');

const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MS_PER_DAY = 86_400_000;
const utcDay = (dateStr) => Date.parse(`${dateStr}T12:00:00Z`);

function englishDay(dateStr, todayStr) {
  const diff = Math.round((utcDay(dateStr) - utcDay(todayStr)) / MS_PER_DAY);
  if (diff === 0) return 'today';
  if (diff === 1) return 'tomorrow';
  const date = new Date(utcDay(dateStr));
  if (diff >= 2 && diff <= 6) return WEEKDAYS_EN[date.getUTCDay()];
  return `${date.getUTCDate()} ${MONTHS_EN[date.getUTCMonth()]}`;
}

function englishTime(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const minutes = m === 0 ? '' : `:${String(m).padStart(2, '0')}`;
  return `${hour12}${minutes} ${h >= 12 ? 'PM' : 'AM'}`;
}

function nepaliScript({ restaurantName, date, time, partySize, updated, today }) {
  const segments = [
    speech.phrase('hello'),
    speech.name(restaurantName),
    speech.phrase('speaking_from'),
    speech.phrase(updated ? 'booking_changed' : 'booking_confirmed'),
    ...speech.daySegments(date, today),
    ...speech.timeSegments(time),
    speech.number(partySize),
    speech.phrase('for_people'),
    speech.phrase('thanks'),
  ];
  return { text: speech.joinSegments(segments), segments };
}

function englishScript({ restaurantName, date, time, partySize, updated, today }) {
  const guests = `${partySize} ${partySize === 1 ? 'guest' : 'guests'}`;
  const state = updated ? 'has been changed' : 'is confirmed';
  const sentence = `Hello. This is ${restaurantName}. Your table booking ${state}: ${englishDay(date, today)} at ${englishTime(time)}, for ${guests}. Thank you.`;
  return { text: sentence, segments: [speech.text(sentence)] };
}

/**
 * @param {object} input
 * @param {'en'|'ne'} input.language
 * @param {string} input.restaurantName
 * @param {string} input.date 'YYYY-MM-DD' of the booking
 * @param {string} input.time 'HH:mm[:ss]' of the booking
 * @param {number} input.partySize
 * @param {boolean} [input.updated] the booking was changed, not newly made
 * @param {string} input.today the restaurant's own 'YYYY-MM-DD' today
 * @returns {{ text: string, segments: object[] }}
 */
function renderVoice(input) {
  const prepared = { ...input, restaurantName: clean(input.restaurantName, 60) };
  if (input.language === 'ne') return nepaliScript(prepared);
  if (input.language === 'en') return englishScript(prepared);
  throw new Error(`Unsupported voice language: ${input.language}`);
}

module.exports = { renderVoice };
