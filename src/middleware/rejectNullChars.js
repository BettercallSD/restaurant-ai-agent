const { validationError } = require('../errors/AppError');

/**
 * Postgres cannot store a NUL character (\u0000) in text, and a single one anywhere in a request
 * makes the query fail, which used to come back as a 500. Nobody types one on purpose, so any
 * request carrying one in its body or query string gets a clean 400 before it goes near the
 * database. Request bodies are capped at 32kb, so scanning them is cheap.
 */
function containsNul(value) {
  if (typeof value === 'string') return value.includes('\u0000');
  if (Array.isArray(value)) return value.some(containsNul);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, inner]) => key.includes('\u0000') || containsNul(inner));
  }
  return false;
}

function rejectNullChars(req, res, next) {
  if (containsNul(req.body) || containsNul(req.query) || containsNul(req.params)) {
    return next(validationError('Text must not contain a null character.'));
  }
  next();
}

module.exports = { rejectNullChars, containsNul };
