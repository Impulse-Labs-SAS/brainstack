// Shares granted before a share waited for its recipient were live, and their
// recipients have been reading them since: they count as accepted from then.

import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { expect, it } from 'vitest';

import { runPgMigrations, type PgDb } from './client.js';
import { pgMigrations } from './migrations.js';

it('counts every share that already existed as accepted when it was granted', async () => {
  const db = drizzle(new PGlite()) as unknown as PgDb;
  const before = pgMigrations.findIndex((m) => m.name === '0021_pg_share_acceptance');
  await runPgMigrations(db, pgMigrations.slice(0, before));

  await db.execute(
    sql.raw(
      `INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@x.test', 1), ('u2', 'b@x.test', 1)`,
    ),
  );
  await db.execute(
    sql.raw(
      `INSERT INTO folder_shares (id, folder_path, owner_id, shared_with_user_id, granted_at, granted_by)
       VALUES ('s1', 'Orbit', 'u1', 'u2', 42, 'u1')`,
    ),
  );

  await runPgMigrations(db);

  const result = await db.execute(
    sql.raw(`SELECT accepted_at, announced_at FROM folder_shares WHERE id = 's1'`),
  );
  const [row] = result.rows as Array<{
    accepted_at: string | number | null;
    announced_at: unknown;
  }>;
  expect(Number(row?.accepted_at)).toBe(42);
  expect(row?.announced_at).toBeNull();
});
