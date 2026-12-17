/**
 * Turns whatever staff type into one stored form, "+977" plus the number, or says what is wrong.
 * Pure: no database, no clock.
 *
 * Without a country code a number is a Nepal number and may NOT be longer than 10 digits:
 *   9841234567        mobile: exactly 10 digits, starting with 9   -> +9779841234567
 *   01-4123456        landline: a leading 0, then 7 to 9 digits    -> +97714123456
 * With a country code (a "+", a "00", or "977" in front of a longer number):
 *   +977 9841234567   after 977: 10 digits (mobile) or 8 (landline) -> kept
 *   +977 01 4123456   a 0 after 977 is dropped                      -> +97714123456
 *   +44 7700 900123   any other country: 8 to 15 digits, not starting with 0 -> kept
 * Spaces, dashes, dots and brackets are ignored. The result is digits after a single "+", which
 * is also what makes it safe inside an sms:, tel: or wa.me link: nothing else gets through.
 *
 * Keep public/dashboard/dashboard.js (`phoneProblem`) in step with these rules: it runs the same
 * checks in the browser so staff see the problem before anything is sent.
 */

const MOBILE = /^9\d{9}$/;
const LANDLINE_NATIONAL = /^[1-9]\d{7}$/;

const fail = (error) => ({ error });

function checkPhone(input) {
  if (typeof input !== 'string') return fail('Enter the phone number as text.');
  const stripped = input.replace(/[\s\-.()]/g, '');
  if (!stripped) return fail("Enter the customer's phone number.");
  if (!/^\+?\d+$/.test(stripped)) {
    return fail('Use digits only: enter a Nepal number like 9841234567, or a full number starting with +.');
  }

  let digits;
  if (stripped.startsWith('+')) {
    digits = stripped.slice(1);
  } else if (stripped.startsWith('00')) {
    digits = stripped.slice(2);
  } else if (stripped.startsWith('977') && stripped.length > 10) {
    digits = stripped;
  } else {
    // No country code: a Nepal number, at most 10 digits.
    const n = stripped.length;
    if (n > 10) {
      return fail(
        `That is ${n} digits. Without +977 a Nepal number has at most 10 digits (like 9841234567). If it includes the country code, start it with +977.`
      );
    }
    if (stripped.startsWith('9')) {
      if (!MOBILE.test(stripped)) return fail(`A Nepal mobile number has 10 digits (like 9841234567). This has ${n}.`);
      return { phone: `+977${stripped}` };
    }
    if (stripped.startsWith('0')) {
      if (!/^0\d{7,9}$/.test(stripped)) return fail('A landline starts with 0 and has 8 to 10 digits in all (like 01-4123456).');
      return { phone: `+977${stripped.slice(1)}` };
    }
    return fail('A Nepal number starts with 9 (mobile) or 0 (landline). For another country, start with + and the country code.');
  }

  if (digits.startsWith('977')) {
    let national = digits.slice(3);
    if (national.startsWith('0')) national = national.slice(1);
    if (!MOBILE.test(national) && !LANDLINE_NATIONAL.test(national)) {
      return fail(`After +977 a Nepal number has 10 digits (mobile) or 8 (landline, without the 0). This has ${national.length}.`);
    }
    return { phone: `+977${national}` };
  }
  if (digits.startsWith('0') || digits.length < 8 || digits.length > 15) {
    return fail('A full international number has 8 to 15 digits after the +, and does not start with 0.');
  }
  return { phone: `+${digits}` };
}

/** The stored number, or null when it can't be a real phone number. */
function normalizePhone(input) {
  return checkPhone(input).phone ?? null;
}

/** wa.me wants the number as digits only: no "+", no leading zeros, no dashes. */
const whatsappDigits = (phone) => phone.replace(/\D/g, '');

module.exports = { checkPhone, normalizePhone, whatsappDigits };
