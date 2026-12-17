const { renderVoice } = require('../../src/services/voiceTemplates');
const speech = require('../../src/services/nepaliSpeech');

const base = {
  language: 'ne',
  restaurantName: 'Himalayan Bites',
  date: '2026-11-19', // tomorrow
  time: '19:30:00',
  partySize: 4,
  today: '2026-11-18',
};

describe('Nepali table-booking call', () => {
  test('is built from the expected clips, in order', () => {
    const { segments } = renderVoice(base);
    expect(segments.map((s) => s.id ?? s.type)).toEqual([
      'hello', 'name', 'speaking_from', 'booking_confirmed',
      'tomorrow', 'period_evening', 'half_past', 'num_7', 'oclock',
      'num_4', 'for_people', 'thanks',
    ]);
    expect(segments.find((s) => s.type === 'name').text).toBe('Himalayan Bites');
  });

  test('the text is the clips joined, and reads as a sentence', () => {
    const { text, segments } = renderVoice(base);
    expect(text).toBe(speech.joinSegments(segments));
    expect(text).toBe('नमस्ते। Himalayan Bites बाट बोल्दैछौं। तपाईंको टेबल बुकिङ पक्का भएको छ: भोलि बेलुका साढे सात बजे चार जनाको लागि। धन्यवाद।');
  });

  test('numbers are spoken as words: no digits and no price anywhere', () => {
    const { text } = renderVoice(base);
    expect(text).not.toMatch(/[0-9०-९]/);
    expect(text).not.toMatch(/रु|Rs|रुपैयाँ|price|मूल्य/i);
  });

  test('a changed booking says it was changed', () => {
    const { text, segments } = renderVoice({ ...base, updated: true });
    expect(segments.some((s) => s.id === 'booking_changed')).toBe(true);
    expect(text).toContain('परिवर्तन गरिएको छ');
    expect(text).not.toContain('पक्का भएको छ');
  });

  test('a single guest and a larger party use their own number clip', () => {
    expect(renderVoice({ ...base, partySize: 1 }).segments.some((s) => s.id === 'num_1')).toBe(true);
    expect(renderVoice({ ...base, partySize: 50 }).segments.some((s) => s.id === 'num_50')).toBe(true);
  });

  test('a restaurant name cannot inject lines or grow without limit', () => {
    const { text, segments } = renderVoice({ ...base, restaurantName: `Evil\nName ${'x'.repeat(200)}` });
    expect(text).not.toContain('\n');
    expect(segments.find((s) => s.type === 'name').text.length).toBeLessThanOrEqual(60);
  });

  test('every clip any booking could need is on the recording list', () => {
    const clipIds = new Set();
    for (const hour of [0, 3, 4, 9, 10, 11, 12, 13, 15, 16, 19, 20, 23]) {
      for (const minute of ['00', '05', '15', '30', '45', '59']) {
        for (const date of ['2026-11-18', '2026-11-19', '2026-11-22', '2026-12-02', '2027-01-31']) {
          for (const partySize of [1, 2, 12, 50]) {
            for (const updated of [false, true]) {
              const { segments } = renderVoice({ ...base, date, time: `${String(hour).padStart(2, '0')}:${minute}`, partySize, updated });
              segments.forEach((s) => {
                if (s.type === 'phrase') expect(speech.PHRASES[s.id]).toBe(s.text);
                if (s.type === 'number') expect(speech.NUMBER_WORDS[s.value]).toBe(s.text);
                expect(['phrase', 'number', 'name']).toContain(s.type);
                clipIds.add(s.id ?? s.type);
              });
            }
          }
        }
      }
    }
    expect(clipIds.size).toBeGreaterThan(30);
  });
});

describe('English table-booking call', () => {
  const en = { ...base, language: 'en' };

  test('is a plain sentence with no price', () => {
    const { text, segments } = renderVoice(en);
    expect(text).toBe('Hello. This is Himalayan Bites. Your table booking is confirmed: tomorrow at 7:30 PM, for 4 guests. Thank you.');
    expect(segments).toEqual([{ type: 'text', text }]);
    expect(text).not.toMatch(/Rs|price|\$/);
  });

  test('uses a weekday, a date, "today" and a singular guest', () => {
    expect(renderVoice({ ...en, date: '2026-11-20' }).text).toContain('Friday at');
    expect(renderVoice({ ...en, date: '2026-11-25' }).text).toContain('25 November at');
    expect(renderVoice({ ...en, date: '2026-11-18', time: '12:00' }).text).toContain('today at 12 PM');
    expect(renderVoice({ ...en, partySize: 1 }).text).toContain('for 1 guest.');
  });

  test('a changed booking says so', () => {
    expect(renderVoice({ ...en, updated: true }).text).toContain('has been changed');
  });
});

test('an unsupported language is an error, not a silent blank call', () => {
  expect(() => renderVoice({ ...base, language: 'fr' })).toThrow(/Unsupported voice language/);
});
