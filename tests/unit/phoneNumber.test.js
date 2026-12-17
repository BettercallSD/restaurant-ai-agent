const { normalizePhone, whatsappDigits } = require('../../src/services/phoneNumber');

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
  ])('%s -> %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  test.each([
    '', '   ', '12345', 'abc', '98412', '984123456789012345', '+0123456789', '+977', '++9779841234567',
    '9841234567; DROP TABLE', 'javascript:alert(1)', '+97798412<script>',
  ])('rejects %p', (input) => {
    expect(normalizePhone(input)).toBeNull();
  });

  test('rejects anything that is not a string', () => {
    expect(normalizePhone(9841234567)).toBeNull();
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });

  test('whatsapp wants digits only', () => {
    expect(whatsappDigits('+9779841234567')).toBe('9779841234567');
  });
});
