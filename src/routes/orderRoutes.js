const express = require('express');
const controller = require('../controllers/orderController');
const { validate, validateQuery } = require('../middleware/validate');
const { validateUuidParam } = require('../middleware/validateParams');
const { requireStaffActor } = require('../middleware/requireStaffActor');
const { createOrderSchema, modifyOrderSchema, orderStatusSchema } = require('../validators/orderValidators');
const { dashboardListQuerySchema } = require('../validators/restaurantValidators');
const { mutationLimiter, staffActionLimiter } = require('../middleware/rateLimiters');

const router = express.Router({ mergeParams: true });

router.get('/', requireStaffActor, validateQuery(dashboardListQuerySchema), controller.listOrders);
router.post('/', mutationLimiter, validate(createOrderSchema), controller.createOrder);
router.get('/:orderId', validateUuidParam('orderId'), controller.getOrder);
router.patch(
  '/:orderId',
  validateUuidParam('orderId'),
  mutationLimiter,
  validate(modifyOrderSchema),
  controller.modifyOrder
);
// Kitchen flow (accept, start cooking, complete): staff only, an AI session never moves an order
// along on its own.
router.post(
  '/:orderId/status',
  validateUuidParam('orderId'),
  requireStaffActor,
  staffActionLimiter,
  validate(orderStatusSchema),
  controller.updateOrderStatus
);
router.post('/:orderId/cancel', validateUuidParam('orderId'), mutationLimiter, controller.cancelOrder);

module.exports = router;
