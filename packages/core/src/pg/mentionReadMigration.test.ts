// Mentions written before reads were recorded: the ones already passed on are
// read from then, since nothing will hand them on again; the rest start unread.

import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { expect, it } from 'vitest';

import { runPgMigrations, type PgDb } from './client.js';
import { pgMigrations } from './migrations.js';

it('marks the mentions already passed on as read, and leaves the others unread', async () => {
  const db = drizzle(new PGlite()) as unknown as PgDb;
  const before = pgMigrations.findIndex((m) => m.name === '0018_pg_mention_read');
  await runPgMigrations(db, pgMigrations.slice(0, before));

  await db.execute(
    sql.raw(
      `INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@x.test', 1), ('u2', 'b@x.test', 1)`,
    ),
  );
  const row = (id: string, cols: string, values: string) =>
    db.execute(
      sql.raw(
        `INSERT INTO user_mentions (id, user_id, author_id, owner_id, path, snippet, created_at${cols})
         VALUES ('${id}', 'u2', 'u1', 'u1', '${id}.md', '@b', 10${values})`,
      ),
    );
  await row('seen', ', delivered_at, seen_at', ', 20, 30');
  await row('handed', ', delivered_at', ', 20');
  await row('emailed', ', emailed_at', ', 40');
  await row('waiting', '', '');

  await runPgMigrations(db);

  const result = await db.execute(sql.raw(`SELECT id, read_at FROM user_mentions ORDER BY id`));
  expect(
    (result.rows as Array<{ id: string; read_at: string | number | null }>).map((r) => [
      r.id,
      r.read_at === null ? null : Number(r.read_at),
    ]),
  ).toEqual([
    ['emailed', 40],
    ['handed', 20],
    ['seen', 30],
    ['waiting', null],
  ]);
});
