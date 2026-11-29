import { describe, expect, it } from 'vitest';

import {
  indexEdit,
  indexesAbove,
  indexLine,
  isFolderIndex,
  planReach,
  type ReachLookup,
} from './reach.js';

describe('indexesAbove', () => {
  it('lists a note’s own folder index first, then each one above', () => {
    expect(indexesAbove('orbit/ideas/lore.md')).toEqual([
      { index: 'orbit/ideas/_ideas.md', section: 'Notas' },
      { index: 'orbit/_orbit.md', section: 'Notas' },
    ]);
  });

  it('puts a folder’s index under its parent’s Subcarpetas', () => {
    expect(indexesAbove('orbit/ideas/_ideas.md')).toEqual([
      { index: 'orbit/_orbit.md', section: 'Subcarpetas' },
    ]);
  });

  it('has nothing for a note at the root', () => {
    expect(indexesAbove('loose.md')).toEqual([]);
    expect(indexesAbove('_notes.md')).toEqual([]);
  });

  it('tells a folder index from a note that only starts with an underscore', () => {
    expect(isFolderIndex('orbit/_orbit.md')).toBe(true);
    expect(isFolderIndex('orbit/_draft.md')).toBe(false);
  });
});

describe('indexEdit', () => {
  it('appends into the section when there is one, matching case and accents loosely', () => {
    expect(indexEdit('# Orbit\n\n## notas\n- [[a]]\n', 'Notas', ['- [[b]]'])).toEqual({
      op: 'append',
      text: '- [[b]]',
      section: 'notas',
    });
  });

  it('adds the section when the index has none', () => {
    expect(indexEdit('# Orbit\n', 'Subcarpetas', ['- [[x/_x]]'])).toEqual({
      op: 'append',
      text: '\n## Subcarpetas\n\n- [[x/_x]]',
    });
  });

  it('does not guess between two sections of the same name', () => {
    expect(indexEdit('## Notas\n\n## Notas\n', 'Notas', ['- [[b]]'])).toBeNull();
  });

  it('links by full path, without the extension', () => {
    expect(indexLine('orbit/aviso.md')).toBe('- [[orbit/aviso]]');
  });
});

function vault(
  bodies: Record<string, string>,
  links: Record<string, string[]> = {},
  readOnly: string[] = [],
): ReachLookup {
  return {
    hasNote: async (_o, p) => p in bodies,
    linkedFrom: async (_o, p) => links[p] ?? [],
    body: async (_o, p) => bodies[p]!,
    mayWrite: async (_o, p) => !readOnly.includes(p),
  };
}

describe('planReach', () => {
  it('links a new note nothing points at from its folder’s index', async () => {
    const plan = await planReach(
      [{ owner: 'u', path: 'orbit/aviso.md' }],
      vault({ 'orbit/_orbit.md': '# Orbit\n\n## Notas\n', 'orbit/aviso.md': 'x' }),
    );
    expect(plan).toEqual({
      links: [
        {
          owner: 'u',
          index: 'orbit/_orbit.md',
          edits: [{ op: 'append', text: '- [[orbit/aviso]]', section: 'Notas' }],
          notes: ['orbit/aviso.md'],
        },
      ],
      unreached: [],
    });
  });

  it('leaves alone a note something already links to', async () => {
    const plan = await planReach(
      [{ owner: 'u', path: 'orbit/aviso.md' }],
      vault(
        { 'orbit/_orbit.md': '# Orbit\n', 'orbit/aviso.md': 'x' },
        { 'orbit/aviso.md': ['orbit/plan.md'] },
      ),
    );
    expect(plan).toEqual({ links: [], unreached: [] });
  });

  it('climbs to the nearest index when the folder has none, in one edit for several notes', async () => {
    const plan = await planReach(
      [
        { owner: 'u', path: 'orbit/avisos/a.md' },
        { owner: 'u', path: 'orbit/avisos/b.md' },
      ],
      vault({ 'orbit/_orbit.md': '# Orbit\n', 'orbit/avisos/a.md': 'a', 'orbit/avisos/b.md': 'b' }),
    );
    expect(plan.links).toEqual([
      {
        owner: 'u',
        index: 'orbit/_orbit.md',
        edits: [{ op: 'append', text: '\n## Notas\n\n- [[orbit/avisos/a]]\n- [[orbit/avisos/b]]' }],
        notes: ['orbit/avisos/a.md', 'orbit/avisos/b.md'],
      },
    ]);
  });

  it('skips an index the caller may not write, and says when none is left', async () => {
    const plan = await planReach(
      [{ owner: 'o', path: 'orbit/shared/a.md' }],
      vault({ 'orbit/_orbit.md': '# Orbit\n', 'orbit/shared/a.md': 'a' }, {}, ['orbit/_orbit.md']),
    );
    expect(plan.links).toEqual([]);
    expect(plan.unreached).toMatchObject([{ owner: 'o', path: 'orbit/shared/a.md' }]);
  });

  it('says so for a note with no index anywhere above it', async () => {
    const plan = await planReach([{ owner: 'u', path: 'loose.md' }], vault({ 'loose.md': 'x' }));
    expect(plan.unreached[0]?.reason).toMatch(/no folder above it has an index/);
  });
});
