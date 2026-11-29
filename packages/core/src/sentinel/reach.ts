// Sentinel's guarantee that a note an assistant creates can be found again by
// following links.
//
// The guide always told assistants to link a new note from its folder's index
// (`_<Folder>.md`), but nothing held them to it, and an assistant once decided
// that a notice "was not documentation" and left it out. A note nothing links
// to is reached only by searching for it: in a vault of hundreds it is lost.
// So it is not left to judgement any more: after a plan of changes runs, every
// note it created that no other note links to gets a line in the nearest index
// above it — a note under `## Notas` of its own folder's index, an index note
// under `## Subcarpetas` of its parent's. When its folder has no index, the
// nearest one further up takes it. When there is none at all, the caller is
// told, so the assistant can propose creating one.
//
// Nothing here touches a store: what exists, what links where and what an
// index says is asked of a lookup the caller implements.

import { listSections, type NoteEdit } from './edit.js';

/** Where a new note is linked from, nearest first. */
export interface IndexSlot {
  /** The index note: `a/b/_b.md`. */
  index: string;
  /** The section the link goes under. */
  section: 'Notas' | 'Subcarpetas';
}

/** What the guarantee needs to know about the vault after the plan ran. */
export interface ReachLookup {
  hasNote(owner: string, path: string): Promise<boolean>;
  /** The notes, other than `path` itself, with a link that resolves to `path`. */
  linkedFrom(owner: string, path: string): Promise<string[]>;
  /** The body of a note that exists. */
  body(owner: string, path: string): Promise<string>;
  /**
   * May whoever ran the plan write this index? A folder shared with them ends
   * somewhere, and the index above it is not theirs to edit.
   */
  mayWrite(owner: string, path: string): Promise<boolean>;
}

/** A link to add: these edits, on this index, reach these new notes. */
export interface IndexLinks {
  owner: string;
  index: string;
  edits: NoteEdit[];
  notes: string[];
}

/** A new note no index could take, and why. */
export interface Unreached {
  owner: string;
  path: string;
  reason: string;
}

export interface ReachPlan {
  links: IndexLinks[];
  unreached: Unreached[];
}

const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** `_<Folder>.md` inside `<Folder>/`: a folder's index note. */
export function isFolderIndex(path: string): boolean {
  const parts = path.split('/');
  const file = parts[parts.length - 1] ?? '';
  const folder = parts[parts.length - 2];
  return folder !== undefined && file === `_${folder}.md`;
}

/**
 * The indexes that could link a note at `path`, nearest first: for a note, its
 * own folder's and then each one above; for a folder's index, its parent's and
 * then each one above. A note at the root of the vault has none.
 */
export function indexesAbove(path: string): IndexSlot[] {
  const own = isFolderIndex(path);
  const segments = path.split('/').slice(0, own ? -2 : -1);
  const out: IndexSlot[] = [];
  for (let i = segments.length; i > 0; i--) {
    const name = segments[i - 1]!;
    out.push({
      index: `${segments.slice(0, i).join('/')}/_${name}.md`,
      // Only the nearest slot is the note's own place; any further up, the
      // note is listed like any other the index points at.
      section: own && i === segments.length ? 'Subcarpetas' : 'Notas',
    });
  }
  return out;
}

/** The wikilink a new note is listed by: its full path, so it resolves from anywhere. */
export function indexLine(path: string): string {
  return `- [[${path.replace(/\.md$/i, '')}]]`;
}

const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

/**
 * The edit that lists `lines` in `section` of an index whose body is `body`:
 * appended to that section when it has exactly one, or as a new section at the
 * end when it has none. Null when it has several, and which one is meant is
 * not this function's to guess.
 */
export function indexEdit(
  body: string,
  section: string,
  lines: readonly string[],
): NoteEdit | null {
  const matches = listSections(body).filter((s) => plain(s.heading) === plain(section));
  if (matches.length > 1) return null;
  const text = lines.join('\n');
  return matches.length === 1
    ? { op: 'append', text, section: matches[0]!.heading }
    : // The blank line keeps the new heading off the line it lands after.
      { op: 'append', text: `\n## ${section}\n\n${text}` };
}

/**
 * For the notes a plan created, the index lines that make each one reachable.
 * A note some other note already links to — its index, a note created with it,
 * anything — needs nothing.
 */
export async function planReach(
  created: ReadonlyArray<{ owner: string; path: string }>,
  lookup: ReachLookup,
): Promise<ReachPlan> {
  // Index, by owner and path, to what goes in each of its sections.
  const wanted = new Map<
    string,
    { owner: string; index: string; sections: Map<string, string[]> }
  >();
  const unreached: Unreached[] = [];
  for (const { owner, path } of created) {
    if (!(await lookup.hasNote(owner, path))) continue;
    if ((await lookup.linkedFrom(owner, path)).length > 0) continue;
    let slot: IndexSlot | undefined;
    for (const candidate of indexesAbove(path)) {
      if (
        candidate.index !== path &&
        (await lookup.hasNote(owner, candidate.index)) &&
        (await lookup.mayWrite(owner, candidate.index))
      ) {
        slot = candidate;
        break;
      }
    }
    if (!slot) {
      unreached.push({
        owner,
        path,
        reason:
          `no note links to ${path} and no folder above it has an index (_<Folder>.md): ` +
          `propose creating one, or link the note from a note that is reached`,
      });
      continue;
    }
    const k = `${owner}\u0000${slot.index}`;
    const entry = wanted.get(k) ?? { owner, index: slot.index, sections: new Map() };
    const lines = entry.sections.get(slot.section) ?? [];
    lines.push(path);
    entry.sections.set(slot.section, lines);
    wanted.set(k, entry);
  }

  const links: IndexLinks[] = [];
  for (const { owner, index, sections } of wanted.values()) {
    const body = await lookup.body(owner, index);
    const edits: NoteEdit[] = [];
    const notes: string[] = [];
    for (const [section, paths] of sections) {
      const edit = indexEdit(body, section, paths.map(indexLine));
      if (edit) {
        edits.push(edit);
        notes.push(...paths);
      } else {
        for (const path of paths) {
          unreached.push({
            owner,
            path,
            reason: `${index} has more than one "## ${section}" section; link ${base(path)} from the right one`,
          });
        }
      }
    }
    if (edits.length) links.push({ owner, index, edits, notes });
  }
  return { links, unreached };
}
