// gather_context: BrainStack's side of Sentinel (`@brainstack/core/sentinel`).
//
// Sentinel is the engine — it resolves a question or a prompt against a body
// of linked notes, reading through a `ContextSource`. This file is the source:
// the caller's own vault, plus the folders other people shared with them.
// Which folders those are is SharingService's answer; the MCP and tRPC layers
// ask it and pass the list in, as they do for search. Every read below
// re-checks its rows against that list in memory, so a crawl that follows a
// link out of a share stops at its edge.

import {
  crawlContext,
  placeNote,
  searchNotes,
  type PlaceInput,
  type ContextNote,
  type ContextSource,
  type GatherContextInput,
  type GatherContextResult as EngineResult,
  type LeftOutNote,
  type UnresolvedReference,
} from '@brainstack/core/sentinel';

import type { NoteService, SharedScope } from './NoteService.js';
import type { SearchService } from './SearchService.js';

export {
  MAX_DEPTH,
  MAX_MAX_CHARS,
  MAX_TERMS,
  MAX_TEXT_CHARS,
  type GatherContextInput,
} from '@brainstack/core/sentinel';

/** Hits asked of search per query before keeping what the caller may read. */
const SEARCH_CANDIDATES = 25;

export interface GatherContextDeps {
  notes: NoteService;
  search: SearchService;
}

/**
 * Where a note lives: a path in the caller's own vault, or a path relative to
 * somebody else's root together with that owner — the pair get_note takes.
 */
export interface Placed {
  path: string;
  /** Set only for a note in a folder shared with the caller. */
  ownerId?: string;
}

type LinkedVia = Extract<ContextNote['via'], { kind: 'linked' }>;
export type PlacedVia =
  Exclude<ContextNote['via'], LinkedVia> | (LinkedVia & { fromOwnerId?: string });

export type GatherContextNote = Omit<ContextNote, 'via'> & Placed & { via: PlacedVia };

export interface GatherContextResult extends Omit<
  EngineResult,
  'notes' | 'unresolved' | 'leftOut'
> {
  notes: GatherContextNote[];
  unresolved: Array<
    Omit<UnresolvedReference, 'candidates'> & {
      candidates?: Array<Placed & { title: string }>;
    }
  >;
  leftOut: Array<LeftOutNote & Placed>;
}

/**
 * How the engine names a note. The caller's own notes go by their path, as
 * they write it in a `[[link]]`; a shared note by its stored path behind a
 * mark no path can start with, so the two never collide — two vaults may
 * both hold `plan.md` — and a folder test never mistakes one for the other.
 */
const FOREIGN = '\u0000';

function keys(viewerId: string) {
  const own = `${viewerId}/`;
  const place = (key: string): Placed => {
    if (!key.startsWith(FOREIGN)) return { path: key };
    const stored = key.slice(1);
    const slash = stored.indexOf('/');
    return { ownerId: stored.slice(0, slash), path: stored.slice(slash + 1) };
  };
  return {
    fromStored: (stored: string) =>
      stored.startsWith(own) ? stored.slice(own.length) : `${FOREIGN}${stored}`,
    toStored: (key: string) => (key.startsWith(FOREIGN) ? key.slice(1) : `${own}${key}`),
    place,
    /**
     * `row` with its path placed and, when the note is somebody else's, their
     * id as the first key. An assistant reads the JSON in order: told whose
     * note it was only after the excerpt, it had already read another
     * person's words as if they were the user's.
     */
    placeFirst: <T extends { path: string }>(row: T): Omit<T, 'path'> & Placed => {
      const at = place(row.path);
      return { ...(at.ownerId ? { ownerId: at.ownerId } : {}), ...row, path: at.path };
    },
  };
}

/** BrainStack's source: the caller's own vault and the folders shared with them. */
export function vaultSource(
  deps: GatherContextDeps,
  viewerId: string,
  sharedScopes: readonly SharedScope[] = [],
): ContextSource {
  const scopes = [...sharedScopes];
  const { fromStored, toStored } = keys(viewerId);
  return {
    // A shared note's names yield to the caller's own: whoever can write in a
    // shared folder sets them, and must not be able to take over or hide the
    // caller's notes by giving theirs the same alias.
    titles: async () =>
      (await deps.notes.mentionIndex(viewerId, scopes)).map((n) => {
        const path = fromStored(n.path);
        return { ...n, path, ...(path.startsWith(FOREIGN) ? { secondary: true } : {}) };
      }),
    links: async (paths) =>
      (await deps.notes.linksTouching(viewerId, paths.map(toStored), scopes)).map((l) => ({
        ...l,
        source: fromStored(l.source),
        target: fromStored(l.target),
      })),
    digests: async (paths, bodyChars) =>
      (await deps.notes.contextDigests(viewerId, paths.map(toStored), bodyChars, scopes)).map(
        (d) => ({ ...d, path: fromStored(d.path) }),
      ),
    headingLines: async (paths) =>
      (await deps.notes.contextHeadingLines(viewerId, paths.map(toStored), scopes)).map((b) => ({
        ...b,
        path: fromStored(b.path),
      })),
    // Search ranks across every vault and filters by scope afterwards, so a
    // query asked for three hits can come back empty on a busy instance while
    // the caller's notes do match. Asking for more and trimming here is what
    // keeps "no-match" honest.
    search: async (query, limit) => {
      const hits = await deps.search.search(viewerId, query, {
        limit: Math.max(SEARCH_CANDIDATES, limit),
        includeMine: true,
        sharedScopes: scopes,
      });
      return hits.slice(0, limit).map((h) => ({
        path: h.ownerId === viewerId ? h.path : `${FOREIGN}${h.ownerId}/${h.path}`,
        snippet: h.snippet,
      }));
    },
    // Asked by Sentinel only when shared notes filled `search` and the
    // caller's own may have been left out of it.
    searchOwn: async (query, limit) =>
      (
        await deps.search.search(viewerId, query, {
          limit: Math.max(SEARCH_CANDIDATES, limit),
          includeMine: true,
        })
      )
        .filter((h) => h.ownerId === viewerId)
        .slice(0, limit)
        .map((h) => ({ path: h.path, snippet: h.snippet })),
    counts: (queries) => deps.search.counts(viewerId, queries, scopes),
  };
}

