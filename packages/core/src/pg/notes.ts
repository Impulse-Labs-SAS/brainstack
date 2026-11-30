// Note store backed by Postgres. This is the source of truth.
//
// `notes.body` holds the markdown exactly as written, minus the frontmatter
// block, which lives in its own jsonb column. Callers still get real markdown
// back — `toMarkdown` reserialises both halves so an MCP client sees the same
// `.md` it would have read off disk.
//
// Every write also rebuilds that note's rows in `links` and `tags`. That work
// used to belong to the indexer and the watcher; with no filesystem to watch,
// deriving it inline is both simpler and impossible to get out of sync.

import { and, desc, eq, inArray, like, or, sql, type SQL } from 'drizzle-orm';
import { parseNote, serializeNote } from '../parser/index.js';
import { normalizeNoteKey, normalizeRelativePath } from '../paths.js';
import { linkSnippet } from '../links/snippet.js';
import { linkCandidates, resolveLinks } from '../resolver/wikilinks.js';
import type { Frontmatter, ParsedFacet, ParsedLink, ResolvedLink } from '../types.js';

import { facets, links, notes, tags } from './schema.js';
import { runStatements, type PgDb } from './client.js';

export class NoteNotFoundError extends Error {
  override readonly name = 'NoteNotFoundError';
  constructor(public readonly path: string) {
    super(`note not found: ${path}`);
  }
}

export class NoteAlreadyExistsError extends Error {
  override readonly name = 'NoteAlreadyExistsError';
  constructor(public readonly path: string) {
    super(`note already exists: ${path}`);
  }
}

/** The note was changed by someone else since the caller read it. */
export class NoteChangedError extends Error {
  override readonly name = 'NoteChangedError';
  constructor(public readonly path: string) {
    super(`note changed since it was read: ${path}`);
  }
}

export interface StoredNote {
  path: string;
  title: string;
  frontmatter: Frontmatter;
  body: string;
  updatedAt: number;
  createdAt: number;
  checksum: string;
  /**
   * Whose vault the note is in, the same id its path starts with. NULL only on
   * a row written before ownership existed and not yet backfilled.
   */
  ownerId: string | null;
  /**
   * Everyone who has written the note's content, in the order they first did.
   * Empty when the note predates the record: who wrote it is not known.
   */
  authors: string[];
}

export interface NoteSummary {
  path: string;
  title: string;
  updatedAt: number;
}

export interface ListFilter {
  /** Restrict to notes under this folder prefix. */
  folder?: string;
  /** Restrict to notes carrying this tag. */
  tag?: string;
  /** Restrict to notes carrying this exact (key, value) facet. */
  facet?: { key: string; value: string };
  /** Restrict by `frontmatter.status`. */
  status?: string;
  limit?: number;
}

export interface Backlink {
  sourcePath: string;
  targetPath: string;
  targetType: string;
  linkKind: string;
  alias: string | null;
  section: string | null;
  /**
   * The line of the source note the link sits in. Only backlinks carry it:
   * it is what tells a reader how the note is cited, not only that it is.
   */
  snippet?: string;
  /**
   * The title of the note on the other end: the source for a backlink, the
   * target for an outbound link. Absent when that end is not a note (yet).
   */
  title?: string;
}

export interface Facet {
  key: string;
  value: string;
  data: Record<string, unknown> | null;
}

/** Reserialise a stored note into the markdown a client expects to read. */
export function toMarkdown(note: Pick<StoredNote, 'frontmatter' | 'body'>): string {
  return serializeNote(note.frontmatter, note.body);
}

/**
 * Every column of `notes` except the generated search vector, which is large,
 * is never read by name, and would otherwise ride along on every read now that
 * the schema declares it.
 */
const NOTE_COLUMNS = {
  path: notes.path,
  title: notes.title,
  frontmatter: notes.frontmatter,
  body: notes.body,
  updatedAt: notes.updatedAt,
  createdAt: notes.createdAt,
  checksum: notes.checksum,
  ownerId: notes.ownerId,
  authors: notes.authors,
} as const;

