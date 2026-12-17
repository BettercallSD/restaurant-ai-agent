const { z } = require('zod');
const { noNul, NUL_MESSAGE } = require('./common');

const listCustomersQuerySchema = z.object({
  q: z.string().trim().max(50).refine(noNul, NUL_MESSAGE).optional(),
  vip: z.enum(['true']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

// An empty string clears the note or the name; omitting a field leaves it alone.
const updateCustomerSchema = z
  .object({
    isVip: z.boolean().optional(),
    notes: z.string().trim().max(500, 'notes can be at most 500 characters').refine(noNul, NUL_MESSAGE).optional(),
    name: z.string().trim().max(80, 'name can be at most 80 characters').refine(noNul, NUL_MESSAGE).optional(),
  })
  .refine((body) => body.isVip !== undefined || body.notes !== undefined || body.name !== undefined, {
    message: 'send at least one of isVip, notes or name',
  });

module.exports = { listCustomersQuerySchema, updateCustomerSchema };
