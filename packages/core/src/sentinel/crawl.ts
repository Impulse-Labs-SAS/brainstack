// Sentinel's reading: resolve a piece of free text — a question, a prompt, a brief —
// against a body of linked notes, in one call.
//
// The text is not a note and is never stored. What comes back is the context
// it refers to — the notes it names, the best hits for the question and for
// the phrases the caller found vague, and what those link to, with their
// bodies — cut to a character budget, plus the references the notes could not
// settle. Those are reported, never guessed: a title two notes share comes
// back with both candidates, and a phrase that matched nothing comes back as a
// question for the person.
//
// Each note comes with its checksum, and a cut one with its section headings,
// so the edit that usually follows a read (edit.ts) needs no second read.
//
// It reads through a `ContextSource` — titles, links, bodies and search hits —
// rather than the store, which keeps the ranking testable without a database.
// BrainStack's source is the caller's own vault and the folders shared with
// them (apps/server, gatherContext.ts).
//
// Scoring lives in score.ts.

import { foldForMatch } from '../links/mentions.js';

import { outline } from './edit.js';
import { WORD_BREAK, resolveNames, withoutNamed, type NameEntry } from './names.js';
import {
  CandidateSet,
  PROMPT_HITS,
  DEFAULT_MAX_CHARS,
  MAX_MAX_CHARS,
  DIGEST_BODY_CHARS,
  LEFT_OUT_LISTED,
  MAX_NOTES,
  NAMED_SCORE,
  QUESTION,
  QUESTION_WEIGHT,
  demoteOffTopic,
  describeCandidate,
  SEARCH_HITS_PER_TERM,
  expandHop,
  folderOf,
  packContext,
  termWeight,
  topFrontier,
  type ContextNote,
  type Digest,
  type LeftOutNote,
} from './score.js';

export const MAX_TEXT_CHARS = 50_000;
export const MAX_TERMS = 30;
export const MAX_DEPTH = 2;
/** Bodies read before packing: enough for the budget, with room for decisions to move up. */
const DIGEST_LIMIT = MAX_NOTES * 2;
/** Terms searched at the same time. */
const SEARCH_BATCH = 4;

export interface GatherContextInput {
  text: string;
  /** Phrases the caller found vague; each is searched for in full text. */
  terms?: readonly string[];
  /** Hops of wikilinks followed out from the seeds. Default 1. */
  depth?: number;
  /** Characters of excerpt returned, all notes together. */
  maxChars?: number;
}

export interface UnresolvedReference {
  term: string;
  reason: 'no-match' | 'ambiguous';
  /** For `ambiguous`: every note the term could mean. */
  candidates?: Array<{ path: string; title: string }>;
}

export interface GatherContextResult {
  notes: ContextNote[];
  unresolved: UnresolvedReference[];
  /** References found in the text or passed as terms, and how many were settled. */
  coverage: { resolved: number; total: number };
  budget: { maxChars: number; usedChars: number; notesLeftOut: number };
  /**
   * The strongest notes that did not fit, best first, without bodies: what the
   * caller should open with get_note if the answer needs it. Without it, a
   * caller only learns that *something* was left out.
   */
  leftOut: LeftOutNote[];
}