/**
 * `authors` after a write by `incoming`: those already recorded, then whoever
 * is new, in order. A write that changed nothing — same checksum — is nobody's
 * writing, so it records nobody; neither does one that names no author (a link
 * rewrite after a move).
 */
function mergedAuthors(incoming: SQL, incomingChecksum: SQL) {
  return sql`CASE WHEN ${notes.checksum} = ${incomingChecksum} THEN ${notes.authors}
                  ELSE ${notes.authors} || ARRAY(
                    SELECT a FROM unnest(${incoming}) AS a
                     WHERE NOT (a = ANY(${notes.authors}))
                  ) END`;
}

/** A list of ids as a Postgres `text[]` parameter, the same on every driver. */
function textArray(ids: readonly string[]): SQL {
  return sql`string_to_array(${ids.join('\n')}, ${'\n'})::text[]`;
}

export class PgNoteStore {
  constructor(private readonly db: PgDb) {}

  async get(path: string): Promise<StoredNote> {
    const key = normalizeNoteKey(path);
    const [row] = await this.db
      .select(NOTE_COLUMNS)
      .from(notes)
      .where(eq(notes.path, key))
      .limit(1);
    if (!row) throw new NoteNotFoundError(key);
    return row as StoredNote;
  }

  async exists(path: string): Promise<boolean> {
    const key = normalizeNoteKey(path);
    const [row] = await this.db
      .select({ path: notes.path })
      .from(notes)
      .where(eq(notes.path, key))
      .limit(1);
    return row !== undefined;
  }

  /**
   * Create a note. Fails if the path is taken — callers meaning "create or
   * replace" should use `upsert`.
   */
  async create(
    path: string,
    rawMarkdown: string,
    ownerId?: string,
    authors: readonly string[] = [],
  ): Promise<StoredNote> {
    const key = normalizeNoteKey(path);
    const parsed = parseNote(rawMarkdown, { path: key });
    const now = Date.now();
    const index = this.linkIndexFor(key, parsed.links, ownerId);

    // One statement: checking first and then upserting let two creates of the
    // same path both pass the check, and the second silently replaced the
    // first one's note.
    const [row] = await this.db
      .insert(notes)
      .values({
        path: key,
        title: parsed.title,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        checksum: parsed.checksum,
        createdAt: now,
        updatedAt: now,
        ownerId: ownerId ?? null,
        authors: [...new Set(authors)],
      })
      .onConflictDoNothing({ target: notes.path })
      .returning(NOTE_COLUMNS);
    if (!row) throw new NoteAlreadyExistsError(key);

    // Side by side: one rewrites this note's own links, the other the links of
    // other notes that were waiting for it.
    await Promise.all([
      this.rebuildGraph(key, parsed.links, parsed.tags, parsed.facets, ownerId, index),
      this.resolvePendingLinksTo(key, row.ownerId),
    ]);
    return row as StoredNote;
  }

  /**
   * Replace a note only if it is still the version the caller read, named by
   * its checksum. A note someone else changed in the meantime raises
   * `NoteChangedError` instead of losing their edit; one that is gone raises
   * `NoteNotFoundError` instead of coming back to life.
   */
  async replaceIfUnchanged(
    path: string,
    rawMarkdown: string,
    expectedChecksum: string,
    ownerId?: string,
    authors: readonly string[] = [],
  ): Promise<StoredNote> {
    const key = normalizeNoteKey(path);
    const parsed = parseNote(rawMarkdown, { path: key });
    const now = Date.now();
    const changed = parsed.checksum !== expectedChecksum;
    const index = changed ? this.linkIndexFor(key, parsed.links, ownerId) : undefined;

    const [row] = await this.db
      .update(notes)
      .set({
        title: parsed.title,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        checksum: parsed.checksum,
        updatedAt: sql`CASE WHEN ${notes.checksum} = ${parsed.checksum}
                            THEN ${notes.updatedAt} ELSE ${now} END`,
        authors: mergedAuthors(textArray(authors), sql`${parsed.checksum}`),
      })
      .where(and(eq(notes.path, key), eq(notes.checksum, expectedChecksum)))
      .returning(NOTE_COLUMNS);

    if (!row) {
      if (await this.exists(key)) throw new NoteChangedError(key);
      throw new NoteNotFoundError(key);
    }
    // Same checksum, same text: the links, tags and facets it implies are the
    // ones already stored.
    if (changed) {
      await this.rebuildGraph(key, parsed.links, parsed.tags, parsed.facets, ownerId, index);
    }
    return row as StoredNote;
  }

