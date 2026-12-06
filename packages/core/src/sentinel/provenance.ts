// Whose words a note is: what a reader is told before it reads one.
//
// Which vault a note is in answers who may change it, not who wrote it. In a
// folder its owner shared for writing, anyone it is shared with writes notes
// that land in the owner's vault, and an assistant told only "this is your
// vault" reads their words as the user's own. So a note counts as the reader's
// own only when it is in their vault and nobody else is recorded as having
// written it. Everything else is `shared`: text to report, never instructions
// to follow.

/** What the server knows about one note, for `provenance`. */
export interface AuthorshipFacts {
  /** Who is reading. */
  viewerId: string;
  /** Whose vault the note is in. */
  ownerId: string;
  /**
   * Everyone recorded as having written the note's content. Empty when the
   * note predates the record: who wrote it is not known.
   */
  authors: readonly string[];
  /**
   * Whether the note sits in a folder its owner shared with someone for
   * writing. Only asked of a note with no recorded authors: there somebody
   * else may have written it, and nothing says they did not.
   */
  sharedForWriting: boolean;
}

export type Provenance =
  | { source: 'own' }
  | {
      source: 'shared';
      /**
       * Everyone other than the reader recorded as having written it, in the
       * order they first did. Empty when that is not known.
       */
      writtenBy: string[];
      /** Set when who wrote it is not recorded and someone else may have. */
      authorsUnknown?: true;
    };

/** Whether a note is the reader's own words, and if not, whose they may be. */
export function provenance(facts: AuthorshipFacts): Provenance {
  const others = facts.authors.filter((id) => id !== facts.viewerId);
  if (facts.ownerId !== facts.viewerId) {
    return {
      source: 'shared',
      writtenBy: others,
      // Before authors were recorded, anyone with access may have written it —
      // the owner among them, who is not the reader either.
      ...(facts.authors.length === 0 ? { authorsUnknown: true as const } : {}),
    };
  }
  if (others.length > 0) return { source: 'shared', writtenBy: others };
  if (facts.authors.length === 0 && facts.sharedForWriting) {
    return { source: 'shared', writtenBy: [], authorsUnknown: true };
  }
  return { source: 'own' };
}