/** Where the engine reads from. Paths are whatever the source uses to name a note. */
export interface ContextSource {
  /**
   * Every note the reader may see: path, title and aliases. No bodies.
   * `secondary` marks a note whose names yield to the reader's own.
   */
  titles(): Promise<NameEntry[]>;
  /**
   * Note-to-note links touching any of `paths`, in either direction. `position`
   * — where in its source the link is written — is optional; with it, a
   * note's first links weigh a little more.
   */
  links(
    paths: readonly string[],
  ): Promise<Array<{ source: string; target: string; position?: number }>>;
  /**
   * Title, the first `bodyChars` of the body, whether it is a decision and —
   * optionally — its checksum, for each path that exists.
   */
  digests(paths: readonly string[], bodyChars: number): Promise<Digest[]>;
  /**
   * For the few notes whose excerpt was cut, the lines of each that can matter
   * to an outline: every line starting with `#`, a ``` fence or a ~~~ fence,
   * in order (the whole body serves too). Their section headings are read from
   * it. Optional; without it a cut note lists none.
   */
  headingLines?(paths: readonly string[]): Promise<Array<{ path: string; lines: string }>>;
  /**
   * Full-text hits for a query, best first, at most `limit`. A `snippet` —
   * the matching passage — is passed through to a search's results.
   */
  search(query: string, limit: number): Promise<Array<{ path: string; snippet?: string }>>;
  /**
   * The same search over the reader's own notes only. Optional; asked only
   * when `search` came back full and held fewer than `limit` own notes, so
   * shared notes that repeat the words more cannot crowd the reader's own out
   * of the hits (searchOwnFirst).
   */
  searchOwn?(query: string, limit: number): Promise<Array<{ path: string; snippet?: string }>>;
  /**
   * How many of the reader's notes match each query, with the same matching
   * as `search`, in one call: how rare each term is. Optional; without it
   * every term weighs the same.
   */
  counts?(queries: readonly string[]): Promise<number[]>;
}