  /**
   * Insert or replace a note, then rebuild its links and tags.
   *
   * Idempotent by checksum: rewriting identical content leaves `updated_at`
   * untouched, which preserves the property the old watcher gave us for free.
   */
  async upsert(
    path: string,
    rawMarkdown: string,
    ownerId?: string,
    authors: readonly string[] = [],
  ): Promise<StoredNote> {
    const key = normalizeNoteKey(path);
    const parsed = parseNote(rawMarkdown, { path: key });
    const now = Date.now();
    const index = this.linkIndexFor(key, parsed.links, ownerId);

    const [row] = await this.db
      .insert(notes)
      .values({
        path: key,
        title: parsed.title,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        checksum: parsed.checksum,
        createdAt: now,
        updatedAt: now,
        ownerId: ownerId ?? null,
        authors: [...new Set(authors)],
      })
      .onConflictDoUpdate({
        target: notes.path,
        set: {
          title: sql`excluded.title`,
          frontmatter: sql`excluded.frontmatter`,
          body: sql`excluded.body`,
          checksum: sql`excluded.checksum`,
          // Only bump the timestamp when the content actually changed.
          updatedAt: sql`CASE WHEN ${notes.checksum} = excluded.checksum
                              THEN ${notes.updatedAt} ELSE excluded.updated_at END`,
          // An update never reassigns ownership; it only fills it in when the
          // row predates owners and the caller knows who it belongs to.
          ownerId: sql`COALESCE(${notes.ownerId}, excluded.owner_id)`,
          authors: mergedAuthors(sql`excluded.authors`, sql`excluded.checksum`),
        },
      })
      /*
       * `xmax = 0` is true only on the row this statement inserted. ON CONFLICT
       * gives no other way to tell an insert from an update, and the difference
       * matters below: only a note that did not exist a moment ago can settle
       * links that were waiting for it.
       */
      .returning({ ...NOTE_COLUMNS, inserted: sql<boolean>`(xmax = 0)` });

    await Promise.all([
      this.rebuildGraph(key, parsed.links, parsed.tags, parsed.facets, ownerId, index),
      ...(row?.inserted ? [this.resolvePendingLinksTo(key, row.ownerId)] : []),
    ]);

    const { inserted: _inserted, ...stored } = row!;
    return stored as StoredNote;
  }

  /**
   * Re-derive everything a note's text implies, for every note: normalised
   * frontmatter, title, checksum, links, tags and facets.
   *
   * For repairing rows written by an older parser, not for routine use — it
   * reads every note and, through `rebuildGraph`, the full path list once per
   * note. `updated_at` is left alone: nobody edited anything.
   */
  async reindexAll(): Promise<number> {
    const rows = await this.db
      .select({
        path: notes.path,
        frontmatter: notes.frontmatter,
        body: notes.body,
        checksum: notes.checksum,
        ownerId: notes.ownerId,
      })
      .from(notes);

    for (const row of rows) {
      const parsed = parseNote(toMarkdown(row as Pick<StoredNote, 'frontmatter' | 'body'>), {
        path: row.path,
      });
      // Only over the version read at the start. A note edited while this runs
      // was already re-derived by its own write; overwriting it with the
      // snapshot would quietly undo the edit.
      const [updated] = await this.db
        .update(notes)
        .set({
          title: parsed.title,
          frontmatter: parsed.frontmatter,
          body: parsed.body,
          checksum: parsed.checksum,
        })
        .where(and(eq(notes.path, row.path), eq(notes.checksum, row.checksum)))
        .returning({ path: notes.path });
      if (!updated) continue;
      await this.rebuildGraph(
        row.path,
        parsed.links,
        parsed.tags,
        parsed.facets,
        row.ownerId ?? undefined,
      );
    }
    return rows.length;
  }

