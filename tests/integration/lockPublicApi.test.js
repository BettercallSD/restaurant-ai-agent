/**
 * The Supabase lock-down script. The test database has no Supabase API roles, so the test creates
 * stand-ins named anon and authenticated (what Supabase's automatic web API connects as), gives
 * them the broad access Supabase hands out by default, and checks the script takes it away.
 */
const { pool } = require('../../src/db/pool');
const { lockPublicApi, checkPublicApi } = require('../../scripts/lockPublicApi');

let client;
beforeAll(async () => {
  client = await pool.connect();
  await dropRoles();
});
afterAll(async () => {
  await dropRoles();
  client.release();
  await pool.end();
});

async function dropRoles() {
  await client.query('DROP TABLE IF EXISTS public.lock_probe');
  for (const role of ['anon', 'authenticated']) {
    const exists = (await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount;
    if (exists) {
      await client.query(`DROP OWNED BY ${role}`);
      await client.query(`DROP ROLE ${role}`);
    }
  }
}
const can = async (role, table, privilege = 'SELECT') => (await client.query('SELECT has_table_privilege($1, $2, $3) AS ok', [role, table, privilege])).rows[0].ok;

test('on a Postgres without the Supabase roles it does nothing', async () => {
  expect(await lockPublicApi(client)).toEqual({ applied: false, tables: 0, roles: [] });
  expect(await checkPublicApi(client)).toEqual({ applicable: false, open: [] });
});

test('on Supabase-style roles it closes every table, now and for tables made later, and can be run again', async () => {
  await client.query('CREATE ROLE anon NOLOGIN');
  await client.query('CREATE ROLE authenticated NOLOGIN');
  await client.query('GRANT USAGE ON SCHEMA public TO anon, authenticated');
  await client.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated');
  await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated');

  // The way Supabase ships: the web API can read guests.
  expect(await can('anon', 'public.customers')).toBe(true);
  const before = await checkPublicApi(client);
  expect(before.applicable).toBe(true);
  expect(before.open).toEqual(expect.arrayContaining(['customers', 'reservations', 'message_drafts', 'orders']));

  const result = await lockPublicApi(client);
  expect(result).toMatchObject({ applied: true, roles: ['anon', 'authenticated'] });
  expect(result.tables).toBeGreaterThanOrEqual(15);

  for (const table of ['customers', 'reservations', 'orders', 'message_drafts', 'users', 'restaurants']) {
    expect(await can('anon', `public.${table}`)).toBe(false);
    expect(await can('authenticated', `public.${table}`, 'INSERT')).toBe(false);
  }
  const rls = await client.query(`SELECT count(*)::int AS off FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity`);
  expect(rls.rows[0].off).toBe(0);
  expect(await checkPublicApi(client)).toEqual({ applicable: true, open: [] });

  // A table created afterwards is closed too.
  await client.query('CREATE TABLE public.lock_probe (id int)');
  expect(await can('anon', 'public.lock_probe')).toBe(false);
  expect((await checkPublicApi(client)).open).toEqual(['lock_probe']); // RLS not on yet, but no privilege: the check still flags it
  await lockPublicApi(client);
  expect(await checkPublicApi(client)).toEqual({ applicable: true, open: [] });

  // Running it again changes nothing and does not fail.
  expect(await lockPublicApi(client)).toMatchObject({ applied: true });
});

test("the app's own connection is unaffected (it is the table owner)", async () => {
  const result = await client.query('SELECT count(*)::int AS n FROM restaurants');
  expect(result.rows[0].n).toBeGreaterThan(0);
});