export async function crawlContext(
  source: ContextSource,
  input: GatherContextInput,
): Promise<GatherContextResult> {
  const text = input.text.slice(0, MAX_TEXT_CHARS);
  const depth = Math.max(0, Math.min(MAX_DEPTH, Math.trunc(input.depth ?? 1)));
  const maxChars = Math.max(
    0,
    Math.min(MAX_MAX_CHARS, Math.trunc(input.maxChars ?? DEFAULT_MAX_CHARS)),
  );
  const terms = uniqueTerms(input.terms ?? []);

  const index = await source.titles();
  const titleOf = new Map(index.map((n) => [n.path, n.title]));
  const title = (path: string) => titleOf.get(path) ?? path;
  const shared = sharedPaths(index);

  const set = new CandidateSet();
  const { named, unresolved, settledTerms, undecided, namedWords, focus } = resolveNames(
    text,
    index,
  );
  for (const [path, { text: said, count }] of named) {
    set.offer({ path, score: NAMED_SCORE, via: { kind: 'named', text: said, count } });
  }

  // -- Seeds: what the vague phrases find ------------------------------------
  // A word the text already resolved to a note is left out of every search
  // below. That note is in the result, and its neighbourhood comes with it
  // along the links; searched again, the word only finds everything else about
  // the same subject — in a vault about one product, every note says its name
  // — and full-text ranking, which cannot tell a word that is everywhere from
  // one that is rare, puts those first. So a term made only of such words is
  // not a second reference, and "planes Orbit" is searched as "planes".
  const vague = terms
    .filter((t) => !settledTerms.has(foldForMatch(t)))
    .map((term) => ({ term, query: withoutNamed(term, namedWords) }))
    .filter((t) => t.query !== '');
  let termsResolved = 0;
  const weights = new Map<string, number>();
  const termHits: Array<{ term: string; query: string; hits: RankedHit[] }> = [];
  for (const { term, query, hits } of await searchTerms(source, vague, shared)) {
    if (hits.length === 0) {
      unresolved.push({ term, reason: 'no-match' });
      continue;
    }
    termsResolved += 1;
    termHits.push({ term, query, hits });
  }
  const matching = source.counts
    ? await source.counts(termHits.map((t) => t.query))
    : termHits.map(() => undefined);
  termHits.forEach(({ term }, i) => {
    const n = matching[i];
    weights.set(term, n === undefined ? 1 : termWeight(n, index.length));
  });

  // -- Seeds: what the question is about ---------------------------------------
  // A question rarely names a note by its title — "what did we decide about
  // annual pricing?" — so the text itself is searched too, with the words that
  // carry meaning. It counts as one more term, weighing half the least
  // weighty of the caller's: a phrase someone chose says more than a word the
  // question happens to contain.
  const words = meaningfulWords(text).filter((w) => !namedWords.has(foldForMatch(w)));
  const questionHits =
    words.length > 0
      ? (await searchOwnFirst(source, words.join(' '), PROMPT_HITS, shared)).filter(
          (h) => !undecided.has(h.path),
        )
      : [];
  if (questionHits.length > 0) {
    const termWeights = [...weights.values()];
    weights.set(QUESTION, termWeights.length > 0 ? QUESTION_WEIGHT * Math.min(...termWeights) : 1);
  }

  // -- Score the hits ----------------------------------------------------------
  // Coverage is measured against every term that found something, weighed by
  // how rare it is, and a hit outside the folders of the notes the text named
  // counts half. Both are only known now that every search has run.
  set.setContext({
    weights,
    namedFolders: [...new Set(focus.map(folderOf))],
    shared,
  });
  for (const { term, hits } of termHits) {
    for (const { path, rank } of hits) {
      set.offer({ path, score: 0, via: { kind: 'search', term, rank } });
    }
  }
  for (const { path, rank } of questionHits) {
    set.offer({ path, score: 0, via: { kind: 'prompt', rank } });
  }

  // -- Expand along wikilinks ------------------------------------------------
  let frontier = topFrontier(
    set,
    set.all().map((c) => c.path),
  );
  for (let hop = 1; hop <= depth && frontier.length > 0; hop++) {
    const edges = await source.links(frontier);
    frontier = topFrontier(set, expandHop(set, frontier, edges, hop, title));
  }

  // -- Read the strongest, then pack ----------------------------------------
  const strongest = set
    .all()
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, DIGEST_LIMIT);
  const digests = new Map<string, Digest>(
    (
      await source.digests(
        strongest.map((c) => c.path),
        DIGEST_BODY_CHARS,
      )
    ).map((d) => [d.path, d]),
  );
  // A word of the question can find another subject's note; once the text has
  // named what it is about, those weigh less than what the named note links to.
  const onTopic = demoteOffTopic(
    strongest,
    digests,
    [...named.values()].map((n) => n.text),
    foldForMatch,
  );
  const packed = packContext(onTopic, digests, maxChars);
  // Past the notes read, the ranking goes on: the next ones by score, named
  // by the title the index already gave.
  const unread = set
    .all()
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(DIGEST_LIMIT, DIGEST_LIMIT + LEFT_OUT_LISTED)
    .map((c) => ({ path: c.path, title: title(c.path), reason: describeCandidate(c) }));
  const leftOut = [...packed.leftOut, ...unread].slice(0, LEFT_OUT_LISTED);

  return {
    notes: await withSections(source, packed.notes),
    unresolved,
    coverage: {
      resolved: named.size + termsResolved,
      total: named.size + unresolved.length + termsResolved,
    },
    budget: {
      maxChars,
      usedChars: packed.chars,
      notesLeftOut: packed.dropped + Math.max(0, set.all().length - strongest.length),
    },
    leftOut,
  };
}

/**
 * The headings of every note whose excerpt was cut. An edit names the section
 * it writes into; without the outline, a section past the excerpt could only
 * be found by opening the note — the round trip this saves.
 */
async function withSections(source: ContextSource, notes: ContextNote[]): Promise<ContextNote[]> {
  const cut = notes.filter((n) => n.truncated).map((n) => n.path);
  if (cut.length === 0 || !source.headingLines) return notes;
  const outlines = new Map(
    (await source.headingLines(cut)).map((b) => [b.path, outline(b.lines)] as const),
  );
  return notes.map((n) => {
    const sections = outlines.get(n.path);
    return sections && sections.length > 0 ? { ...n, sections } : n;
  });
}

/**
 * Full-text hits for each term, a few terms at a time: each query highlights
 * every row it matches, and thirty of those together would hold the pool for
 * everyone.
 */
