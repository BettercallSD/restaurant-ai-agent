const { z } = require('zod');
const { dateStr } = require('./common');

const STATUSES = ['READY', 'SENDING', 'SENT', 'FAILED', 'SUPERSEDED'];

// `status` takes one status or a comma-separated list ("READY,SENDING"). `date` filters on when a
// draft is due to go out (its send_at date), not on the booking date.
const statusList = z
  .string()
  .transform((value) => value.split(',').map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(z.enum(STATUSES)).min(1).max(STATUSES.length));

const listMessagesQuerySchema = z.object({
  status: statusList.optional(),
  channel: z.enum(['SMS', 'VOICE']).optional(),
  date: dateStr.optional(),
});

const messageCountsQuerySchema = z.object({
  channel: z.enum(['SMS', 'VOICE']).optional(),
});

module.exports = { listMessagesQuerySchema, messageCountsQuerySchema };
