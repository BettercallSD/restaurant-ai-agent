/**
 * Turns whatever staff type into one stored form, "+977" plus the number, or returns null when it
 * can't be a real phone number. Pure: no database, no clock.
 *
 * Accepted (spaces, dashes, dots and brackets are ignored):
 *   9841234567        Nepal mobile, 10 digits starting with 9      -> +9779841234567
 *   01-4123456        Nepal landline with a leading 0 (7-9 digits) -> +97714123456
 *   977 984 1234567   977 + number                                -> +9779841234567
 *   00977...          international prefix 00                     -> +977...
 *   +977... / +44...  any full international number (8-15 digits)  -> kept as given
 *
 * The result is digits after a single "+", which is also what makes it safe inside an sms:, tel:
 * or wa.me link: nothing else can get through.
 */
function normalizePhone(input) {
  if (typeof input !== 'string') return null;
  const stripped = input.replace(/[\s\-.()]/g, '');
  if (!/^\+?\d+$/.test(stripped)) return null;

  let digits;
  if (stripped.startsWith('+')) {
    digits = stripped.slice(1);
  } else if (stripped.startsWith('00')) {
    digits = stripped.slice(2);
  } else if (stripped.startsWith('977') && stripped.length >= 11) {
    digits = stripped;
  } else if (/^9\d{9}$/.test(stripped)) {
    digits = `977${stripped}`;
  } else if (/^0\d{7,9}$/.test(stripped)) {
    digits = `977${stripped.slice(1)}`;
  } else {
    return null;
  }

  if (digits.startsWith('0') || digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

/** wa.me wants the number as digits only: no "+", no leading zeros, no dashes. */
const whatsappDigits = (phone) => phone.replace(/\D/g, '');

module.exports = { normalizePhone, whatsappDigits };