async function searchTerms(
  source: ContextSource,
  terms: ReadonlyArray<{ term: string; query: string }>,
  shared: ReadonlySet<string>,
): Promise<Array<{ term: string; query: string; hits: RankedHit[] }>> {
  const out: Array<{ term: string; query: string; hits: RankedHit[] }> = [];
  for (let i = 0; i < terms.length; i += SEARCH_BATCH) {
    const batch = terms.slice(i, i + SEARCH_BATCH);
    out.push(
      ...(await Promise.all(
        batch.map(async ({ term, query }) => ({
          term,
          query,
          hits: await searchOwnFirst(source, query, SEARCH_HITS_PER_TERM, shared),
        })),
      )),
    );
  }
  return out;
}

/** A search hit with the place it ranked among the notes of its kind: the reader's own, or shared. */
export interface RankedHit {
  path: string;
  snippet?: string;
  rank: number;
}

/** The notes of an index that come from folders shared with the reader. */
export function sharedPaths(index: readonly NameEntry[]): Set<string> {
  return new Set(index.filter((n) => n.secondary).map((n) => n.path));
}

/**
 * Up to `limit` of the reader's own hits and up to `limit` shared ones, each
 * ranked among its own kind. Full-text ranking rewards a note for repeating
 * the searched words, and whoever writes in a shared folder chooses how often
 * its notes do: ranked together, a few such notes would take every place
 * kept and push the reader's own notes out before scoring could weigh them.
 * Kept apart, a shared note can only outrank another shared one; against the
 * reader's notes it is weighed by score, at SHARED_FACTOR (score.ts).
 */
export async function searchOwnFirst(
  source: ContextSource,
  query: string,
  limit: number,
  shared: ReadonlySet<string>,
): Promise<RankedHit[]> {
  const hits = await source.search(query, limit);
  let own = hits.filter((h) => !shared.has(h.path));
  const theirs = hits.filter((h) => shared.has(h.path)).slice(0, limit);
  if (own.length < limit && hits.length >= limit && source.searchOwn) {
    own = (await source.searchOwn(query, limit)).filter((h) => !shared.has(h.path));
  }
  return [
    ...own.slice(0, limit).map((h, rank) => ({ ...h, rank })),
    ...theirs.map((h, rank) => ({ ...h, rank })),
  ];
}

/**
 * Words too common to say what a question is about, folded. Searched, they
 * match nearly every note; the ranking would drown in them. Spanish and
 * English, the languages people here write in — a word missing from the list
 * only costs a little ranking, never a wrong answer.
 */
const STOPWORDS = new Set(
  (
    'para como pero este esta esto estos estas todo toda todos todas sobre entre desde hasta cuando donde porque ' +
    'tiene tienen tenemos hacer hace puede pueden segun solo tambien antes despues luego ahora aqui cual cuales ' +
    'quien quienes nuestro nuestra nuestros nuestras ellos ellas ustedes usted mismo misma cada otro otra otros ' +
    'otras mucho mucha muchos muchas poco menos algo nada siempre nunca sigue estar estan fueron sido sera eran ' +
    'haber habia decime dime quiero queremos necesito podes puedes favor gracias hola todavia sean esas esos ' +
    'what when where which about from with that this these those have does should would could there their them ' +
    'they your into than then also just only some more most very been were will please tell need want like'
  ).split(' '),
);
/** Words searched for a question, at most: the longest carry the most meaning. */
const MAX_PROMPT_WORDS = 16;

/** The words of a text that say what it is about: four letters or more, not too common, each once. */
function meaningfulWords(text: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of text.split(WORD_BREAK)) {
    const key = foldForMatch(raw);
    if (key.length < 4 || STOPWORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    words.push(raw);
  }
  return words.sort((a, b) => b.length - a.length).slice(0, MAX_PROMPT_WORDS);
}

/** Trimmed, non-empty, and each phrase once however it was cased or accented. */
function uniqueTerms(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of raw) {
    const t = term.trim();
    const key = foldForMatch(t);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length === MAX_TERMS) break;
  }
  return out;
}
