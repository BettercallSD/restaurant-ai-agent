const express = require('express');
const { z } = require('zod');
const controller = require('../controllers/insightsController');
const { validateQuery } = require('../middleware/validate');
const { requireStaffActor } = require('../middleware/requireStaffActor');

const insightsQuerySchema = z.object({
  days: z.enum(['1', '7', '30']).default('7').transform(Number),
});

// Mounted under /restaurants/:restaurantId/insights, behind authenticate + authorizeActor.
const router = express.Router({ mergeParams: true });
router.get('/', requireStaffActor, validateQuery(insightsQuerySchema), controller.getInsights);

module.exports = router;
