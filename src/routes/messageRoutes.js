const express = require('express');
const controller = require('../controllers/messageController');
const { validate, validateQuery } = require('../middleware/validate');
const { validateUuidParam } = require('../middleware/validateParams');
const { requireStaffActor } = require('../middleware/requireStaffActor');
const { staffActionLimiter } = require('../middleware/rateLimiters');
const {
  listMessagesQuerySchema,
  messageCountsQuerySchema,
  quickNoticeSchema,
  markSentSchema,
} = require('../validators/messageValidators');

// Mounted under /restaurants/:restaurantId/messages, behind authenticate + authorizeActor (see
// restaurantRoutes.js), so the caller is already known to belong to this restaurant.
const router = express.Router({ mergeParams: true });

router.get('/', requireStaffActor, validateQuery(listMessagesQuerySchema), controller.listMessages);
router.get('/counts', requireStaffActor, validateQuery(messageCountsQuerySchema), controller.messageCounts);
router.post('/acknowledge-failed', requireStaffActor, staffActionLimiter, validateQuery(messageCountsQuerySchema), controller.acknowledgeFailed);

// Quick notices (staff only; an AI session never writes to a customer by itself).
router.post('/quick', requireStaffActor, staffActionLimiter, validate(quickNoticeSchema), controller.createQuickNotice);
router.post(
  '/:messageId/mark-sent',
  validateUuidParam('messageId'),
  requireStaffActor,
  staffActionLimiter,
  validate(markSentSchema),
  controller.markSent
);
router.post('/:messageId/discard', validateUuidParam('messageId'), requireStaffActor, staffActionLimiter, controller.discardNotice);

module.exports = router;
