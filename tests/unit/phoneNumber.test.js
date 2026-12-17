const { checkPhone, normalizePhone, whatsappDigits } = require('../../src/services/phoneNumber');

describe('normalizePhone', () => {
  test.each([
    ['9841234567', '+9779841234567'],
    ['984-123 4567', '+9779841234567'],
    ['(984) 123.4567', '+9779841234567'],
    ['+977 9841234567', '+9779841234567'],
    ['9779841234567', '+9779841234567'],
    ['009779841234567', '+9779841234567'],
    ['01-4123456', '+97714123456'],
    ['061520000', '+97761520000'],
    ['+44 7700 900123', '+447700900123'],
    ['+977 01 4123456', '+97714123456'],
    ['+977-984-123-4567', '+9779841234567'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  test.each([
    '', '   ', '12345', 'abc', '98412', '984123456789012345', '+0123456789', '+977', '++9779841234567',
    '9841234567; DROP TABLE', 'javascript:alert(1)', '+97798412<script>',
    '98412345678', '09841234567', '984123456789', '12345678901',
    '+97798412345678', '+977984123456', '+9771234', '+977 1234567',
  ])('rejects %p', (input) => {
    expect(normalizePhone(input)).toBeNull();
  });

  test('rejects anything that is not a string', () => {
    expect(normalizePhone(9841234567)).toBeNull();
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });

  describe('without a country code the number may not pass 10 digits', () => {
    test('10 digits is the most', () => {
      expect(checkPhone('9841234567').phone).toBe('+9779841234567');
      expect(checkPhone('0141234567').phone).toBe('+977141234567');
    });
    test.each(['98412345678', '09841234567', '984123456789', '1234567890123'])('%s is refused and the message says why', (input) => {
      const { phone, error } = checkPhone(input);
      expect(phone).toBeUndefined();
      expect(error).toMatch(/at most 10 digits/);
      expect(error).toContain('+977');
      expect(error).toContain(`${input.length} digits`);
    });
    test('the same digits are fine once the country code is written', () => {
      expect(checkPhone('+977 9841234567').phone).toBe('+9779841234567');
      expect(checkPhone('9779841234567').phone).toBe('+9779841234567');
      expect(checkPhone('00977 9841234567').phone).toBe('+9779841234567');
    });
    test('a short mobile is told how many digits it needs', () => {
      expect(checkPhone('98412345').error).toMatch(/10 digits.*This has 8/);
    });
    test('after +977 the length is checked too', () => {
      expect(checkPhone('+97798412345678').error).toMatch(/After \+977.*This has 11/);
      expect(checkPhone('+977984123456').error).toMatch(/This has 9/);
    });
  });

  test('every refusal carries a message, never throws', () => {
    for (const input of ['', 'abc', '98412345678', '+', '+977', '1234', null, 5, {}, undefined]) {
      expect(() => checkPhone(input)).not.toThrow();
      expect(typeof checkPhone(input).error).toBe('string');
    }
  });

  test('whatsapp wants digits only', () => {
    expect(whatsappDigits('+9779841234567')).toBe('9779841234567');
  });
});
