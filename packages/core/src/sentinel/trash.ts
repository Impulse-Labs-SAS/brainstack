// Sentinel's rules for taking notes away: what waits for a person before an
// assistant may delete it, and whether what is in the trash can come back.
//
// Every delete — a person's in the web app or an assistant's — puts what it
// takes in its owner's trash, where it stays `TRASH_DAYS` and can be restored
// whole. That makes a single delete something the user can undo. What it does
// not cover is the size of the mistake: an assistant that was tricked by text
// someone else wrote in a shared folder could empty a whole area of the vault
// in one call, and nobody would notice until a note was missing. So a delete
// that takes a folder with notes in it, or more than
// `MAX_DELETES_WITHOUT_APPROVAL` notes in one plan, does not run on an
// assistant's word: it becomes a request the person approves in the web app,
// like sharing a folder or moving notes into another vault.
//
// Nothing here touches a store. The caller counts what a delete would take and
// answers whether a path is taken.

import type { PlannedChange } from './plan.js';

/** Days a deleted note stays in its owner's trash before it is gone for good. */
export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * 24 * 60 * 60 * 1000;

/** Notes one assistant call may delete without the person's approval. */
export const MAX_DELETES_WITHOUT_APPROVAL = 10;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Why one delete an assistant asks for waits for the person, or null when it
 * may run. `notes` is how many notes it would take; `fromFolder` is true when
 * some of them are under the path as a folder — a single note deleted with
 * `recursive` is still a single note.
 */
export function holdDelete(d: { notes: number; fromFolder: boolean }): string | null {
  if (d.fromFolder && d.notes > 0) {
    return `it deletes a folder with ${plural(d.notes, 'note', 'notes')} in it`;
  }
  if (d.notes > MAX_DELETES_WITHOUT_APPROVAL) {
    return `it deletes ${d.notes} notes; more than ${MAX_DELETES_WITHOUT_APPROVAL} at once wait for the user`;
  }
  return null;
}

/**
 * The deletes in an assistant's plan that wait for the person, by their place
 * in the plan, each with why. Empty when the plan may run.
 *
 * A plan does not file requests: it is checked whole and runs whole, and half
 * of it waiting for a tap would leave the rest running against a vault the
 * plan did not expect. So a folder delete in a plan — which may have notes
 * moved into it by an earlier change — is sent on its own with `delete`, which
 * files the request; and a plan deleting more than the limit is refused whole.
 */
export function holdPlanDeletes(
  changes: readonly Pick<PlannedChange, 'action' | 'recursive'>[],
): Array<{ index: number; reason: string }> {
  const deletes = changes.flatMap((c, index) => (c.action === 'delete' ? [{ c, index }] : []));
  const out: Array<{ index: number; reason: string }> = [];
  const many = deletes.length > MAX_DELETES_WITHOUT_APPROVAL;
  for (const { c, index } of deletes) {
    if (c.recursive) {
      out.push({
        index,
        reason:
          'deleting a folder waits for the user’s approval: send it on its own with the `delete` tool, ' +
          'which asks them, and send the rest of the plan without it',
      });
    } else if (many) {
      out.push({
        index,
        reason:
          `this plan deletes ${deletes.length} notes; more than ${MAX_DELETES_WITHOUT_APPROVAL} at once ` +
          'wait for the user’s approval: delete their folder with the `delete` tool, which asks them, ' +
          `or send at most ${MAX_DELETES_WITHOUT_APPROVAL} deletes`,
      });
    }
  }
  return out;
}

/** What one entry of the trash holds, by logical path in its owner's vault. */
export interface TrashedSet {
  notes: readonly string[];
  /** Folders the delete removed, to stand again even when nothing lands in them. */
  folders: readonly string[];
}

/**
 * The notes in the way of restoring a trash entry: a note was created at the
 * same path since. A restore puts back the whole entry or nothing, so the
 * person moves or renames those first — a restore never overwrites.
 */
export async function restoreConflicts(
  set: TrashedSet,
  hasNote: (path: string) => Promise<boolean>,
): Promise<string[]> {
  const taken: string[] = [];
  for (const path of set.notes) if (await hasNote(path)) taken.push(path);
  return taken.sort();
}