  /**
   * Reconnect the links that were pointing at this note before it existed.
   *
   * Links are resolved when the note holding them is written, and a target that
   * is not there yet is recorded as `unresolved` — then nothing looks at it
   * again. That is backwards for the way anyone actually writes: you type
   * `[[ideas]]` first and create `ideas.md` afterwards, and the backlink never
   * appears. Found by hand: two notes, one link, an empty panel.
   *
   * Only the notes that could plausibly match are re-resolved, not the whole
   * vault. A pending target is stored either as the full path the author wrote
   * (`proyectos/ideas.md`) or as a bare filename (`ideas.md`) — those are the
   * only two shapes `resolveNote` leaves behind, so those are the two to look
   * for. Whether a candidate really resolves now is decided by rebuilding it,
   * which runs the same ladder as an ordinary write.
   *
   * The reverse case — a new note making an already-resolved link ambiguous —
   * is left alone: rewriting a link that currently works is worse than leaving
   * it pointing where its author last saw it go.
   */
  private async resolvePendingLinksTo(path: string, ownerId: string | null): Promise<void> {
    // The owner comes from the row the write just returned: looking it up
    // again was a round trip for something already known.
    const target = { ownerId };
    const prefix = target.ownerId ? `${target.ownerId}/` : '';
    const logical = prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
    const filename = logical.slice(logical.lastIndexOf('/') + 1);

    // Scoped to the same owner: a pending link in someone else's vault is not
    // waiting for this note, and rebuilding it would resolve nothing.
    const candidates = await this.db
      .selectDistinct({ sourcePath: links.sourcePath })
      .from(links)
      .innerJoin(notes, eq(notes.path, links.sourcePath))
      .where(
        and(
          eq(links.targetType, 'unresolved'),
          or(eq(links.targetPath, logical), eq(links.targetPath, filename)),
          sql`${notes.ownerId} IS NOT DISTINCT FROM ${target.ownerId}`,
        ),
      );

    await this.reresolveLinksOf(
      candidates.map((c) => c.sourcePath).filter((p) => p !== path),
      target.ownerId ?? undefined,
    );
  }

  /**
   * Rebuild the derived rows of each note, from what is stored for it now.
   * Runs the same resolution ladder as an ordinary write, without touching
   * the note itself.
   */
  private async reresolveLinksOf(sourcePaths: readonly string[], ownerId?: string): Promise<void> {
    for (const sourcePath of sourcePaths) {
      const [source] = await this.db
        .select({ body: notes.body, frontmatter: notes.frontmatter })
        .from(notes)
        .where(eq(notes.path, sourcePath))
        .limit(1);
      if (!source) continue;
      const parsed = parseNote(toMarkdown(source as Pick<StoredNote, 'frontmatter' | 'body'>), {
        path: sourcePath,
      });
      await this.rebuildGraph(sourcePath, parsed.links, parsed.tags, parsed.facets, ownerId);
    }
  }

  async remove(path: string): Promise<void> {
    const key = normalizeNoteKey(path);
    // links/tags cascade on the foreign key — that clears this note's own
    // outgoing rows. It says nothing about everybody else's: `target_path` is
    // plain text, not a foreign key (a target may not exist yet), so a note
    // that pointed at this one keeps a `links` row claiming `targetType:
    // 'note'` until it is next resaved. Flip those first, while the row we are
    // about to delete can still tell us which links pointed at it — a broken
    // link should show as broken the moment the note it named is gone, not
    // whenever its author happens to rewrite something else.
    await this.db
      .update(links)
      .set({ targetType: 'unresolved' })
      .where(and(eq(links.targetPath, key), sql`${links.targetType} != 'unresolved'`));

    const deleted = await this.db
      .delete(notes)
      .where(eq(notes.path, key))
      .returning({ path: notes.path });
    if (deleted.length === 0) throw new NoteNotFoundError(key);
  }

