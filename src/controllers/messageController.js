const messageDraftRepository = require('../repositories/messageDraftRepository');
const quickNoticeService = require('../services/quickNoticeService');
const { asyncHandler } = require('../middleware/asyncHandler');

// Staff-only outbox view of the confirmation / reminder drafts. Bodies include the guest's name
// and phone number, so this stays behind staff auth (see messageRoutes.js) and is never exposed
// to the AI tool layer.
const listMessages = asyncHandler(async (req, res) => {
  const messages = await messageDraftRepository.listForRestaurant(req.restaurant.id, {
    statuses: req.query.status,
    channel: req.query.channel,
    date: req.query.date,
    manual: req.query.manual,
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

// A quick notice is written by staff and sent by hand from the restaurant's own phone: the server
// stores the wording and who was contacted, and never sends anything itself.
const createQuickNotice = asyncHandler(async (req, res) => {
  const message = await quickNoticeService.createNotice(req.restaurant, req.actor, req.body);
  res.status(201).json({ success: true, message });
});

const markSent = asyncHandler(async (req, res) => {
  const message = await quickNoticeService.markSent(req.restaurant, req.params.messageId, req.body.via, req.actor);
  res.json({ success: true, message });
});

const discardNotice = asyncHandler(async (req, res) => {
  const message = await quickNoticeService.discard(req.restaurant, req.params.messageId, req.actor);
  res.json({ success: true, message });
});

module.exports = { listMessages, messageCounts, acknowledgeFailed, createQuickNotice, markSent, discardNotice };
