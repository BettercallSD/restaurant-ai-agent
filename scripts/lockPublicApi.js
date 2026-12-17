/**
 * For Supabase: closes the automatic web API on Servora's tables.
 *
 * Supabase publishes every table in the "public" schema through an automatic REST API, readable
 * with the project's public "anon" key unless Row Level Security (RLS) is on. Servora never uses
 * that API: it connects straight to Postgres as the owner role, which RLS does not apply to. But
 * these tables hold guests' names and phone numbers, so this script
 *   1. turns RLS on for every table in "public", with no policies (the web API then sees nothing),
 *   2. takes every privilege on them away from the "anon" and "authenticated" API roles, and
 *   3. does the same for tables created later (default privileges).
 * It is safe to run again and again, and does nothing on a Postgres without those roles (so it
 * does nothing on your own computer).
 *
 *   npm run db:lock-api            lock everything (run after every `npm run migrate` on Supabase)
 *   npm run db:lock-api -- --check list tables that are still open; exits 1 if there are any
 */
const API_ROLES = ['anon', 'authenticated'];
const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

async function apiRolesPresent(client) {
  const result = await client.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])', [API_ROLES]);
  return result.rows.map((r) => r.rolname);
}

/** Tables in "public" that the web API could still read: RLS off, or a privilege left for an API role. */
async function openTables(client, roles) {
  const result = await client.query(
    `SELECT c.relname AS table_name, c.relrowsecurity AS rls,
            EXISTS (SELECT 1 FROM unnest($1::text[]) r WHERE has_table_privilege(r, c.oid, 'SELECT,INSERT,UPDATE,DELETE')) AS api_can_touch
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
     ORDER BY c.relname`,
    [roles]
  );
  return result.rows.filter((r) => !r.rls || r.api_can_touch).map((r) => r.table_name);
}

async function lockPublicApi(client) {
  const roles = await apiRolesPresent(client);
  if (roles.length === 0) return { applied: false, tables: 0, roles: [] };

  const tables = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows.map((r) => r.tablename);
  for (const table of tables) {
    await client.query(`ALTER TABLE public.${quoteIdent(table)} ENABLE ROW LEVEL SECURITY`);
  }
  for (const role of roles) {
    const r = quoteIdent(role);
    await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${r}`);
    await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${r}`);
    await client.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM ${r}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${r}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${r}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM ${r}`);
  }
  return { applied: true, tables: tables.length, roles };
}

async function checkPublicApi(client) {
  const roles = await apiRolesPresent(client);
  if (roles.length === 0) return { applicable: false, open: [] };
  return { applicable: true, open: await openTables(client, roles) };
}

module.exports = { lockPublicApi, checkPublicApi };

if (require.main === module) {
  const { pool } = require('../src/db/pool');
  (async () => {
    const client = await pool.connect();
    try {
      if (process.argv.includes('--check')) {
        const { applicable, open } = await checkPublicApi(client);
        if (!applicable) console.log('This database has no Supabase API roles (anon, authenticated): nothing to check.');
        else if (open.length === 0) console.log('All tables are closed to the Supabase web API.');
        else {
          console.log(`Still open to the Supabase web API: ${open.join(', ')}\nRun: npm run db:lock-api`);
          process.exitCode = 1;
        }
        return;
      }
      const result = await lockPublicApi(client);
      console.log(result.applied
        ? `Closed the Supabase web API on ${result.tables} tables (RLS on, ${result.roles.join(' and ')} privileges removed).`
        : 'This database has no Supabase API roles (anon, authenticated): nothing to do.');
    } finally {
      client.release();
      await pool.end();
    }
  })().catch((err) => {
    console.error('Could not lock the API:', err.message);
    process.exitCode = 1;
  });
}