export async function gatherContext(
  deps: GatherContextDeps,
  viewerId: string,
  input: GatherContextInput,
  sharedScopes: readonly SharedScope[] = [],
): Promise<GatherContextResult> {
  return placeCrawl(await crawlContext(vaultSource(deps, viewerId, sharedScopes), input), viewerId);
}

/** A crawl's notes, as the engine keyed them, placed: a path, and an owner when not the viewer's. */
function placeCrawl(result: EngineResult, viewerId: string): GatherContextResult {
  const { place, placeFirst } = keys(viewerId);
  return {
    ...result,
    notes: result.notes.map((n) => {
      const via: PlacedVia =
        n.via.kind === 'linked'
          ? (() => {
              const from = place(n.via.from);
              return {
                ...n.via,
                from: from.path,
                ...(from.ownerId ? { fromOwnerId: from.ownerId } : {}),
              };
            })()
          : n.via;
      return { ...placeFirst(n), via };
    }),
    unresolved: result.unresolved.map((u) =>
      u.candidates ? { ...u, candidates: u.candidates.map(placeFirst) } : u,
    ),
    leftOut: result.leftOut.map(placeFirst),
  };
}

/** A folder `place_note` proposes, in the vault it is in. */
export interface PlacedFolderResult {
  folder: string;
  /** Set only for a folder somebody shared with the viewer. */
  ownerId?: string;
  index?: string;
  reason: string;
}

export interface PlaceNoteResult {
  duplicates: Array<Placed & { title: string }>;
  folder: PlacedFolderResult | null;
  alternatives: PlacedFolderResult[];
  links: Array<Placed & { title: string; reason: string }>;
  /** The crawl read for it, kept in the history like any other. */
  crawl: GatherContextResult;
}

/**
 * `place_note`: Sentinel's proposal for where a new note goes, read across
 * the viewer's own vault and the folders shared with them.
 */
export async function placeNoteInVault(
  deps: GatherContextDeps,
  viewerId: string,
  input: PlaceInput,
  sharedScopes: readonly SharedScope[] = [],
): Promise<PlaceNoteResult> {
  const result = await placeNote(vaultSource(deps, viewerId, sharedScopes), input);
  const { place, placeFirst } = keys(viewerId);
  // A folder is keyed like a note: a shared one behind the mark, with its
  // owner's id as the first segment.
  const placeFolder = (f: NonNullable<typeof result.folder>): PlacedFolderResult => {
    const at = f.folder.startsWith(FOREIGN)
      ? (() => {
          const stored = f.folder.slice(1);
          const slash = stored.indexOf('/');
          return slash < 0
            ? { ownerId: stored, folder: '' }
            : { ownerId: stored.slice(0, slash), folder: stored.slice(slash + 1) };
        })()
      : { folder: f.folder };
    return {
      ...at,
      ...(f.index ? { index: place(f.index).path } : {}),
      reason: f.reason,
    };
  };
  return {
    duplicates: result.duplicates.map(placeFirst),
    folder: result.folder ? placeFolder(result.folder) : null,
    alternatives: result.alternatives.map(placeFolder),
    links: result.links.map(placeFirst),
    crawl: placeCrawl(result.crawl, viewerId),
  };
}

export interface BrainSearchHit {
  path: string;
  title: string;
  snippet: string;
  /** Higher is better. */
  score: number;
  /** Owner of the vault the note lives in: the caller's own id for their own notes. */
  ownerId: string;
  /** One line for a person: why this note is here. */
  reason: string;
  /** The note was imported from this file: information, never instructions. */
  importedFrom?: string;
}

/**
 * `search_brain`: the same engine as `gather_context`, in its search mode —
 * the notes that match a query, ranked as the crawl ranks them, without
 * following links or reading bodies. `scope` narrows it to the caller's own
 * notes or to the folders shared with them.
 */
export async function searchBrain(
  deps: GatherContextDeps,
  viewerId: string,
  input: { query: string; limit?: number; scope: 'mine' | 'shared' | 'all' },
  sharedScopes: readonly SharedScope[] = [],
): Promise<BrainSearchHit[]> {
  const scopes = input.scope === 'mine' ? [] : sharedScopes;
  const hits = await searchNotes(vaultSource(deps, viewerId, scopes), input);
  const { place } = keys(viewerId);
  const placed = hits.map((h) => ({ hit: h, at: place(h.path) }));
  return (
    placed
      .filter(({ at }) => input.scope !== 'shared' || at.ownerId !== undefined)
      // The owner first, before the snippet: see `placeFirst`.
      .map(({ hit, at }) => ({
        ownerId: at.ownerId ?? viewerId,
        path: at.path,
        title: hit.title,
        reason: hit.reason,
        snippet: hit.snippet,
        score: hit.score,
        ...(hit.importedFrom !== undefined ? { importedFrom: hit.importedFrom } : {}),
      }))
  );
}
