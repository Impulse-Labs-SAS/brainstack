// Sentinel — BrainStack's engine for working with notes: it reads (the
// context behind `gather_context` and every search), places (where a new note
// goes) and writes (edits that say what changes instead of resending a note
// whole, and plans of changes checked before any of them runs). It is part of BrainStack,
// not a product of its own; the entry point `@brainstack/core/sentinel` only
// keeps it in one place.

export {
  crawlContext,
  MAX_DEPTH,
  MAX_TERMS,
  MAX_TEXT_CHARS,
  type ContextSource,
  type GatherContextInput,
  type GatherContextResult,
  type UnresolvedReference,
} from './crawl.js';
export {
  DEFAULT_MAX_CHARS,
  MAX_LINK,
  MAX_MAX_CHARS,
  describeVia,
  type ContextNote,
  type ContextVia,
  type Digest,
  type LeftOutNote,
} from './score.js';
export {
  DEFAULT_SEARCH_HITS,
  MAX_SEARCH_HITS,
  searchNotes,
  type SearchHit,
  type SearchInput,
} from './search.js';
export { type NameEntry } from './names.js';
export { provenance, type AuthorshipFacts, type Provenance } from './provenance.js';
export { placeNote, type PlaceInput, type PlaceResult, type PlacedFolder } from './place.js';
export {
  indexEdit,
  indexLine,
  indexesAbove,
  isFolderIndex,
  planReach,
  type IndexLinks,
  type IndexSlot,
  type ReachLookup,
  type ReachPlan,
  type Unreached,
} from './reach.js';
export { HOW_TO_SPLIT, NOTE_MAX_CHARS, fitsNoteLimit, noteSize, type NoteSize } from './size.js';
export {
  MAX_EDITS,
  NoteEditError,
  applyEdits,
  listSections,
  outline,
  type NoteEdit,
  type Section,
} from './edit.js';
export {
  ChangePlan,
  NotePlanError,
  indexRenameFor,
  summarizeChanges,
  touchedByMoves,
  type ChangeOutcome,
  type CheckedChange,
  type PlanLookup,
  type PlannedChange,
} from './plan.js';
export {
  MAX_DELETES_WITHOUT_APPROVAL,
  TRASH_DAYS,
  TRASH_MS,
  holdDelete,
  holdPlanDeletes,
  restoreConflicts,
  type TrashedSet,
} from './trash.js';
export {
  DEFAULT_IMPORT_FOLDER,
  DocumentImportError,
  MAX_IMPORT_NOTES,
  documentTitle,
  importedFrom,
  planDocumentImport,
  type DocumentImportInput,
  type DocumentImportPlan,
  type DocumentLookup,
  type ImportedNote,
} from './document.js';
export {
  MENTION_SNIPPET_CHARS,
  USERNAME_MAX,
  USERNAME_MIN,
  USERNAME_RULES,
  addedHandleMentions,
  findHandleMentions,
  normalizeUsername,
  suggestUsername,
  type HandleMention,
} from './handles.js';
