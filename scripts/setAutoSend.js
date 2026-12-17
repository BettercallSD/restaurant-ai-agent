/**
 * Switches automatic sending on or off for one restaurant, without writing SQL.
 *
 *   npm run autosend -- on                  the sample restaurant (himalayan-bites)
 *   npm run autosend -- off
 *   npm run autosend -- on my-restaurant    another restaurant, by its slug
 *
 * Turning it on tells you how many texts are already waiting, because they will be handed to n8n
 * within about a minute (only if N8N_WEBHOOK_URL is set and the server is running).
 */
const DEFAULT_SLUG = 'himalayan-bites';

async function setAutoSend({ slug = DEFAULT_SLUG, enabled }, executor) {
  const updated = await executor.query('UPDATE restaurants SET auto_send_enabled = $2 WHERE slug = $1 RETURNING id, name', [slug, enabled]);
  if (updated.rowCount === 0) return { found: false };
  const { id, name } = updated.rows[0];
  // Texts that would go out on the next round: due now, for a booking still to come, not cancelled.
  const waiting = await executor.query(
    `SELECT count(*)::int AS n
     FROM message_drafts m
     JOIN reservations res ON res.id = m.reservation_id
     JOIN restaurants r ON r.id = m.restaurant_id
     WHERE m.restaurant_id = $1 AND m.status = 'READY' AND m.channel = 'SMS' AND NOT m.manual
       AND res.status IN ('PENDING', 'CONFIRMED')
       AND m.send_at <= (now() AT TIME ZONE r.timezone)
       AND (res.reservation_date + res.reservation_time) > (now() AT TIME ZONE r.timezone)`,
    [id]
  );
  return { found: true, name, enabled, waiting: waiting.rows[0].n };
}

module.exports = { setAutoSend, DEFAULT_SLUG };

if (require.main === module) {
  const { pool } = require('../src/db/pool');
  const [mode, slug] = process.argv.slice(2);
  if (mode !== 'on' && mode !== 'off') {
    console.error('Usage: npm run autosend -- on|off [restaurant-slug]');
    process.exit(1);
  }
  setAutoSend({ slug: slug || DEFAULT_SLUG, enabled: mode === 'on' }, pool)
    .then((result) => {
      if (!result.found) {
        console.error(`No restaurant with the slug "${slug || DEFAULT_SLUG}".`);
        process.exitCode = 1;
      } else if (result.enabled) {
        console.log(`Automatic sending is ON for ${result.name}. ${result.waiting} text(s) are waiting and will be handed to n8n within about a minute (if the server is running with N8N_WEBHOOK_URL set).`);
      } else {
        console.log(`Automatic sending is OFF for ${result.name}. Nothing will be sent automatically.`);
      }
    })
    .catch((err) => {
      console.error('Could not change it:', err.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
