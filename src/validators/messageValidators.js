const { z } = require('zod');
const { dateStr } = require('./common');

// `date` filters on when a draft is due to go out (its send_at date), not on the booking date.
const listMessagesQuerySchema = z.object({
  status: z.enum(['READY', 'SENT', 'FAILED', 'SUPERSEDED']).optional(),
  date: dateStr.optional(),
});

module.exports = { listMessagesQuerySchema };
