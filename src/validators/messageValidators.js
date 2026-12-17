const { z } = require('zod');
const { dateStr, noNul, NUL_MESSAGE } = require('./common');
const { checkPhone } = require('../services/phoneNumber');
const { NOTICE_KINDS } = require('../services/messageTemplates');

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
  // 'true' lists only quick notices written by staff, 'false' only the automatic ones.
  manual: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});

const messageCountsQuerySchema = z.object({
  channel: z.enum(['SMS', 'VOICE']).optional(),
});

const quickNoticeSchema = z.object({
  phone: z
    .string()
    .trim()
    .min(1, 'phone is required')
    .max(30, 'phone is too long')
    .transform((value, ctx) => {
      const result = checkPhone(value);
      if (result.error) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
        return z.NEVER;
      }
      return result.phone;
    }),
  name: z.string().trim().max(60).refine(noNul, NUL_MESSAGE).optional(),
  kind: z.enum(NOTICE_KINDS),
  minutes: z.number().int().min(1, 'minutes must be at least 1').max(240, 'minutes cannot be more than 240'),
  amount: z.number().int().min(1, 'amount must be at least 1').max(10000000, 'amount is too large').optional(),
});

const markSentSchema = z.object({
  via: z.enum(['SMS', 'WHATSAPP', 'CALL', 'OTHER']),
});

module.exports = { listMessagesQuerySchema, messageCountsQuerySchema, quickNoticeSchema, markSentSchema };
