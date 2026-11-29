// The reader's own notes against notes from folders shared with them. Whoever
// can write in a shared folder chooses what its notes say — how often they
// repeat a word, whether they are marked decisions — and must not be able to
// push the reader's own notes down, or out of a read altogether, by doing so.

import { describe, expect, it } from 'vitest';

import { crawlContext, type ContextSource } from './crawl.js';
import { DECISION_FACTOR, SHARED_FACTOR } from './score.js';
import { searchNotes } from './search.js';

/** A shared note's key, as BrainStack's source marks one. */
const SHARED = '\u0000other/';

interface FakeNote {
  path: string;
  title: string;
  body: string;
  isDecision?: boolean;
}

/**
 * A vault with a full-text search that ranks by how often a note repeats the
 * query's words, across own and shared notes together, as a real index would.
 */
function vault(notes: FakeNote[], { withSearchOwn = true } = {}) {
  const isShared = (p: string) => p.startsWith(SHARED);
  const repeats = (body: string, query: string) =>
    query
      .toLowerCase()
      .split(/\s+/)
      .reduce((n, w) => n + body.toLowerCase().split(w).length - 1, 0);
  const rank = (pool: FakeNote[], query: string, limit: number) =>
    pool
      .map((n) => ({ path: n.path, n: repeats(n.body, query) }))
      .filter((h) => h.n > 0)
      .sort((a, b) => b.n - a.n || a.path.localeCompare(b.path))
      .slice(0, limit)
      .map(({ path }) => ({ path }));
  const searchedOwn: string[] = [];
  const source: ContextSource = {
    titles: async () =>
      notes.map((n) => ({
        path: n.path,
        title: n.title,
        aliases: [],
        ...(isShared(n.path) ? { secondary: true } : {}),
      })),
    links: async () => [],
    digests: async (paths) =>
      notes
        .filter((n) => paths.includes(n.path))
        .map((n) => ({ path: n.path, title: n.title, body: n.body, isDecision: !!n.isDecision })),
    search: async (query, limit) => rank(notes, query, limit),
    ...(withSearchOwn
      ? {
          searchOwn: async (query: string, limit: number) => {
            searchedOwn.push(query);
            return rank(
              notes.filter((n) => !isShared(n.path)),
              query,
              limit,
            );
          },
        }
      : {}),
  };
  return { source, searchedOwn };
}

const own: FakeNote[] = [
  { path: 'ledger/plan.md', title: 'Ledger plan', body: 'The annual pricing of Ledger.' },
  { path: 'ledger/notes.md', title: 'Ledger notes', body: 'Thoughts on pricing.' },
];
/** Shared notes that say the searched words over and over, each marked a decision. */
const stuffed = (n: number): FakeNote[] =>
  Array.from({ length: n }, (_, i) => ({
    path: `${SHARED}atlas/n${i}.md`,
    title: `Atlas ${i}`,
    body: 'annual pricing '.repeat(4 + i),
    isDecision: true,
  }));

const QUESTION = { text: 'what is the annual pricing?', terms: ['annual pricing'] };

describe('own notes against shared ones', () => {
  it('keeps the own notes in a crawl however many shared notes repeat the words', async () => {
    const { source, searchedOwn } = vault([...own, ...stuffed(8)]);
    const result = await crawlContext(source, QUESTION);
    const paths = result.notes.map((n) => n.path);
    expect(paths).toContain('ledger/plan.md');
    expect(paths).toContain('ledger/notes.md');
    // Shared notes still come back — they are only weighed, not hidden.
    expect(paths.some((p) => p.startsWith(SHARED))).toBe(true);
    // The own-only search ran, because shared notes filled the hits.
    expect(searchedOwn.length).toBeGreaterThan(0);
  });

  it('ranks the best own note above any shared one that covers as much, decision or not', async () => {
    const { source } = vault([...own, ...stuffed(8)]);
    const result = await crawlContext(source, QUESTION);
    expect(result.notes[0]!.path).toBe('ledger/plan.md');
  });

  it('ranks own first in a search too', async () => {
    const { source } = vault([...own, ...stuffed(12)]);
    const hits = await searchNotes(source, { query: 'annual pricing', limit: 5 });
    expect(hits[0]!.path).toBe('ledger/plan.md');
    expect(hits.map((h) => h.path)).toContain('ledger/notes.md');
  });

  it('does not run the own-only search when the hits already hold the own notes', async () => {
    const { source, searchedOwn } = vault([...own, ...stuffed(1)]);
    await searchNotes(source, { query: 'annual pricing' });
    expect(searchedOwn).toEqual([]);
  });

  it('still lists a shared note when no own note matches', async () => {
    const { source } = vault([
      { path: 'ledger/plan.md', title: 'Ledger plan', body: 'Unrelated.' },
      ...stuffed(2),
    ]);
    const hits = await searchNotes(source, { query: 'annual pricing' });
    expect(hits.map((h) => h.path)).toEqual([`${SHARED}atlas/n1.md`, `${SHARED}atlas/n0.md`]);
  });

  it('works without searchOwn: shared hits rank apart, so the own ones that came back lead', async () => {
    const { source } = vault([...own, ...stuffed(2)], { withSearchOwn: false });
    const hits = await searchNotes(source, { query: 'annual pricing', limit: 10 });
    expect(hits[0]!.path).toBe('ledger/plan.md');
  });

  it('keeps a shared decision under an own note that covers as much', () => {
    expect(SHARED_FACTOR * DECISION_FACTOR).toBeLessThan(1);
  });

  it('lets the text name a shared note: naming outranks the weighing', async () => {
    const { source } = vault([
      ...own,
      { path: `${SHARED}atlas/roadmap.md`, title: 'Atlas roadmap', body: 'Next steps.' },
    ]);
    const result = await crawlContext(source, { text: 'open the Atlas roadmap' });
    expect(result.notes[0]).toMatchObject({ path: `${SHARED}atlas/roadmap.md`, score: 1 });
  });
});