  /** Move a note, rewriting its derived rows under the new path. */
  async move(fromPath: string, toPath: string): Promise<StoredNote> {
    const from = normalizeNoteKey(fromPath);
    const to = normalizeNoteKey(toPath);
    if (from === to) return this.get(from);
    if (await this.exists(to)) throw new NoteAlreadyExistsError(to);

    const existing = await this.get(from);
    // The owner travels with the note. Without it the new row was written with
    // a NULL owner, and its links were resolved against every vault at once
    // rather than inside its own.
    // So do its authors: moving a note writes none of it.
    const saved = await this.upsert(
      to,
      toMarkdown(existing),
      existing.ownerId ?? undefined,
      existing.authors,
    );
    await this.remove(from);

    // `remove` flips every link that pointed at `from` to unresolved, still
    // naming `from`. The move's body rewrite only reaches links that spell the
    // path out; a bare `[[prerrequisitos]]` reads the same before and after,
    // so its note is never resaved and the link stays broken although the
    // target is right there. Found in production after renaming `Ideas/` to
    // `ideas/`: two of three links in a folder pointed at the old spelling.
    // Resolving them again settles each one wherever the ladder now lands.
    // Owner-scoped by the path itself: `from` is stored with its
    // owner's prefix, so no other vault can hold a link naming this string.
    const stranded = await this.db
      .selectDistinct({ sourcePath: links.sourcePath })
      .from(links)
      .where(and(eq(links.targetPath, from), eq(links.targetType, 'unresolved')));
    await this.reresolveLinksOf(
      stranded.map((r) => r.sourcePath),
      existing.ownerId ?? undefined,
    );
    return saved;
  }

