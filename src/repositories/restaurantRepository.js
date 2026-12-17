const { pool } = require('../db/pool');

/**
 * All repository functions take an optional `executor` (defaults to the shared pool) with a
 * `.query(text, params)` method. Services pass a transaction client here when a read needs to
 * happen inside a larger atomic operation; everything else just uses the default pool.
 */

const mapRestaurant = (row) => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  phone: row.phone,
  address: row.address,
  timezone: row.timezone,
  openingHours: row.opening_hours,
  allowTableCombination: row.allow_table_combination,
  isActive: row.is_active,
  messageLanguage: row.message_language,
  messageShowTable: row.message_show_table,
  reminderLeadMinutes: row.reminder_lead_minutes,
  orderFlow: row.order_flow,
  confirmationCallEnabled: row.confirmation_call_enabled,
  aiAgentEnabled: row.ai_agent_enabled,
  autoSendEnabled: row.auto_send_enabled,
});

async function findById(id, executor = pool) {
  const result = await executor.query(
    `SELECT id, name, slug, phone, address, timezone, opening_hours, allow_table_combination, is_active,
            message_language, message_show_table, reminder_lead_minutes, order_flow,
            confirmation_call_enabled, ai_agent_enabled, auto_send_enabled
     FROM restaurants
     WHERE id = $1`,
    [id]
  );
  return result.rows[0] ? mapRestaurant(result.rows[0]) : null;
}

async function findBySlug(slug, executor = pool) {
  const result = await executor.query(
    `SELECT id, name, slug, phone, address, timezone, opening_hours, allow_table_combination, is_active,
            message_language, message_show_table, reminder_lead_minutes, order_flow,
            confirmation_call_enabled, ai_agent_enabled, auto_send_enabled
     FROM restaurants
     WHERE slug = $1`,
    [slug]
  );
  return result.rows[0] ? mapRestaurant(result.rows[0]) : null;
}

module.exports = { findById, findBySlug };
