// Reads say which notes were imported from a document (`importedFrom`), in an
// excerpt and in a snippet alike: an assistant reads both as the user's notes.

import { describe, expect, it } from 'vitest';

import { crawlContext, type ContextSource } from './crawl.js';
import { importedMark } from './score.js';
import { searchNotes } from './search.js';

const source: ContextSource = {
  titles: async () => [
    { path: 'Docs/Orbit.md', title: 'Orbit', aliases: [] },
    { path: 'ledger.md', title: 'Ledger', aliases: [] },
  ],
  links: async () => [],
  digests: async (paths, chars) =>
    paths.map((path) => ({
      path,
      title: path === 'ledger.md' ? 'Ledger' : 'Orbit',
      body: 'pricing for the quarter\n'.slice(0, chars),
      isDecision: false,
      ...(path === 'ledger.md' ? {} : { importSource: 'Orbit.pdf' }),
    })),
  search: async () => [{ path: 'Docs/Orbit.md' }, { path: 'ledger.md' }],
};

describe('reads mark an imported note', () => {
  it('in gather_context', async () => {
    const { notes } = await crawlContext(source, { text: 'pricing' });
    expect(notes.find((n) => n.path === 'Docs/Orbit.md')?.importedFrom).toBe('Orbit.pdf');
    expect(notes.find((n) => n.path === 'ledger.md')).not.toHaveProperty('importedFrom');
  });

  it('in a search', async () => {
    const hits = await searchNotes(source, { query: 'pricing' });
    expect(hits.find((h) => h.path === 'Docs/Orbit.md')?.importedFrom).toBe('Orbit.pdf');
    expect(hits.find((h) => h.path === 'ledger.md')).not.toHaveProperty('importedFrom');
  });
});

describe('importedMark', () => {
  it('marks only a stored source that names a file', () => {
    expect(importedMark('Erebor.pdf')).toEqual({ importedFrom: 'Erebor.pdf' });
    for (const none of [undefined, null, '  ', 42, ['a.pdf']]) {
      expect(importedMark(none)).toEqual({});
    }
  });
});
