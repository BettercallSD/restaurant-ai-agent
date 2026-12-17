const speech = require('../../src/services/nepaliSpeech');

const ids = (segments) => segments.map((s) => s.id ?? s.type);

describe('number words', () => {
  test('0 to 59 each have their own non-empty, distinct word', () => {
    expect(speech.NUMBER_WORDS).toHaveLength(60);
    expect(speech.NUMBER_WORDS.every((w) => typeof w === 'string' && w.length > 0)).toBe(true);
    expect(new Set(speech.NUMBER_WORDS).size).toBe(60);
  });

  test('a number is one clip, named by its value', () => {
    expect(speech.number(7)).toEqual({ type: 'number', id: 'num_7', value: 7, text: 'सात' });
    expect(speech.number(0).id).toBe('num_0');
    expect(speech.number(59).id).toBe('num_59');
  });

  test('a number beyond what a booking call needs falls back to Devanagari digits', () => {
    expect(speech.number(60)).toEqual({ type: 'text', text: '६०' });
    expect(speech.number(125).text).toBe('१२५');
    expect(speech.number(-1).type).toBe('text');
  });
});

describe('part of the day', () => {
  test.each([
    [3, 'period_night'], [4, 'period_morning'], [10, 'period_morning'], [11, 'period_day'], [15, 'period_day'],
    [16, 'period_evening'], [19, 'period_evening'], [20, 'period_night'], [23, 'period_night'], [0, 'period_night'],
  ])('hour %i is %s', (hour, expected) => {
    expect(speech.periodId(hour)).toBe(expected);
  });
});

describe('clock times', () => {
  test('on the hour', () => {
    expect(ids(speech.timeSegments('19:00'))).toEqual(['period_evening', 'num_7', 'oclock']);
    expect(speech.joinSegments(speech.timeSegments('19:00'))).toBe('बेलुका सात बजे');
  });

  test('quarter past, half past and quarter to', () => {
    expect(ids(speech.timeSegments('19:15'))).toEqual(['period_evening', 'quarter_past', 'num_7', 'oclock']);
    expect(ids(speech.timeSegments('19:30'))).toEqual(['period_evening', 'half_past', 'num_7', 'oclock']);
    expect(ids(speech.timeSegments('19:45'))).toEqual(['period_evening', 'quarter_to', 'num_8', 'oclock']);
  });

  test('quarter to wraps from twelve to one', () => {
    expect(ids(speech.timeSegments('11:45'))).toEqual(['period_day', 'quarter_to', 'num_12', 'oclock']);
    expect(ids(speech.timeSegments('12:45'))).toEqual(['period_day', 'quarter_to', 'num_1', 'oclock']);
  });

  test('any other minute is said as hours and minutes', () => {
    expect(ids(speech.timeSegments('19:20'))).toEqual(['period_evening', 'num_7', 'oclock_and', 'num_20', 'minute_word']);
    expect(speech.timeSegments('19:05:00').find((s) => s.id === 'num_5')).toBeTruthy();
  });

  test('midnight and noon use twelve', () => {
    expect(ids(speech.timeSegments('00:00'))).toEqual(['period_night', 'num_12', 'oclock']);
    expect(ids(speech.timeSegments('12:00'))).toEqual(['period_day', 'num_12', 'oclock']);
  });
});

describe('days', () => {
  const today = '2026-11-18'; // a Wednesday

  test('today, tomorrow, then a weekday for the next few days', () => {
    expect(ids(speech.daySegments('2026-11-18', today))).toEqual(['today']);
    expect(ids(speech.daySegments('2026-11-19', today))).toEqual(['tomorrow']);
    expect(ids(speech.daySegments('2026-11-20', today))).toEqual(['day_5']); // Friday
    expect(ids(speech.daySegments('2026-11-24', today))).toEqual(['day_2']); // Tuesday, 6 days ahead
  });

  test('a week or more ahead is said as a day number and a month', () => {
    expect(ids(speech.daySegments('2026-11-25', today))).toEqual(['num_25', 'month_11']);
    expect(ids(speech.daySegments('2027-01-02', '2026-12-20'))).toEqual(['num_2', 'month_1']);
  });

  test('rolls over month and year ends', () => {
    expect(ids(speech.daySegments('2027-01-01', '2026-12-31'))).toEqual(['tomorrow']);
    expect(ids(speech.daySegments('2026-03-01', '2026-02-27'))).toEqual(['day_0']); // 2 days later, a Sunday
  });
});

describe('the phrase list', () => {
  test('every phrase has text, and asking for an unknown one is an error', () => {
    expect(Object.values(speech.PHRASES).every((t) => t.length > 0)).toBe(true);
    expect(() => speech.phrase('nonsense')).toThrow(/Unknown spoken phrase/);
  });
});
