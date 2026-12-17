const { withTransaction } = require('../db/pool');
const customerRepository = require('../repositories/customerRepository');
const messageDraftRepository = require('../repositories/messageDraftRepository');
const auditLogRepository = require('../repositories/auditLogRepository');
const { renderNotice } = require('./messageTemplates');
const { nowInTimezone } = require('./openingHoursService');
const { notFound, conflict } = require('../errors/AppError');

/**
 * Quick notices: staff type a phone number and "about 40 minutes", we write the message, and they
 * send it by hand from the restaurant's own phone (an SMS, WhatsApp or call link in the
 * dashboard). Nothing here sends anything. The notice is stored so the Messages tab can show who
 * was contacted and when. See docs/MESSAGES.md.
 */

async function createNotice(restaurant, actor, input) {
  const language = restaurant.messageLanguage ?? 'en';
  const body = renderNotice({
    kind: input.kind,
    language,
    restaurantName: restaurant.name,
    minutes: input.minutes,
    amount: input.amount,
  });
  const now = nowInTimezone(restaurant.timezone);

  return withTransaction(async (client) => {
    const customer = await customerRepository.findOrCreate(restaurant.id, input.phone, input.name || null, client);
    const draft = await messageDraftRepository.insert(
      {
        restaurantId: restaurant.id,
        reservationId: null,
        customerId: customer.id,
        kind: input.kind,
        channel: 'SMS',
        toPhone: customer.phone,
        language,
        body,
        sendAt: `${now.date} ${now.time}`,
        manual: true,
        createdBy: actor.userId ?? null,
      },
      client
    );
    await auditLogRepository.record(
      {
        restaurantId: restaurant.id,
        actorType: 'user',
        actorId: actor.userId,
        action: 'quick_notice_created',
        resourceType: 'message',
        resourceId: draft.id,
        metadata: { kind: input.kind },
      },
      client
    );
    return { ...draft, guestName: customer.name };
  });
}

/** Shared by mark-sent and discard: close a waiting notice once, tell a second attempt what happened. */
async function finish(restaurant, messageId, { status, via }, actor, action) {
  const existing = await messageDraftRepository.findManualForRestaurant(messageId, restaurant.id);
  if (!existing) throw notFound('Message');

  // Same button pressed twice (or a double tap) is not an error: nothing changes the second time.
  if (existing.status === status && (status === 'SUPERSEDED' || existing.sentVia === via)) return existing;
  if (existing.status !== 'READY') {
    throw conflict('MESSAGE_STATUS_CHANGED', 'This message was just handled by someone else. Refresh and check.');
  }

  return withTransaction(async (client) => {
    const row = await messageDraftRepository.finishManual(existing.id, restaurant.id, { status, via }, client);
    if (!row) throw conflict('MESSAGE_STATUS_CHANGED', 'This message was just handled by someone else. Refresh and check.');
    await auditLogRepository.record(
      {
        restaurantId: restaurant.id,
        actorType: 'user',
        actorId: actor.userId,
        action,
        resourceType: 'message',
        resourceId: row.id,
        metadata: via ? { via } : null,
      },
      client
    );
    return row;
  });
}

const markSent = (restaurant, messageId, via, actor) =>
  finish(restaurant, messageId, { status: 'SENT', via }, actor, 'quick_notice_marked_sent');

const discard = (restaurant, messageId, actor) =>
  finish(restaurant, messageId, { status: 'SUPERSEDED', via: null }, actor, 'quick_notice_discarded');

module.exports = { createNotice, markSent, discard };
