const express = require('express');
const controller = require('../controllers/customerController');
const { validate, validateQuery } = require('../middleware/validate');
const { validateUuidParam } = require('../middleware/validateParams');
const { requireStaffActor } = require('../middleware/requireStaffActor');
const { staffActionLimiter } = require('../middleware/rateLimiters');
const { listCustomersQuerySchema, updateCustomerSchema } = require('../validators/customerValidators');

// Mounted under /restaurants/:restaurantId/customers, behind authenticate + authorizeActor.
const router = express.Router({ mergeParams: true });

router.get('/', requireStaffActor, validateQuery(listCustomersQuerySchema), controller.listCustomers);
router.get('/:customerId', validateUuidParam('customerId'), requireStaffActor, controller.getCustomer);
router.patch(
  '/:customerId',
  validateUuidParam('customerId'),
  requireStaffActor,
  staffActionLimiter,
  validate(updateCustomerSchema),
  controller.updateCustomer
);

module.exports = router;
