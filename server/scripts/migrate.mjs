import pg from 'pg';
import { readFile } from 'node:fs/promises';

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  // One schema change at a time across every origin. All DDL is transactional.
  await db.query('BEGIN');
  await db.query('SELECT pg_advisory_xact_lock(124556,1)');
  const {
    rows: [tables],
  } = await db.query(`SELECT to_regclass('"User"') AS users, to_regclass('"Player"') AS players`);
  if (!tables.users && !tables.players)
    await db.query(await readFile(new URL('../sql/accounts.sql', import.meta.url), 'utf8'));
  // An existing installation must match the account queries the application runs.
  await db.query(
    'SELECT id,email,"passwordHash","firstName","lastName",nickname,"resetToken","resetExpiry","createdAt","updatedAt" FROM "User" LIMIT 0',
  );
  await db.query(await readFile(new URL('../sql/rooms.sql', import.meta.url), 'utf8'));
  await db.query('COMMIT');
} catch (err) {
  await db.query('ROLLBACK');
  throw err;
} finally {
  await db.end();
}
