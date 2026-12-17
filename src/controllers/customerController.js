const customerRepository = require('../repositories/customerRepository');
const auditLogRepository = require('../repositories/auditLogRepository');
const { asyncHandler } = require('../middleware/asyncHandler');
const { notFound } = require('../errors/AppError');
const { withTransaction } = require('../db/pool');

// Staff-only guest list. Names, phone numbers, VIP flags and notes never reach the AI tool layer:
// the routes require a staff actor (see customerRoutes.js).
const listCustomers = asyncHandler(async (req, res) => {
  const customers = await customerRepository.listProfiles(req.restaurant.id, {
    q: req.query.q || undefined,
    vip: req.query.vip === 'true',
    limit: req.query.limit,
  });
  res.json({ success: true, customers });
});

const getCustomer = asyncHandler(async (req, res) => {
  const customer = await customerRepository.findProfile(req.params.customerId, req.restaurant.id);
  if (!customer) throw notFound('Customer');
  const history = await customerRepository.findHistory(customer.id, req.restaurant.id);
  res.json({ success: true, customer, ...history });
});

const updateCustomer = asyncHandler(async (req, res) => {
  const { isVip, notes, name } = req.body;
  const updatedId = await withTransaction(async (client) => {
    const id = await customerRepository.updateProfile(req.params.customerId, req.restaurant.id, { isVip, notes, name }, client);
    if (!id) return null;
    await auditLogRepository.record(
      {
        restaurantId: req.restaurant.id,
        actorType: 'user',
        actorId: req.actor.userId,
        action: 'customer_updated',
        resourceType: 'customer',
        resourceId: id,
        // Which fields changed, never the note's text: notes can be sensitive.
        metadata: { fields: [isVip !== undefined && 'isVip', notes !== undefined && 'notes', name !== undefined && 'name'].filter(Boolean) },
      },
      client
    );
    return id;
  });
  if (!updatedId) throw notFound('Customer');
  const customer = await customerRepository.findProfile(updatedId, req.restaurant.id);
  res.json({ success: true, customer });
});

module.exports = { listCustomers, getCustomer, updateCustomer };
