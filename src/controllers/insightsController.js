const insightsService = require('../services/insightsService');
const { asyncHandler } = require('../middleware/asyncHandler');

// Staff only (see insightsRoutes.js): it aggregates every guest's bookings and messages.
const getInsights = asyncHandler(async (req, res) => {
  const insights = await insightsService.getInsights(req.restaurant, req.query.days);
  res.json({ success: true, insights });
});

module.exports = { getInsights };
