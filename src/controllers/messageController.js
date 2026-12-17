const messageDraftRepository = require('../repositories/messageDraftRepository');
const { asyncHandler } = require('../middleware/asyncHandler');

// Staff-only outbox view of the confirmation / reminder drafts. Bodies include the guest's name
// and phone number, so this stays behind staff auth (see messageRoutes.js) and is never exposed
// to the AI tool layer.
const listMessages = asyncHandler(async (req, res) => {
  const messages = await messageDraftRepository.listForRestaurant(req.restaurant.id, {
    statuses: req.query.status,
    channel: req.query.channel,
    date: req.query.date,
  });
  res.json({ success: true, messages });
});

const messageCounts = asyncHandler(async (req, res) => {
  const { counts, unseenFailed } = await messageDraftRepository.countByStatus(req.restaurant.id, { channel: req.query.channel });
  res.json({ success: true, counts, unseenFailed });
});

// Staff opened the Failed list: the red number on the Messages tab clears for everyone.
const acknowledgeFailed = asyncHandler(async (req, res) => {
  const acknowledged = await messageDraftRepository.acknowledgeFailed(req.restaurant.id, { channel: req.query.channel });
  res.json({ success: true, acknowledged });
});

module.exports = { listMessages, messageCounts, acknowledgeFailed };