  async list(filter: ListFilter = {}): Promise<NoteSummary[]> {
    const limit = Math.min(filter.limit ?? 200, 500);
    const conditions = [];

    if (filter.folder) {
      const prefix = normalizeRelativePath(filter.folder).replace(/\/+$/, '');
      conditions.push(like(notes.path, `${escapeLike(prefix)}/%`));
    }
    if (filter.status) {
      conditions.push(sql`${notes.frontmatter}->>'status' = ${filter.status}`);
    }
    if (filter.tag) {
      conditions.push(
        sql`EXISTS (SELECT 1 FROM ${tags} WHERE ${tags.notePath} = ${notes.path}
                    AND ${tags.tag} = ${filter.tag})`,
      );
    }
    if (filter.facet) {
      conditions.push(
        sql`EXISTS (SELECT 1 FROM ${facets} WHERE ${facets.notePath} = ${notes.path}
                    AND ${facets.key} = ${filter.facet.key}
                    AND ${facets.value} = ${filter.facet.value})`,
      );
    }

    return this.db
      .select({ path: notes.path, title: notes.title, updatedAt: notes.updatedAt })
      .from(notes)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(notes.updatedAt))
      .limit(limit);
  }

  /** Every link pointing at `path` — the backlinks panel and `list_links`. */
  async listBacklinks(path: string): Promise<Backlink[]> {
    const key = normalizeRelativePath(path);
    const rows = await this.db
      .select({
        sourcePath: links.sourcePath,
        targetPath: links.targetPath,
        targetType: links.targetType,
        linkKind: links.linkKind,
        alias: links.alias,
        section: links.section,
        position: links.position,
        body: notes.body,
        title: notes.title,
      })
      .from(links)
      .leftJoin(notes, eq(notes.path, links.sourcePath))
      .where(eq(links.targetPath, key))
      .orderBy(links.sourcePath, links.position);
    return rows.map(({ position, body, title, ...link }) => ({
      ...link,
      snippet: body ? linkSnippet(body, position) : '',
      ...(title ? { title } : {}),
    }));
  }

  /** Every link `path` points at — the mirror of `listBacklinks`. */
  async listOutboundLinks(path: string): Promise<Backlink[]> {
    const key = normalizeRelativePath(path);
    const rows = await this.db
      .select({
        sourcePath: links.sourcePath,
        targetPath: links.targetPath,
        targetType: links.targetType,
        linkKind: links.linkKind,
        alias: links.alias,
        section: links.section,
        title: notes.title,
      })
      .from(links)
      .leftJoin(notes, eq(notes.path, links.targetPath))
      .where(eq(links.sourcePath, key))
      .orderBy(links.position);
    return rows.map(({ title, ...link }) => ({ ...link, ...(title ? { title } : {}) }));
  }

  /** Distinct tags in use, for autocomplete and "what tags exist?" questions. */
  async listTags(): Promise<{ tag: string; count: number }[]> {
    const rows = await this.db
      .select({ tag: tags.tag, count: sql<number>`count(*)::int` })
      .from(tags)
      .groupBy(tags.tag)
      .orderBy(desc(sql`count(*)`));
    return rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
  }

  /** Facets on one note, in the order they appeared. */
  async listFacetsForNote(path: string): Promise<Facet[]> {
    const key = normalizeRelativePath(path);
    return this.db
      .select({ key: facets.key, value: facets.value, data: facets.data })
      .from(facets)
      .where(eq(facets.notePath, key))
      .orderBy(facets.key, facets.position);
  }

  /**
   * Distinct `(key, value)` pairs in use, for faceted browsing and
   * autocomplete — the mirror of `listTags`. Narrow to one `key` to browse
   * just that facet's values (e.g. every `technologies` in use).
   */
  async listFacets(key?: string): Promise<{ key: string; value: string; count: number }[]> {
    const rows = await this.db
      .select({ key: facets.key, value: facets.value, count: sql<number>`count(*)::int` })
      .from(facets)
      .where(key ? eq(facets.key, key) : undefined)
      .groupBy(facets.key, facets.value)
      .orderBy(desc(sql`count(*)`));
    return rows.map((r) => ({ key: r.key, value: r.value, count: Number(r.count) }));
  }

  /** Delete several notes at once. Used by the importer when pruning. */
  async removeMany(paths: readonly string[]): Promise<number> {
    if (paths.length === 0) return 0;
    const keys = paths.map((p) => normalizeNoteKey(p));
    const deleted = await this.db
      .delete(notes)
      .where(inArray(notes.path, keys))
      .returning({ path: notes.path });
    return deleted.length;
  }

  /**
   * The note paths, stored, that these links could resolve to inside one
   * owner's slice: the exact paths they name and the notes whose file name a
   * bare link looks for (`linkCandidates`). Reading every path of the vault
   * instead cost each write a transfer that grew with the vault.
   */
  private async candidatePaths(
    prefix: string,
    parsedLinks: readonly ParsedLink[],
    sourceLogical: string,
  ): Promise<Set<string>> {
    const { paths, names } = linkCandidates(parsedLinks, sourceLogical);
    const matches = [
      ...(paths.length > 0
        ? [
            inArray(
              notes.path,
              paths.map((p) => `${prefix}${p}`),
            ),
          ]
        : []),
      ...(names.length > 0
        ? [inArray(sql<string>`regexp_replace(${notes.path}, '^.*/', '')`, names)]
        : []),
    ];
    if (matches.length === 0) return new Set();
    const rows = await this.db
      .select({ path: notes.path })
      .from(notes)
      .where(and(prefix ? like(notes.path, `${escapeLike(prefix)}%`) : undefined, or(...matches)));
    const found = new Set(rows.map((r) => r.path));
    // The note itself, which a create is writing while this runs: a link to
    // itself resolves just as it would once the row is there.
    const own = sourceLogical.slice(sourceLogical.lastIndexOf('/') + 1);
    if (paths.includes(sourceLogical) || names.includes(own))
      found.add(`${prefix}${sourceLogical}`);
    return found;
  }

  /**
   * The candidate paths for a note's links, asked for straight away so the
   * query runs while the note itself is written — one round trip fewer on a
   * save. Nothing awaits it until `rebuildGraph`, so a write that fails first
   * must not leave its rejection unhandled; the no-op handler sees to that,
   * and `rebuildGraph` still gets the error when it awaits.
   */
  private linkIndexFor(
    path: string,
    parsedLinks: readonly ParsedLink[],
    ownerId?: string,
  ): Promise<Set<string>> {
    const prefix = ownerId && path.startsWith(`${ownerId}/`) ? `${ownerId}/` : '';
    const index = this.candidatePaths(prefix, parsedLinks, path.slice(prefix.length));
    index.catch(() => {});
    return index;
  }

  /**
   * Replace the derived rows for one note: its links, tags and facets.
   *
   * The three tables are independent: on the Neon HTTP driver, where every
   * statement is a round trip, the six statements go in one request
   * (`runStatements`); elsewhere they run side by side.
   */
  private async rebuildGraph(
    path: string,
    parsedLinks: readonly ParsedLink[],
    noteTags: readonly string[],
    noteFacets: readonly ParsedFacet[],
    ownerId?: string,
    /** From `linkIndexFor`, when the caller started it early. */
    index?: Promise<Set<string>>,
  ): Promise<void> {
    // A wikilink is written the way its author sees the path, which in a
    // multi-user database is not the way it is stored: `[[proyectos/b]]` in a
    // note kept at `alice/proyectos/a.md` means `alice/proyectos/b.md`. So the
    // resolving happens inside the owner's slice — index and source stripped of
    // the prefix on the way in, targets given it back on the way out.
    //
    // Without this, no link in the database would ever resolve, and every
    // backlink panel would sit empty for reasons nothing would report.
    const prefix = ownerId && path.startsWith(`${ownerId}/`) ? `${ownerId}/` : '';
    const stored = await (index ?? this.linkIndexFor(path, parsedLinks, ownerId));
    const noteIndex = prefix
      ? new Set([...stored].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)))
      : stored;

    const { resolved } = resolveLinks(parsedLinks, {
      sourcePath: prefix ? path.slice(prefix.length) : path,
      noteIndex,
      // Attachments are not stored yet, so every non-note target stays
      // unresolved rather than being silently mislabelled.
      attachmentIndex: new Set<string>(),
    });

    const scoped = prefix
      ? resolved.map((link) => ({
          ...link,
          sourcePath: path,
          // An unresolved target names nothing that exists, so prefixing it
          // would invent a path.
          targetPath:
            link.targetType === 'unresolved' ? link.targetPath : `${prefix}${link.targetPath}`,
        }))
      : resolved;

    await runStatements(this.db, [
      [
        this.db.delete(links).where(eq(links.sourcePath, path)),
        ...(scoped.length > 0
          ? [this.db.insert(links).values(dedupeLinks(scoped)).onConflictDoNothing()]
          : []),
      ],
      [
        this.db.delete(tags).where(eq(tags.notePath, path)),
        ...(noteTags.length > 0
          ? [
              this.db
                .insert(tags)
                .values(noteTags.map((tag) => ({ notePath: path, tag })))
                .onConflictDoNothing(),
            ]
          : []),
      ],
      [
        this.db.delete(facets).where(eq(facets.notePath, path)),
        ...(noteFacets.length > 0
          ? [
              this.db
                .insert(facets)
                .values(
                  noteFacets.map((f) => ({
                    notePath: path,
                    key: f.key,
                    value: f.value,
                    data: f.data,
                    position: f.position,
                  })),
                )
                .onConflictDoNothing(),
            ]
          : []),
      ],
    ]);
  }
}

/**
 * The links primary key is (source, target, position), but a malformed body can
 * yield two links at the same offset. Drop the duplicates rather than letting
 * the insert fail the whole write.
 */
function dedupeLinks(resolved: readonly ResolvedLink[]): ResolvedLink[] {
  const seen = new Set<string>();
  const out: ResolvedLink[] = [];
  for (const link of resolved) {
    const key = `${link.sourcePath} ${link.targetPath} ${link.position}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

/**
 * Escape LIKE wildcards so a path containing `%` or `_` stays literal.
 *
 * Backslash is Postgres's default LIKE escape, so no `ESCAPE` clause is needed.
 * Every `like()` whose pattern is built from a path goes through here: a folder
 * named `a_b` would otherwise also match `aXb`, and a delete, a move or a share
 * scoped to one would reach into the other.
 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}
