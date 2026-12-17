const { buildDrafts, nextCallTime } = require('../../src/services/messageDraftService');

const restaurant = {
  name: 'Himalayan Bites',
  phone: '+977-1-4123456',
  address: 'Durbar Marg',
  timezone: 'Asia/Kathmandu',
  messageLanguage: 'en',
  messageShowTable: false,
  reminderLeadMinutes: 180,
};
const customer = { id: 'c1', name: 'Sharma', phone: '+9779800000001' };
const reservation = (date, time) => ({ id: 'r1', date, time, partySize: 4 });
const now = { date: '2026-11-18', time: '10:00:00' };

describe('buildDrafts', () => {
  test('a booking well ahead gets a confirmation now and a reminder before the booking', () => {
    const drafts = buildDrafts({ restaurant, customer, reservation: reservation('2026-11-20', '19:00:00'), now });
    expect(drafts.map((d) => d.kind)).toEqual(['CONFIRMATION', 'REMINDER']);
    expect(drafts[0].sendAt).toBe('2026-11-18 10:00:00');
    expect(drafts[1].sendAt).toBe('2026-11-20 16:00:00'); // 19:00 minus 180 minutes
    expect(drafts.every((d) => d.toPhone === '+9779800000001' && d.language === 'en')).toBe(true);
  });

  test('the lead time is per restaurant', () => {
    const drafts = buildDrafts({
      restaurant: { ...restaurant, reminderLeadMinutes: 60 },
      customer,
      reservation: reservation('2026-11-20', '19:00:00'),
      now,
    });
    expect(drafts[1].sendAt).toBe('2026-11-20 18:00:00');
  });

  test('a reminder that would fall after a late-evening booking is not needed: it rolls back across midnight correctly', () => {
    const drafts = buildDrafts({ restaurant, customer, reservation: reservation('2026-11-20', '01:00:00'), now });
    expect(drafts[1].sendAt).toBe('2026-11-19 22:00:00');
  });

  test('a booking made inside the reminder window gets only the confirmation', () => {
    const soon = buildDrafts({ restaurant, customer, reservation: reservation('2026-11-18', '12:00:00'), now });
    expect(soon.map((d) => d.kind)).toEqual(['CONFIRMATION']);
  });

  test('a reminder due exactly now is skipped rather than sent twice', () => {
    const edge = buildDrafts({ restaurant, customer, reservation: reservation('2026-11-18', '13:00:00'), now });
    expect(edge.map((d) => d.kind)).toEqual(['CONFIRMATION']);
    const justAfter = buildDrafts({ restaurant, customer, reservation: reservation('2026-11-18', '13:01:00'), now });
    expect(justAfter.map((d) => d.kind)).toEqual(['CONFIRMATION', 'REMINDER']);
  });

  test('uses the restaurant language and table setting', () => {
    const drafts = buildDrafts({
      restaurant: { ...restaurant, messageLanguage: 'ne', messageShowTable: true },
      customer,
      reservation: reservation('2026-11-20', '19:00:00'),
      tableLabels: ['T5'],
      now,
    });
    expect(drafts[0].language).toBe('ne');
    expect(drafts[0].body).toContain('टेबल T5');
  });

  test('a changed booking produces a "changed" confirmation', () => {
    const drafts = buildDrafts({ restaurant, customer, reservation: reservation('2026-11-20', '19:00:00'), updated: true, now });
    expect(drafts[0].body).toContain('has been changed');
  });
});

