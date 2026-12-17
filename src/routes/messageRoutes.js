const express = require('express');
const controller = require('../controllers/messageController');
const { validateQuery } = require('../middleware/validate');
const { requireStaffActor } = require('../middleware/requireStaffActor');
const { listMessagesQuerySchema, messageCountsQuerySchema } = require('../validators/messageValidators');

// Mounted under /restaurants/:restaurantId/messages, behind authenticate + authorizeActor (see
// restaurantRoutes.js), so the caller is already known to belong to this restaurant.
const router = express.Router({ mergeParams: true });

router.get('/', requireStaffActor, validateQuery(listMessagesQuerySchema), controller.listMessages);
router.get('/counts', requireStaffActor, validateQuery(messageCountsQuerySchema), controller.messageCounts);

module.exports = router;
