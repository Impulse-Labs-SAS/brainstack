// The trash: what every delete takes, kept in its owner's vault for
// `TRASH_DAYS` (Sentinel's trash.ts says why), restored whole or discarded by
// the owner, purged by `Maintenance` once it expires.
//
// Owner-scoped like the vault itself: every method takes the vault's owner,
// and an entry belongs to the vault the note was deleted from — a note
// somebody deleted from a folder Bob shared is in Bob's trash. Who may look at
// or act on a trash is decided above this, as for any other part of a vault.
//
// This class only keeps rows. Putting notes back, which needs the store and
// its link resolution, is `NoteService.restoreFromTrash`.

import { pgSchema, type PgDb } from '@brainstack/core/pg';
import { TRASH_MS } from '@brainstack/core/sentinel';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';

const { trashEntries, trashNotes } = pgSchema;

/** A note as it was stored, logical path. */
export interface TrashedNote {
  path: string;
  title: string;
  markdown: string;
  createdAt: number;
  updatedAt: number;
  /** Who wrote it, as the note recorded: a restore puts them back. */
  authors: string[];
}

export interface TrashEntry {
  id: string;
  path: string;
  isFolder: boolean;
  noteCount: number;
  deletedBy: string | null;
  requestedBy: string | null;
  deletedAt: number;
  expiresAt: number;
}

/** Who deleted something, as the caller knows it. */
export interface DeletedBy {
  userId: string;
  /** The assistant's credential, when an assistant did it. */
  requestedBy?: string | null;
}

/** Notes written per insert, so a large folder stays within a statement's parameters. */
const INSERT_BATCH = 100;

export class Trash {
  constructor(
    private readonly db: PgDb,
    private readonly now: () => number = Date.now,
  ) {}

  /** Keep what a delete is about to take. Answers the entry's id. */
  async keep(
    ownerId: string,
    entry: {
      path: string;
      isFolder: boolean;
      notes: readonly TrashedNote[];
      folders: readonly string[];
      by?: DeletedBy;
    },
  ): Promise<string> {
    const id = nanoid();
    const deletedAt = this.now();
    await this.db.insert(trashEntries).values({
      id,
      ownerId,
      path: entry.path,
      isFolder: entry.isFolder,
      folders: [...entry.folders],
      noteCount: entry.notes.length,
      deletedBy: entry.by?.userId ?? null,
      requestedBy: entry.by?.requestedBy ?? null,
      deletedAt,
      expiresAt: deletedAt + TRASH_MS,
    });
    for (let i = 0; i < entry.notes.length; i += INSERT_BATCH) {
      await this.db
        .insert(trashNotes)
        .values(entry.notes.slice(i, i + INSERT_BATCH).map((n) => ({ entryId: id, ...n })));
    }
    return id;
  }

  /** Everything in this owner's trash that has not expired, newest first. */
  async list(ownerId: string): Promise<TrashEntry[]> {
    const rows = await this.db
      .select()
      .from(trashEntries)
      .where(and(eq(trashEntries.ownerId, ownerId), sql`${trashEntries.expiresAt} > ${this.now()}`))
      .orderBy(desc(trashEntries.deletedAt));
    return rows.map(toEntry);
  }

  /** The note paths of one entry, for the person to see what it holds. */
  async notePaths(ownerId: string, id: string): Promise<string[] | null> {
    const entry = await this.find(ownerId, id);
    if (!entry) return null;
    const rows = await this.db
      .select({ path: trashNotes.path })
      .from(trashNotes)
      .where(eq(trashNotes.entryId, id))
      .orderBy(asc(trashNotes.path));
    return rows.map((r) => r.path);
  }

  /** One entry with its notes and folders, or null when it is not in this owner's trash. */
  async get(
    ownerId: string,
    id: string,
  ): Promise<(TrashEntry & { notes: TrashedNote[]; folders: string[] }) | null> {
    const [row] = await this.db
      .select()
      .from(trashEntries)
      .where(
        and(
          eq(trashEntries.id, id),
          eq(trashEntries.ownerId, ownerId),
          sql`${trashEntries.expiresAt} > ${this.now()}`,
        ),
      )
      .limit(1);
    if (!row) return null;
    const notes = await this.db
      .select({
        path: trashNotes.path,
        title: trashNotes.title,
        markdown: trashNotes.markdown,
        createdAt: trashNotes.createdAt,
        updatedAt: trashNotes.updatedAt,
        authors: trashNotes.authors,
      })
      .from(trashNotes)
      .where(eq(trashNotes.entryId, id))
      .orderBy(asc(trashNotes.path));
    return {
      ...toEntry(row),
      folders: row.folders ?? [],
      notes: notes.map((n) => ({
        ...n,
        createdAt: Number(n.createdAt),
        updatedAt: Number(n.updatedAt),
      })),
    };
  }

  /**
   * Take an entry out of the trash, its notes with it. True when this call
   * removed it — claimed in one statement, so restoring twice at once
   * restores once.
   */
  async drop(ownerId: string, id: string): Promise<boolean> {
    const rows = await this.db
      .delete(trashEntries)
      .where(and(eq(trashEntries.id, id), eq(trashEntries.ownerId, ownerId)))
      .returning({ id: trashEntries.id });
    return rows.length > 0;
  }

  /** Empty this owner's trash. Answers how many entries went. */
  async empty(ownerId: string): Promise<number> {
    const rows = await this.db
      .delete(trashEntries)
      .where(eq(trashEntries.ownerId, ownerId))
      .returning({ id: trashEntries.id });
    return rows.length;
  }

  private async find(ownerId: string, id: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: trashEntries.id })
      .from(trashEntries)
      .where(and(eq(trashEntries.id, id), eq(trashEntries.ownerId, ownerId)))
      .limit(1);
    return !!row;
  }
}

function toEntry(row: typeof trashEntries.$inferSelect): TrashEntry {
  return {
    id: row.id,
    path: row.path,
    isFolder: row.isFolder,
    noteCount: row.noteCount,
    deletedBy: row.deletedBy,
    requestedBy: row.requestedBy,
    deletedAt: Number(row.deletedAt),
    expiresAt: Number(row.expiresAt),
  };
}