describe('confirmation calls', () => {
  // The shared fixture above is English; most call tests want the Nepali script.
  const callRestaurant = { ...restaurant, confirmationCallEnabled: true, messageLanguage: 'ne' };
  const channelOf = (drafts) => drafts.map((d) => `${d.kind}/${d.channel}`);

  test('there is no call unless the restaurant switched calls on', () => {
    const drafts = buildDrafts({ restaurant, customer, reservation: reservation('2026-11-20', '19:00:00'), now });
    expect(channelOf(drafts)).toEqual(['CONFIRMATION/SMS', 'REMINDER/SMS']);
  });

  test('with calls on, a booking gets a text, a call and a reminder text', () => {
    const drafts = buildDrafts({ restaurant: callRestaurant, customer, reservation: reservation('2026-11-20', '19:00:00'), now });
    expect(channelOf(drafts)).toEqual(['CONFIRMATION/SMS', 'CONFIRMATION/VOICE', 'REMINDER/SMS']);
    const call = drafts.find((d) => d.channel === 'VOICE');
    expect(call.sendAt).toBe('2026-11-18 10:00:00'); // 10:00 is inside the calling window
    expect(call.toPhone).toBe('+9779800000001');
    expect(call.segments.length).toBeGreaterThan(5);
    expect(call.body).toContain('Himalayan Bites');
    expect(call.body).not.toMatch(/[0-9]/);
  });

  test('the call is in the restaurant language and says "changed" for a changed booking', () => {
    const [, call] = buildDrafts({
      restaurant: { ...callRestaurant, messageLanguage: 'en' },
      customer,
      reservation: reservation('2026-11-20', '19:00:00'),
      updated: true,
      now,
    });
    expect(call.body).toContain('has been changed');
    expect(call.language).toBe('en');

    const [, nepali] = buildDrafts({ restaurant: callRestaurant, customer, reservation: reservation('2026-11-20', '19:00:00'), updated: true, now });
    expect(nepali.body).toContain('परिवर्तन गरिएको छ');
  });

  test('a call is never placed at night: it waits for the window to open', () => {
    const early = buildDrafts({ restaurant: callRestaurant, customer, reservation: reservation('2026-11-20', '19:00:00'), now: { date: '2026-11-18', time: '06:00:00' } });
    expect(early.find((d) => d.channel === 'VOICE').sendAt).toBe('2026-11-18 08:00:00');
    const late = buildDrafts({ restaurant: callRestaurant, customer, reservation: reservation('2026-11-20', '19:00:00'), now: { date: '2026-11-18', time: '21:00:00' } });
    expect(late.find((d) => d.channel === 'VOICE').sendAt).toBe('2026-11-19 08:00:00');
  });

  test('"today" and "tomorrow" in the script follow the day the call is placed, not the day it was booked', () => {
    // Booked at 21:00 for 19:00 the next day; the call goes out at 08:00 that same day, so it says "today".
    const [, call] = buildDrafts({
      restaurant: callRestaurant,
      customer,
      reservation: reservation('2026-11-19', '19:00:00'),
      now: { date: '2026-11-18', time: '21:00:00' },
    });
    expect(call.segments.some((s) => s.id === 'today')).toBe(true);
    expect(call.segments.some((s) => s.id === 'tomorrow')).toBe(false);
  });

  test('no call if the window would only open after the booking starts', () => {
    const tooLate = buildDrafts({
      restaurant: callRestaurant,
      customer,
      reservation: reservation('2026-11-19', '07:00:00'),
      now: { date: '2026-11-18', time: '21:30:00' },
    });
    expect(tooLate.some((d) => d.channel === 'VOICE')).toBe(false);
    expect(channelOf(tooLate)).toContain('CONFIRMATION/SMS');
  });

  test('nextCallTime respects the window edges', () => {
    expect(nextCallTime('2026-11-18 08:00:00')).toBe('2026-11-18 08:00:00');
    expect(nextCallTime('2026-11-18 07:59:59')).toBe('2026-11-18 08:00:00');
    expect(nextCallTime('2026-11-18 19:59:59')).toBe('2026-11-18 19:59:59');
    expect(nextCallTime('2026-11-18 20:00:00')).toBe('2026-11-19 08:00:00');
    expect(nextCallTime('2026-12-31 23:00:00')).toBe('2027-01-01 08:00:00');
  });
});
