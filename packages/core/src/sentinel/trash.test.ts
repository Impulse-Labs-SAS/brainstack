import { describe, expect, it } from 'vitest';

import {
  MAX_DELETES_WITHOUT_APPROVAL,
  holdDelete,
  holdPlanDeletes,
  restoreConflicts,
} from './trash.js';

describe('holdDelete', () => {
  it('lets a single note through, recursive or not', () => {
    expect(holdDelete({ notes: 1, fromFolder: false })).toBeNull();
  });

  it('lets an empty folder through', () => {
    expect(holdDelete({ notes: 0, fromFolder: false })).toBeNull();
  });

  it('holds a folder with notes in it', () => {
    expect(holdDelete({ notes: 1, fromFolder: true })).toMatch(/folder with 1 note in it/);
    expect(holdDelete({ notes: 12, fromFolder: true })).toMatch(/12 notes/);
  });
});

describe('holdPlanDeletes', () => {
  const del = (recursive = false) => ({ action: 'delete' as const, recursive });

  it('holds every folder delete in a plan', () => {
    expect(holdPlanDeletes([{ action: 'edit' }, del(true)])).toEqual([
      { index: 1, reason: expect.stringContaining('`delete` tool') },
    ]);
  });

  it('lets up to the limit of note deletes through, and holds them all past it', () => {
    const ok = Array.from({ length: MAX_DELETES_WITHOUT_APPROVAL }, () => del());
    expect(holdPlanDeletes(ok)).toEqual([]);
    const many = [...ok, del()];
    const held = holdPlanDeletes(many);
    expect(held).toHaveLength(MAX_DELETES_WITHOUT_APPROVAL + 1);
    expect(held[0]!.reason).toMatch(/deletes 11 notes/);
  });
});

describe('restoreConflicts', () => {
  it('names the notes in the way, sorted', async () => {
    const taken = new Set(['b.md', 'a.md']);
    expect(
      await restoreConflicts({ notes: ['c.md', 'b.md', 'a.md'], folders: [] }, async (p) =>
        taken.has(p),
      ),
    ).toEqual(['a.md', 'b.md']);
  });
});
