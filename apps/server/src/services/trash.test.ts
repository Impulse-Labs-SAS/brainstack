// The trash: every delete keeps what it took, and a restore puts it back whole.

import { pgSchema } from '@brainstack/core/pg';
import { TRASH_MS } from '@brainstack/core/sentinel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { purgeExpired } from './Maintenance.js';
import { NoteService } from './NoteService.js';
import { createTestDatabase, type TestDatabase } from './testDb.js';

const { users } = pgSchema;

const USER = 'u1';
const OTHER = 'u2';

let database: TestDatabase;
let notes: NoteService;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await database.reset();
  for (const id of [USER, OTHER]) {
    await database.db
      .insert(users)
      .values({ id, email: `${id}@brain.test`, createdAt: Date.now(), updatedAt: 0 });
  }
  notes = new NoteService({ db: database.db });
});

describe('trash', () => {
  it('keeps a deleted note and restores it as it was, links resolving again', async () => {
    await notes.create(USER, 'Orbit/plan.md', '# Plan\n\nStep one.', { tags: ['orbit'] });
    await notes.create(USER, 'Orbit/index.md', 'See [[plan]].');

    const { trashId } = await notes.remove(USER, 'Orbit/plan.md', { by: { userId: USER } });
    expect(await notes.hasNote(USER, 'Orbit/plan.md')).toBe(false);
    const [entry] = await notes.listTrash(USER);
    expect(entry).toMatchObject({ id: trashId, path: 'Orbit/plan.md', noteCount: 1 });

    const restored = await notes.restoreFromTrash(USER, trashId!);
    expect(restored.restored).toEqual(['Orbit/plan.md']);
    const back = await notes.get(USER, 'Orbit/plan.md');
    expect(back.body).toContain('Step one.');
    expect(back.frontmatter).toMatchObject({ tags: ['orbit'] });
    expect((await notes.listLinks(USER, 'Orbit/plan.md')).map((l) => l.sourcePath)).toEqual([
      'Orbit/index.md',
    ]);
    expect(await notes.listTrash(USER)).toEqual([]);
  });

  it('keeps a folder whole, empty folders inside it included, and restores them', async () => {
    await notes.create(USER, 'Atlas/a.md', 'a');
    await notes.create(USER, 'Atlas/deep/b.md', 'b');
    await notes.createFolder(USER, 'Atlas/empty');

    const gone = await notes.remove(USER, 'Atlas', { recursive: true });
    expect(gone.deleted).toEqual(['Atlas/a.md', 'Atlas/deep/b.md']);
    expect(await notes.listTrash(USER)).toMatchObject([
      { path: 'Atlas', isFolder: true, noteCount: 2 },
    ]);
    expect(await notes.trashContents(USER, gone.trashId!)).toEqual([
      'Atlas/a.md',
      'Atlas/deep/b.md',
    ]);

    await notes.restoreFromTrash(USER, gone.trashId!);
    expect(await notes.hasNote(USER, 'Atlas/a.md')).toBe(true);
    expect(await notes.hasNote(USER, 'Atlas/deep/b.md')).toBe(true);
    const tree = await notes.listTree(USER, 'Atlas');
    expect(JSON.stringify(tree)).toContain('Atlas/empty');
  });

  it('refuses to restore over a note created at the same path since, and keeps the entry', async () => {
    await notes.create(USER, 'Ledger/x.md', 'old');
    const { trashId } = await notes.remove(USER, 'Ledger/x.md');
    await notes.create(USER, 'Ledger/x.md', 'new');

    await expect(notes.restoreFromTrash(USER, trashId!)).rejects.toThrow(/exists again/);
    expect((await notes.get(USER, 'Ledger/x.md')).body).toBe('new');
    expect(await notes.listTrash(USER)).toHaveLength(1);
  });

  it('is the owner’s alone: nobody else lists, restores or discards it', async () => {
    await notes.create(USER, 'Erebor/x.md', 'x');
    const { trashId } = await notes.remove(USER, 'Erebor/x.md');
    expect(await notes.listTrash(OTHER)).toEqual([]);
    await expect(notes.restoreFromTrash(OTHER, trashId!)).rejects.toThrow(/not in the trash/);
    await expect(notes.discardFromTrash(OTHER, trashId!)).rejects.toThrow(/not in the trash/);
    expect(await notes.listTrash(USER)).toHaveLength(1);
  });

  it('a note deleted from a shared folder goes to its owner’s trash, naming who deleted it', async () => {
    await notes.create(USER, 'Shared/x.md', 'x');
    // The caller is OTHER; the vault is USER's, as the MCP and tRPC layers pass it.
    await notes.remove(USER, 'Shared/x.md', { by: { userId: OTHER, requestedBy: 'oauth:c1' } });
    expect(await notes.listTrash(USER)).toMatchObject([
      { path: 'Shared/x.md', deletedBy: OTHER, requestedBy: 'oauth:c1' },
    ]);
    expect(await notes.listTrash(OTHER)).toEqual([]);
  });

  it('discards one entry, empties the rest, and forgets what expired', async () => {
    for (const n of ['a', 'b', 'c']) await notes.create(USER, `T/${n}.md`, n);
    const a = await notes.remove(USER, 'T/a.md');
    await notes.remove(USER, 'T/b.md');
    await notes.remove(USER, 'T/c.md');

    await notes.discardFromTrash(USER, a.trashId!);
    expect(await notes.listTrash(USER)).toHaveLength(2);

    await purgeExpired(database.db, { now: Date.now() + TRASH_MS + 1000 });
    expect(await notes.listTrash(USER)).toEqual([]);

    await notes.create(USER, 'T/d.md', 'd');
    await notes.remove(USER, 'T/d.md');
    expect(await notes.emptyTrash(USER)).toBe(1);
    expect(await notes.listTrash(USER)).toEqual([]);
  });

  it('says what a delete would take, telling a folder from a note', async () => {
    await notes.create(USER, 'F/a.md', 'a');
    await notes.create(USER, 'F/sub/b.md', 'b');
    expect(await notes.deleteScope(USER, 'F/a.md', false)).toEqual({ notes: 1, fromFolder: false });
    expect(await notes.deleteScope(USER, 'F/a.md', true)).toEqual({ notes: 1, fromFolder: false });
    expect(await notes.deleteScope(USER, 'F', true)).toEqual({ notes: 2, fromFolder: true });
    expect(await notes.deleteScope(USER, 'F/', true)).toEqual({ notes: 2, fromFolder: true });
  });
});
