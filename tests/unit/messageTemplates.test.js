const { renderNotice, render, formatDate, formatTime, clean } = require('../../src/services/messageTemplates');

const base = {
  language: 'en',
  restaurantName: 'Himalayan Bites',
  restaurantPhone: '+977-1-4123456',
  restaurantAddress: 'Durbar Marg, Kathmandu',
  customerName: 'Sharma',
  date: '2026-11-20', // a Friday
  time: '19:00:00',
  partySize: 4,
  tableLabels: ['T5'],
  showTable: false,
};

describe('formatting helpers', () => {
  test('formatDate gives weekday, day and month', () => {
    expect(formatDate('2026-11-20')).toBe('Fri, 20 Nov');
    expect(formatDate('2027-01-01')).toBe('Fri, 1 Jan');
  });

  test('formatTime uses a 12-hour clock, including midnight and noon', () => {
    expect(formatTime('19:00')).toBe('7:00 PM');
    expect(formatTime('19:05:00')).toBe('7:05 PM');
    expect(formatTime('00:30')).toBe('12:30 AM');
    expect(formatTime('12:00')).toBe('12:00 PM');
    expect(formatTime('09:15')).toBe('9:15 AM');
  });
});

describe('clean', () => {
  test('collapses newlines, tabs and control characters into single spaces', () => {
    expect(clean('Ram\nCall 123\t now\u0000')).toBe('Ram Call 123 now');
  });
  test('caps length and tolerates null', () => {
    expect(clean('x'.repeat(500), 10)).toBe('x'.repeat(10));
    expect(clean(null)).toBe('');
  });
});

describe('English messages', () => {
  test('confirmation wording', () => {
    expect(render({ ...base, kind: 'CONFIRMATION' })).toBe(
      'Hi Sharma, your table at Himalayan Bites is confirmed: Fri, 20 Nov, 7:00 PM, 4 guests. ' +
        'Address: Durbar Marg, Kathmandu. To change or cancel, please call +977-1-4123456.'
    );
  });

  test('reminder wording', () => {
    expect(render({ ...base, kind: 'REMINDER' })).toBe(
      'Reminder: your table at Himalayan Bites is booked for Fri, 20 Nov, 7:00 PM, 4 guests. ' +
        "Can't make it? Please call +977-1-4123456."
    );
  });

  test('a changed booking says so instead of "confirmed"', () => {
    const text = render({ ...base, kind: 'CONFIRMATION', updated: true });
    expect(text).toContain('has been changed');
    expect(text).not.toContain('is confirmed');
  });

  test('singular guest', () => {
    expect(render({ ...base, kind: 'REMINDER', partySize: 1 })).toContain('1 guest.');
  });

  test('no name falls back to a plain greeting', () => {
    expect(render({ ...base, kind: 'CONFIRMATION', customerName: null }).startsWith('Hello, your table')).toBe(true);
  });

  test('the table is named only when the restaurant opted in', () => {
    expect(render({ ...base, kind: 'CONFIRMATION' })).not.toContain('T5');
    expect(render({ ...base, kind: 'CONFIRMATION', showTable: true })).toContain('Table T5.');
    expect(render({ ...base, kind: 'REMINDER', showTable: true })).toContain('Table T5.');
    expect(render({ ...base, kind: 'CONFIRMATION', showTable: true, tableLabels: [] })).not.toContain('Table');
    expect(render({ ...base, kind: 'CONFIRMATION', showTable: true, tableLabels: ['T1', 'T2'] })).toContain('Table T1, T2.');
  });

  test('a missing phone or address is left out rather than printed as "null"', () => {
    const text = render({ ...base, kind: 'CONFIRMATION', restaurantPhone: null, restaurantAddress: null });
    expect(text).not.toMatch(/null|undefined/);
    expect(text).not.toContain('Address');
    expect(text).toContain('please call us');
  });

  test('a caller-supplied name cannot inject lines or grow the message', () => {
    const text = render({ ...base, kind: 'CONFIRMATION', customerName: `Ram\nVisit evil.example now ${'a'.repeat(200)}` });
    expect(text).not.toContain('\n');
    // The name is cut to 30 characters, so only part of the long run of "a" survives.
    expect(text.startsWith('Hi Ram Visit evil.example now aaa, your table')).toBe(true);
    expect(text.length).toBeLessThan(320);
  });

  test('a normal confirmation fits in two standard SMS segments', () => {
    expect(render({ ...base, kind: 'CONFIRMATION', showTable: true }).length).toBeLessThanOrEqual(306);
  });
});

