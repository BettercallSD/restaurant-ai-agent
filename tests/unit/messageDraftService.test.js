const { buildDrafts } = require('../../src/services/messageDraftService');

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
