const express = require('express');
const { z } = require('zod');
const { noNul, NUL_MESSAGE } = require('../validators/common');
const searchRepository = require('../repositories/searchRepository');
const { asyncHandler } = require('../middleware/asyncHandler');
const { validateQuery } = require('../middleware/validate');
const { requireStaffActor } = require('../middleware/requireStaffActor');
const { searchLimiter } = require('../middleware/rateLimiters');

// "#12" means order number 12 and nothing else. Plain digits such as "12" are both: order number 12
// and any name or phone number containing 12. Any other text of 2+ characters searches names,
// phone numbers, booking notes and menu items. Bounded so a huge string never reaches the database.
const searchQuerySchema = z
  .object({ q: z.string().trim().min(1, 'type something to search for').max(50).refine(noNul, NUL_MESSAGE) })
  .transform(({ q }, ctx) => {
    const hashOrder = /^#(\d{1,6})$/.exec(q);
    if (hashOrder) return { q, text: null, orderNumber: Number(hashOrder[1]) };
    const plainNumber = /^\d{1,6}$/.exec(q);
    const orderNumber = plainNumber ? Number(q) : null;
    if (!orderNumber && q.length < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'type at least 2 characters' });
      return z.NEVER;
    }
    return { q, text: q.length >= 2 ? q.replace(/^#/, '') : null, orderNumber };
  });

// Mounted under /restaurants/:restaurantId/search, behind authenticate + authorizeActor. Staff only:
// it returns guests' names and phone numbers.
const router = express.Router({ mergeParams: true });
router.get(
  '/',
  requireStaffActor,
  searchLimiter,
  validateQuery(searchQuerySchema),
  asyncHandler(async (req, res) => {
    const results = await searchRepository.search(req.restaurant.id, { text: req.query.text, orderNumber: req.query.orderNumber });
    res.json({ success: true, ...results });
  })
);

module.exports = router;