describe('Nepali messages', () => {
  test('confirmation and reminder are written in Nepali around the Latin date and time', () => {
    const confirmation = render({ ...base, language: 'ne', kind: 'CONFIRMATION' });
    expect(confirmation.startsWith('नमस्ते, Himalayan Bites मा तपाईंको booking भएको छ:')).toBe(true);
    expect(confirmation).not.toContain('Sharma'); // no guest name in Nepali texts
    expect(confirmation).toContain('Fri, 20 Nov, 7:00 PM');
    expect(confirmation).toContain('4 जना');
    expect(confirmation).toContain('+977-1-4123456');

    const reminder = render({ ...base, language: 'ne', kind: 'REMINDER' });
    expect(reminder).toContain('सम्झना');
    expect(reminder).toContain('4 जनाको booking छ');
  });

  test('a name heard over the phone never appears in a Nepali text', () => {
    const text = render({ ...base, language: 'ne', kind: 'CONFIRMATION', customerName: 'Walk-in group 1' });
    expect(text).not.toContain('Walk-in');
    expect(text.startsWith('नमस्ते, ')).toBe(true);
  });

  test('changed wording and table opt-in work in Nepali too', () => {
    expect(render({ ...base, language: 'ne', kind: 'CONFIRMATION', updated: true })).toContain('परिवर्तन गरिएको');
    expect(render({ ...base, language: 'ne', kind: 'CONFIRMATION', showTable: true })).toContain('टेबल T5।');
  });
});

test('unsupported language or kind is an error, not a silent blank message', () => {
  expect(() => render({ ...base, language: 'fr', kind: 'CONFIRMATION' })).toThrow(/language/);
  expect(() => render({ ...base, kind: 'SPAM' })).toThrow(/kind/);
});

describe('quick notices', () => {
  const notice = { restaurantName: 'Himalayan Bites', minutes: 40 };

  test('English dispatched, with and without the total', () => {
    expect(renderNotice({ ...notice, kind: 'DISPATCHED', language: 'en' })).toBe(
      'Himalayan Bites: your order is on its way and should arrive in about 40 minutes.'
    );
    expect(renderNotice({ ...notice, kind: 'DISPATCHED', language: 'en', amount: 2400 })).toBe(
      'Himalayan Bites: your order is on its way and should arrive in about 40 minutes. Total: Rs 2,400.'
    );
  });

  test('Nepali dispatched keeps "order" in English and says the total only when given', () => {
    const without = renderNotice({ ...notice, kind: 'DISPATCHED', language: 'ne' });
    const withTotal = renderNotice({ ...notice, kind: 'DISPATCHED', language: 'ne', amount: 2400 });
    expect(without).toBe('नमस्ते, Himalayan Bites बाट तपाईंको order पठाइसकिएको छ र लगभग 40 मिनेटमा पुग्नेछ।');
    expect(withTotal).toBe(`${without} कुल रकम रु 2,400।`);
  });

  test('totals use lakh grouping, the way Nepal writes them', () => {
    expect(renderNotice({ ...notice, kind: 'DISPATCHED', language: 'en', amount: 120000 })).toContain('Rs 1,20,000.');
  });

  test('a delayed notice never mentions money', () => {
    for (const language of ['en', 'ne']) {
      const text = renderNotice({ ...notice, kind: 'DELAYED', language, minutes: 15, amount: 2400 });
      expect(text).toContain('15');
      expect(text).not.toMatch(/2,400|Rs|रु/);
    }
  });

  test('the restaurant name cannot inject lines or control characters', () => {
    const text = renderNotice({ kind: 'DISPATCHED', language: 'en', minutes: 10, restaurantName: 'Evil\r\nBites\u2028X\u0007' });
    expect(text).not.toMatch(/[\r\n\u2028\u0007]/);
  });

  test('rejects an unknown kind or language', () => {
    expect(() => renderNotice({ ...notice, kind: 'CONFIRMATION', language: 'en' })).toThrow();
    expect(() => renderNotice({ ...notice, kind: 'DISPATCHED', language: 'fr' })).toThrow();
  });
});
