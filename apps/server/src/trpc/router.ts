// Root tRPC router. The web app talks to the server exclusively through this
// router; MCP clients go through the dedicated MCP transports. Both share the
// same underlying services, so behaviour stays consistent.

import { normalizeNoteKey, serializeNote, type Frontmatter } from '@brainstack/core';
import { DEFAULT_IMPORT_FOLDER, NOTE_MAX_CHARS, holdDelete } from '@brainstack/core/sentinel';
import { TRPCError, initTRPC, type AnyTRPCRouter } from '@trpc/server';
import superjson from 'superjson';
import { z } from 'zod';

import { emailField, field, frontmatterField, noteContent } from '../config/limits.js';
import { listBacklinksSafely } from '../lib/backlinks.js';
import { describeImport, planImport, writeImport } from '../services/importDocument.js';
import { approveDeleteRequest } from '../services/deleteRequests.js';
import { approveMoveRequest } from '../services/moveRequests.js';
import { approveShareRequest } from '../services/shareRequests.js';
import { normalizeFolderPath } from '../services/SharingService.js';
import { AppError, INTERNAL_MESSAGE, toAppError } from '../lib/errors.js';
import { API_KEY_SCOPES, READ_ONLY_MESSAGE, scopesAllowWrite } from '../lib/scopes.js';
import { MAX_TREE_DEPTH } from '../services/NoteService.js';
import {
  gatherContext,
  searchBrain,
  MAX_DEPTH,
  MAX_MAX_CHARS,
  MAX_TERMS,
  MAX_TEXT_CHARS,
} from '../services/gatherContext.js';

import type { TrpcContext } from './context.js';

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  errorFormatter: ({ shape, error }) => {
    // A failure nobody meant the client to read keeps its details in the
    // server log (the HTTP route's onError writes it there).
    const internal = error.code === 'INTERNAL_SERVER_ERROR' && !toAppError(error.cause);
    return {
      ...shape,
      message: internal ? INTERNAL_MESSAGE : shape.message,
      data: {
        ...shape.data,
        stack: undefined,
        appCode: toAppError(error.cause)?.code ?? (shape.data.code as string),
      },
    };
  },
});

const TRPC_CODES = {
  NOT_FOUND: 'NOT_FOUND',
  ALREADY_EXISTS: 'CONFLICT',
  CHANGED: 'CONFLICT',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  INVALID_INPUT: 'BAD_REQUEST',
  TOO_LONG: 'PAYLOAD_TOO_LARGE',
  EMPTY_TEXT: 'UNPROCESSABLE_CONTENT',
  RATE_LIMITED: 'TOO_MANY_REQUESTS',
  APPROVAL_REQUIRED: 'FORBIDDEN',
  SIGNUP_CLOSED: 'FORBIDDEN',
  UNAVAILABLE: 'PRECONDITION_FAILED',
  INTERNAL: 'INTERNAL_SERVER_ERROR',
} as const satisfies Record<AppError['code'], TRPCError['code']>;

/** `err` as the TRPCError a client should get, or `err` itself when it is no AppError. */
function toTrpcError(err: unknown): unknown {
  const known = toAppError(err);
  if (!known) return err;
  return new TRPCError({ code: TRPC_CODES[known.code], message: known.message, cause: known });
}

/**
 * Every procedure answers an AppError with its own status. The mapping used
 * to live in a helper each procedure had to remember to call; those that did
 * not turned a refusal into a 500.
 */
const mapAppErrors = t.middleware(async ({ next }) => {
  const result = await next();
  if (!result.ok) {
    const mapped = toTrpcError(result.error.cause);
    if (mapped instanceof TRPCError) throw mapped;
  }
  return result;
});
const procedure = t.procedure.use(mapAppErrors);

/** Mutations that only read: a read-only key may still call them. */
const READING_MUTATIONS = new Set(['notes.gatherContext']);

const requireUser = t.middleware(({ ctx, next, type, path }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'session required' });
  }
  // A key without `notes:write` reads and nothing else.
  if (
    type === 'mutation' &&
    !READING_MUTATIONS.has(path) &&
    ctx.principal?.kind === 'apiKey' &&
    !scopesAllowWrite(ctx.principal.apiKey.scopes)
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: READ_ONLY_MESSAGE });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

/**
 * Account management and sharing: a signed-in person, never an API key.
 *
 * A key is handed to an assistant and sits in plain text in its config file.
 * Letting it mint more keys, revoke the owner's, or invite people meant one
 * leaked key became control of the account that survived its own revocation.
 * The REST account routes already drew the same line.
 */
const requireSession = t.middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'session required' });
  }
  if (ctx.principal?.kind !== 'user') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'this needs a signed-in session, not an API key',
    });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const publicProcedure = procedure;
export const protectedProcedure = procedure.use(requireUser);
export const sessionProcedure = procedure.use(requireSession);

/** Kept for the procedures written with it; `mapAppErrors` does the mapping now. */
const wrap = async <T>(fn: () => Promise<T> | T): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    throw toTrpcError(err);
  }
};

const FrontmatterInput = frontmatterField().optional();

/**
 * A note with the markdown the editor shows: its frontmatter written as YAML
 * by the same serializer the server saves with. The web app used to rebuild
 * it as `key: <JSON>` lines, which turned lists into `["a","b"]` and wrote a
 * value needing quotes as YAML that no longer parsed.
 */
const withMarkdown = <T extends { frontmatter: Frontmatter; body: string }>(note: T) => ({
  ...note,
  markdown: serializeNote(note.frontmatter, note.body),
});

/** A logged-in context: `protectedProcedure` has already rejected the alternative. */
type AuthedContext = TrpcContext & { user: NonNullable<TrpcContext['user']> };

/**
 * Which vault a request is about.
 *
 * Almost every request means "mine", so `ownerId` is optional and defaults to
 * the caller. Naming somebody else's id is how a shared folder is addressed:
 * paths are always relative to that person's root, never to yours.
 */
const OwnerInput = field().min(1).optional();
const ownerOf = (ctx: AuthedContext, ownerId?: string): string => ownerId ?? ctx.user.id;

/**
 * The write guard, shared by every mutation that takes a path.
 *
 * Two questions, not one. First: may this user write here — which since the
 * permission column can be yes in somebody else's vault.
 *
 * Second, and only when writing into your own vault: does the path name a
 * folder somebody shared with you? Then it is ambiguous — "impulse-labs/x.md"
 * could mean your folder or theirs — and it used to be resolved silently in
 * favour of yours, creating a private copy of a shared folder. Saying `ownerId`
 * removes the ambiguity, which is why the check does not apply once it is
 * given.
 *
 * `ctx.sharedRoots()` is memoised per request, so a move checking both of its
 * ends still costs a single query.
 */
const assertWritable = async (
  ctx: AuthedContext,
  ownerId: string,
  path: string,
  /** True when the request named an owner. See below. */
  ownerWasNamed: boolean,
): Promise<void> => {
  await ctx.sharing.assertCanWrite(ctx.user.id, ownerId, path);
  if (!ownerWasNamed) {
    await ctx.sharing.assertNotShadowingShare(ctx.user.id, path, await ctx.sharedRoots());
  }
};

/** The mention service, or a refusal on an app built without one. */
const mentionsOf = (ctx: AuthedContext) => {
  if (!ctx.mentions) throw new AppError('mentions are not available', 'UNAVAILABLE', 503);
  return ctx.mentions;
};

export const appRouter = t.router({
  auth: t.router({
    me: t.procedure.query(({ ctx }) => ({ user: ctx.user })),
    updateProfile: sessionProcedure
      .input(z.object({ displayName: z.string().max(120) }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => ({
          user: await ctx.auth.updateProfile(ctx.user.id, { displayName: input.displayName }),
        })),
      ),
  }),
  notes: t.router({
    get: protectedProcedure
      .input(
        z.object({
          path: field().min(1),
          ownerId: OwnerInput,
          /** The note page, not a peek or a preview: a mention of the caller in it is read. */
          opened: z.boolean().optional(),
        }),
      )
      .query(async ({ ctx, input }) =>
        wrap(async () => {
          const owner = ownerOf(ctx, input.ownerId);
          await ctx.sharing.assertCanRead(ctx.user.id, owner, input.path);
          const note = await ctx.notes.get(owner, input.path);
          // Opened by a person: whatever mentioned them in it has been read.
          if (input.opened) await ctx.mentions?.markRead(ctx.user.id, owner, [note.path]);
          // The editor's size meter: the length an assistant may write a note to.
          return { ...withMarkdown(note), maxChars: NOTE_MAX_CHARS };
        }),
      ),
    list: protectedProcedure
      .input(
        z
          .object({
            folder: field().optional(),
            tag: field().optional(),
            facetKey: field().optional(),
            facetValue: field().optional(),
            status: field().optional(),
            limit: z.number().int().min(1).max(500).optional(),
          })
          .optional(),
      )
      .query(({ ctx, input }) => {
        const { facetKey, facetValue, ...rest } = input ?? {};
        const facet = facetKey && facetValue ? { key: facetKey, value: facetValue } : undefined;
        return ctx.notes.list(ctx.user.id, { ...rest, ...(facet ? { facet } : {}) });
      }),
    create: protectedProcedure
      .input(
        z.object({
          path: field().min(1),
          content: noteContent(),
          frontmatter: FrontmatterInput,
          ownerId: OwnerInput,
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const owner = ownerOf(ctx, input.ownerId);
          await assertWritable(ctx, owner, input.path, input.ownerId !== undefined);
          return ctx.notes.create(owner, input.path, input.content, input.frontmatter);
        }),
      ),
    update: protectedProcedure
      .input(
        z.object({
          path: field().min(1),
          content: noteContent(),
          ownerId: OwnerInput,
          /** The checksum the client read; the save is refused if the note moved on. */
          expectedChecksum: field().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const owner = ownerOf(ctx, input.ownerId);
          await assertWritable(ctx, owner, input.path, input.ownerId !== undefined);
          return ctx.notes.update(owner, input.path, input.content, {
            ...(input.expectedChecksum ? { expectedChecksum: input.expectedChecksum } : {}),
          });
        }),
      ),
    // Own vault only, like `related`: a mention across a share would read, and
    // rewrite, bodies the grant never covered.
    unlinkedMentions: protectedProcedure
      .input(z.object({ path: field().min(1) }))
      .query(({ ctx, input }) => wrap(() => ctx.notes.unlinkedMentions(ctx.user.id, input.path))),
    // The caller's own vault and the folders shared with them: the crawl
    // re-checks every row against those, so it stops at a share's edge.
    gatherContext: protectedProcedure
      .input(
        z.object({
          text: z.string().min(1).max(MAX_TEXT_CHARS),
          terms: z.array(z.string().min(1).max(200)).max(MAX_TERMS).optional(),
          depth: z.number().int().min(0).max(MAX_DEPTH).optional(),
          maxChars: z.number().int().min(500).max(MAX_MAX_CHARS).optional(),
        }),
      )
      // A mutation although it writes nothing: a query travels as a GET with
      // its input in the URL, and a long brief would hit the header limit
      // (414/431) before ever reaching the handler.
      .mutation(({ ctx, input }) =>
        wrap(async () => {
          const sharedScopes = (await ctx.sharedRoots()).map((r) => ({
            ownerId: r.ownerId,
            folderPath: r.folderPath,
          }));
          const result = await gatherContext(
            { notes: ctx.notes, search: ctx.search },
            ctx.user.id,
            input,
            sharedScopes,
          );
          const key = ctx.principal?.kind === 'apiKey' ? ctx.principal.apiKey : null;
          const crawlId = await ctx.crawls.record(ctx.user.id, {
            source: key ? 'assistant' : 'web',
            clientRef: key?.id ?? null,
            text: input.text,
            result,
          });
          // The id lets the Sentinel view mark this crawl as the one playing.
          return { ...result, crawlId };
        }),
      ),
    linkMentions: protectedProcedure
      .input(z.object({ sourcePath: field().min(1), targetPath: field().min(1) }))
      .mutation(({ ctx, input }) =>
        wrap(() => ctx.notes.linkMentions(ctx.user.id, input.sourcePath, input.targetPath)),
      ),
    remove: protectedProcedure
      .input(
        z.object({
          path: field().min(1),
          recursive: z.boolean().optional(),
          ownerId: OwnerInput,
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const owner = ownerOf(ctx, input.ownerId);
          await assertWritable(ctx, owner, input.path, input.ownerId !== undefined);
          // An API key is an assistant's credential: its large deletes wait
          // for the person, as they do over MCP. A signed-in person is not held.
          if (ctx.principal?.kind !== 'user') {
            const hold = holdDelete(
              await ctx.notes.deleteScope(owner, input.path, input.recursive ?? false),
            );
            if (hold) {
              throw new AppError(
                `Not deleted: ${hold}. Deleting it needs a signed-in session in the web app.`,
                'APPROVAL_REQUIRED',
                403,
              );
            }
          }
          return ctx.notes.remove(owner, input.path, {
            ...(input.recursive !== undefined ? { recursive: input.recursive } : {}),
            by: { userId: ctx.user.id },
          });
        }),
      ),
    move: protectedProcedure
      .input(z.object({ from: field().min(1), to: field().min(1), ownerId: OwnerInput }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          // One owner for both ends: a move stays inside a single vault, and
          // both paths are read against the same root.
          const owner = ownerOf(ctx, input.ownerId);
          await assertWritable(ctx, owner, input.from, input.ownerId !== undefined);
          await assertWritable(ctx, owner, input.to, input.ownerId !== undefined);
          return ctx.notes.move(owner, input.from, input.to);
        }),
      ),
    /**
     * Move a note or folder into another person's vault.
     *
     * Separate from `move` because the permission question is different: you
     * must be allowed to take it from where it is *and* to put it where it is
     * going, and those are two different grants.
     */
    // A person in the web app, never an API key: this changes who owns the
    // notes, and the previous owner cannot undo it.
    moveToOwner: sessionProcedure
      .input(
        z.object({
          from: field().min(1),
          fromOwnerId: OwnerInput,
          to: field().min(1),
          toOwnerId: field().min(1),
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const fromOwner = ownerOf(ctx, input.fromOwnerId);
          // Taking something out is a write on the source, not a read.
          await assertWritable(ctx, fromOwner, input.from, input.fromOwnerId !== undefined);
          await assertWritable(ctx, input.toOwnerId, input.to, true);
          return ctx.notes.moveAcrossVaults({
            fromOwnerId: fromOwner,
            fromPath: input.from,
            toOwnerId: input.toOwnerId,
            toPath: input.to,
            viewerId: ctx.user.id,
            viewerScopes: (await ctx.sharedRoots()).map((r) => ({
              ownerId: r.ownerId,
              folderPath: r.folderPath,
            })),
          });
        }),
      ),
    createFolder: protectedProcedure
      .input(z.object({ path: field().min(1), ownerId: OwnerInput }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const owner = ownerOf(ctx, input.ownerId);
          await assertWritable(ctx, owner, input.path, input.ownerId !== undefined);
          return ctx.notes.createFolder(owner, input.path);
        }),
      ),
    /**
     * A document — a PDF, a Word file, plain text — as notes. The web app reads
     * the file in the browser and sends its text as Markdown; Sentinel decides
     * the notes (`planDocumentImport`). With `dryRun`, says what it would create
     * and writes nothing, for the person to confirm.
     */
    importDocument: protectedProcedure
      .input(
        z.object({
          fileName: field().min(1),
          /** The folder it is imported into; '' is the root. */
          folder: field(),
          markdown: noteContent(),
          title: field().optional(),
          /** Size of the original file: a lot of file with little text in it is a scan. */
          fileBytes: z.number().int().nonnegative().optional(),
          ownerId: OwnerInput,
          dryRun: z.boolean().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const owner = ownerOf(ctx, input.ownerId);
          const named = input.ownerId !== undefined;
          // Before the plan reads which names are taken in that vault.
          await assertWritable(ctx, owner, input.folder || DEFAULT_IMPORT_FOLDER, named);
          const plan = await planImport(ctx.notes, owner, {
            markdown: input.markdown,
            fileName: input.fileName,
            folder: input.folder,
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.fileBytes !== undefined ? { fileBytes: input.fileBytes } : {}),
          });
          await assertWritable(ctx, owner, plan.entry, named);
          if (!input.dryRun) await writeImport(ctx.notes, owner, plan);
          return { saved: !input.dryRun, ...describeImport(plan) };
        }),
      ),
    tree: protectedProcedure
      .input(
        z
          .object({
            path: field().optional(),
            depth: z.number().int().min(1).max(MAX_TREE_DEPTH).optional(),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) =>
        wrap(() => ctx.notes.listTree(ctx.user.id, input?.path, input?.depth)),
      ),
    decisions: protectedProcedure
      .input(
        z
          .object({
            folder: field().optional(),
            limit: z.number().int().min(1).max(500).optional(),
          })
          .optional(),
      )
      .query(({ ctx, input }) => ctx.notes.listDecisions(ctx.user.id, input ?? {})),
    backlinks: protectedProcedure
      .input(z.object({ path: field().min(1), ownerId: OwnerInput }))
      .query(async ({ ctx, input }) => {
        const owner = ownerOf(ctx, input.ownerId);
        await ctx.sharing.assertCanRead(ctx.user.id, owner, input.path);
        // Not just `ctx.notes.listLinks`: that call is owner-scoped, not
        // permission-aware, and would name a backlink's source even when it
        // sits in a folder this caller was never granted.
        return listBacklinksSafely(ctx.user.id, owner, input.path, {
          notes: ctx.notes,
          crossOwner: ctx.crossOwner,
        });
      }),
    graph: protectedProcedure
      .input(z.object({ scope: z.enum(['mine', 'shared', 'all']).optional() }).optional())
      .query(async ({ ctx, input }) => {
        const scope = input?.scope ?? 'mine';
        const sharedScopes =
          scope !== 'mine'
            ? (await ctx.sharedRoots()).map((r) => ({
                ownerId: r.ownerId,
                folderPath: r.folderPath,
              }))
            : [];
        return ctx.notes.graph(ctx.user.id, { sharedScopes });
      }),
    // Own vault only: affinity across shared folders would name topics and
    // notes the grant never covered. See NoteService.affinity.
    affinity: protectedProcedure.query(({ ctx }) => ctx.notes.affinity(ctx.user.id)),
    outboundLinks: protectedProcedure
      .input(z.object({ path: field().min(1), ownerId: OwnerInput }))
      .query(async ({ ctx, input }) => {
        const owner = ownerOf(ctx, input.ownerId);
        await ctx.sharing.assertCanRead(ctx.user.id, owner, input.path);
        // For your own notes, same as `linksForOwner`'s masking already does
        // for a shared one — an unreadable target comes back as unresolved
        // rather than naming a path outside the grant.
        return ctx.user.id === owner
          ? ctx.notes.listOutboundLinks(owner, input.path)
          : ctx.crossOwner.linksForOwner(ctx.user.id, owner, input.path);
      }),
    related: protectedProcedure
      .input(
        z.object({
          path: field().min(1),
          ownerId: OwnerInput,
          scope: z.enum(['mine', 'shared', 'all']).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }),
      )
      .query(async ({ ctx, input }) => {
        const owner = ownerOf(ctx, input.ownerId);
        await ctx.sharing.assertCanRead(ctx.user.id, owner, input.path);
        const scope = input.scope ?? 'mine';
        const sharedScopes =
          scope !== 'mine'
            ? (await ctx.sharedRoots()).map((r) => ({
                ownerId: r.ownerId,
                folderPath: r.folderPath,
              }))
            : [];
        return ctx.notes.listRelated(ctx.user.id, input.path, {
          ownerId: owner,
          sharedScopes,
          limit: input.limit,
        });
      }),
    facetsForNote: protectedProcedure
      .input(z.object({ path: field().min(1), ownerId: OwnerInput }))
      .query(async ({ ctx, input }) => {
        const owner = ownerOf(ctx, input.ownerId);
        await ctx.sharing.assertCanRead(ctx.user.id, owner, input.path);
        return ctx.notes.listFacetsForNote(owner, input.path);
      }),
    facets: protectedProcedure
      .input(z.object({ key: field().optional() }).optional())
      .query(({ ctx, input }) => ctx.notes.listFacets(ctx.user.id, input?.key)),
    tags: protectedProcedure.query(({ ctx }) => ctx.notes.listTags(ctx.user.id)),
    getForOwner: protectedProcedure
      .input(
        z.object({
          ownerId: field().min(1),
          path: field().min(1),
          /** As in `get`: the note page, so a mention of the caller in it is read. */
          opened: z.boolean().optional(),
        }),
      )
      .query(async ({ ctx, input }) =>
        wrap(async () => {
          const note = await ctx.crossOwner.getNote(ctx.user.id, input.ownerId, input.path);
          if (input.opened) await ctx.mentions?.markRead(ctx.user.id, input.ownerId, [note.path]);
          return { ...withMarkdown(note), maxChars: NOTE_MAX_CHARS };
        }),
      ),
    treeForOwner: protectedProcedure
      .input(
        z.object({
          ownerId: field().min(1),
          path: field().min(1),
          depth: z.number().int().min(1).max(MAX_TREE_DEPTH).optional(),
        }),
      )
      .query(async ({ ctx, input }) =>
        wrap(() => ctx.crossOwner.listTree(ctx.user.id, input.ownerId, input.path, input.depth)),
      ),
    linksForOwner: protectedProcedure
      .input(z.object({ ownerId: field().min(1), path: field().min(1) }))
      .query(({ ctx, input }) =>
        wrap(() => ctx.crossOwner.linksForOwner(ctx.user.id, input.ownerId, input.path)),
      ),
  }),
  search: t.router({
    query: protectedProcedure
      .input(
        z.object({
          query: field().min(1),
          limit: z.number().int().min(1).max(50).optional(),
          scope: z.enum(['mine', 'shared', 'all']).optional(),
        }),
      )
      .query(async ({ ctx, input }) => {
        const scope = input.scope ?? 'mine';
        const sharedScopes =
          scope !== 'mine'
            ? (await ctx.sharedRoots()).map((r) => ({
                ownerId: r.ownerId,
                folderPath: r.folderPath,
              }))
            : [];
        // The engine gather_context and search_brain use: one ranking for
        // every search, so the palette never disagrees with the assistant.
        return searchBrain(
          { notes: ctx.notes, search: ctx.search },
          ctx.user.id,
          { query: input.query, limit: input.limit, scope },
          sharedScopes,
        );
      }),
  }),
  sharing: t.router({
    listSharedWithMe: protectedProcedure.query(({ ctx }) =>
      ctx.sharing.listSharedRoots(ctx.user.id),
    ),
    listMyShares: protectedProcedure.query(({ ctx }) => ctx.sharing.listMyShares(ctx.user.id)),
    /** Folders shared with this user that wait for their answer. */
    listPendingShares: protectedProcedure.query(({ ctx }) =>
      ctx.sharing.listPendingShares(ctx.user.id),
    ),
    /** Accept or turn down a folder shared with this user. */
    respondToShare: sessionProcedure
      .input(
        z.object({
          ownerId: field().min(1),
          folderPath: field().min(1),
          accept: z.boolean(),
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const params = {
            userId: ctx.user.id,
            ownerId: input.ownerId,
            folderPath: input.folderPath,
          };
          if (input.accept) await ctx.sharing.acceptShare(params);
          else await ctx.sharing.declineShare(params);
          return { ok: true };
        }),
      ),
    /**
     * Change what a member of a folder may do. New people are reached through
     * an invitation (`createInvite`), never by email here: answering "no user
     * with that email" told anyone signed in which addresses have an account.
     * Whether the address has no account or is just not a member of this
     * folder, the answer is the same.
     */
    shareWithUser: sessionProcedure
      .input(
        z.object({
          folderPath: field().min(1),
          email: emailField(),
          permission: z.enum(['read', 'write']).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const folderPath = normalizeFolderPath(input.folderPath);
          const target = await ctx.auth.findUserByEmail(input.email);
          const members = target ? await ctx.sharing.listMyShares(ctx.user.id) : [];
          const member = members.find(
            (m) => m.userId === target?.id && m.folderPath === folderPath,
          );
          if (!target || !member) {
            throw new AppError(
              'that address is not a member of this folder; send an invitation instead',
              'NOT_FOUND',
              404,
            );
          }
          const id = await ctx.sharing.grant({
            ownerId: ctx.user.id,
            sharedWithUserId: target.id,
            folderPath,
            grantedBy: ctx.user.id,
            permission: input.permission,
          });
          return { id, sharedWithUserId: target.id, permission: input.permission ?? 'read' };
        }),
      ),
    revoke: sessionProcedure
      .input(
        z.object({
          folderPath: field().min(1),
          sharedWithUserId: field().min(1),
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          await ctx.sharing.revoke({
            ownerId: ctx.user.id,
            sharedWithUserId: input.sharedWithUserId,
            folderPath: input.folderPath,
          });
          return { ok: true };
        }),
      ),
    createInvite: sessionProcedure
      .input(
        z.object({
          folderPath: field().min(1),
          mode: z.enum(['email', 'link']),
          inviteeEmail: emailField().optional(),
          permission: z.enum(['read', 'write']).optional(),
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          const inv = await ctx.invites.create({
            ownerId: ctx.user.id,
            folderPath: input.folderPath,
            mode: input.mode,
            inviteeEmail: input.inviteeEmail,
            permission: input.permission,
          });
          // En email mode no devolvemos el token (ya fue enviado por mail).
          return input.mode === 'link'
            ? inv
            : {
                inviteId: inv.inviteId,
                mode: inv.mode,
                acceptUrl: null as string | null,
                expiresAt: inv.expiresAt,
                token: null as string | null,
              };
        }),
      ),
    /** Shares an assistant asked for, waiting for this user's approval. */
    listShareRequests: sessionProcedure.query(async ({ ctx }) => {
      const requests = await ctx.sharing.listShareRequests(ctx.user.id);
      const names = await ctx.crawls.clientNames(
        ctx.user.id,
        requests.map((r) => r.requestedBy),
      );
      return requests.map(({ requestedBy, ...r }) => ({
        ...r,
        requestedBy: requestedBy ? (names.get(requestedBy) ?? 'an assistant') : null,
      }));
    }),
    approveShareRequest: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(() =>
          approveShareRequest(
            { sharing: ctx.sharing, invites: ctx.invites, auth: ctx.auth },
            ctx.user.id,
            input.id,
          ),
        ),
      ),
    rejectShareRequest: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          await ctx.sharing.takeShareRequest(ctx.user.id, input.id);
          return { ok: true };
        }),
      ),
    /**
     * Moves into another vault an assistant asked for, waiting for this user's
     * approval. Owners are named, because the move gives notes to one of them.
     */
    listMoveRequests: sessionProcedure.query(async ({ ctx }) => {
      const requests = await ctx.sharing.listMoveRequests(ctx.user.id);
      const names = await ctx.crawls.clientNames(
        ctx.user.id,
        requests.map((r) => r.requestedBy),
      );
      const ownerIds = [...new Set(requests.flatMap((r) => [r.fromOwnerId, r.toOwnerId]))];
      const owners = new Map<string, string>();
      for (const id of ownerIds) {
        if (id === ctx.user.id) continue;
        const user = await ctx.auth.findUserById(id);
        owners.set(id, user?.displayName || user?.email || 'someone');
      }
      const label = (id: string) => (id === ctx.user.id ? null : (owners.get(id) ?? 'someone'));
      return requests.map(({ requestedBy, ...r }) => ({
        ...r,
        fromOwner: label(r.fromOwnerId),
        toOwner: label(r.toOwnerId),
        requestedBy: requestedBy ? (names.get(requestedBy) ?? 'an assistant') : null,
      }));
    }),
    approveMoveRequest: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(() =>
          approveMoveRequest({ sharing: ctx.sharing, notes: ctx.notes }, ctx.user.id, input.id),
        ),
      ),
    rejectMoveRequest: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          await ctx.sharing.takeMoveRequest(ctx.user.id, input.id);
          return { ok: true };
        }),
      ),
    /** Leave a folder somebody shared with me; `block` refuses their shares from now on. */
    leave: sessionProcedure
      .input(
        z.object({
          ownerId: field().min(1),
          folderPath: field().min(1),
          block: z.boolean().optional(),
        }),
      )
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          await ctx.sharing.leave({ userId: ctx.user.id, ...input });
          return { ok: true };
        }),
      ),
    listBlocked: sessionProcedure.query(({ ctx }) => ctx.sharing.listBlocked(ctx.user.id)),
    unblock: sessionProcedure
      .input(z.object({ ownerId: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          await ctx.sharing.unblock(ctx.user.id, input.ownerId);
          return { ok: true };
        }),
      ),
    listPendingInvites: protectedProcedure.query(({ ctx }) => ctx.invites.listPending(ctx.user.id)),
    revokeInvite: sessionProcedure
      .input(z.object({ inviteId: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          await ctx.invites.revoke(ctx.user.id, input.inviteId);
          return { ok: true };
        }),
      ),
    acceptInvite: sessionProcedure
      .input(z.object({ token: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(() =>
          ctx.invites.accept({
            token: input.token,
            user: { id: ctx.user.id, email: ctx.user.email },
          }),
        ),
      ),
  }),
  /**
   * The trash: what every delete took, kept for the owner to restore. Only a
   * signed-in person looks at it or acts on it — emptying it is the one thing
   * here that cannot be undone, and restoring is the owner's call.
   */
  trash: t.router({
    list: sessionProcedure.query(async ({ ctx }) => {
      const entries = await ctx.notes.listTrash(ctx.user.id);
      const names = await ctx.crawls.clientNames(
        ctx.user.id,
        entries.map((e) => e.requestedBy),
      );
      const people = new Map<string, string>();
      for (const id of new Set(entries.map((e) => e.deletedBy))) {
        if (!id || id === ctx.user.id) continue;
        const user = await ctx.auth.findUserById(id);
        people.set(id, user?.displayName || user?.email || 'someone');
      }
      return entries.map(({ requestedBy, deletedBy, ...e }) => ({
        ...e,
        /** Null when it was the owner; otherwise who, in a folder the owner shares. */
        deletedBy: deletedBy && deletedBy !== ctx.user.id ? (people.get(deletedBy) ?? 'someone') : null,
        requestedBy: requestedBy ? (names.get(requestedBy) ?? 'an assistant') : null,
      }));
    }),
    contents: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .query(async ({ ctx, input }) =>
        wrap(() => ctx.notes.trashContents(ctx.user.id, input.id)),
      ),
    restore: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(() => ctx.notes.restoreFromTrash(ctx.user.id, input.id)),
      ),
    discard: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          await ctx.notes.discardFromTrash(ctx.user.id, input.id);
          return { ok: true };
        }),
      ),
    empty: sessionProcedure.mutation(async ({ ctx }) =>
      wrap(async () => ({ removed: await ctx.notes.emptyTrash(ctx.user.id) })),
    ),
    /**
     * Folder deletes an assistant asked for, waiting for this user's approval.
     * Owners are named, because the folder may be in somebody else's vault.
     */
    listDeleteRequests: sessionProcedure.query(async ({ ctx }) => {
      const requests = await ctx.sharing.listDeleteRequests(ctx.user.id);
      const names = await ctx.crawls.clientNames(
        ctx.user.id,
        requests.map((r) => r.requestedBy),
      );
      const owners = new Map<string, string>();
      for (const id of new Set(requests.map((r) => r.ownerId))) {
        if (id === ctx.user.id) continue;
        const user = await ctx.auth.findUserById(id);
        owners.set(id, user?.displayName || user?.email || 'someone');
      }
      return requests.map(({ requestedBy, ...r }) => ({
        ...r,
        owner: r.ownerId === ctx.user.id ? null : (owners.get(r.ownerId) ?? 'someone'),
        requestedBy: requestedBy ? (names.get(requestedBy) ?? 'an assistant') : null,
      }));
    }),
    approveDeleteRequest: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(() =>
          approveDeleteRequest({ sharing: ctx.sharing, notes: ctx.notes }, ctx.user.id, input.id),
        ),
      ),
    rejectDeleteRequest: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) =>
        wrap(async () => {
          await ctx.sharing.takeDeleteRequest(ctx.user.id, input.id);
          return { ok: true };
        }),
      ),
  }),
  apiKeys: t.router({
    list: sessionProcedure.query(({ ctx }) => ctx.apiKeys.list(ctx.user.id)),
    create: sessionProcedure
      .input(
        z.object({
          name: z.string().min(1).max(80),
          // Read only is `['notes:read']`; nothing, or `notes:write`, is full access.
          scopes: z.array(z.enum(API_KEY_SCOPES)).max(API_KEY_SCOPES.length).optional(),
        }),
      )
      .mutation(({ ctx, input }) =>
        ctx.apiKeys.create(ctx.user.id, input.name, input.scopes ?? []),
      ),
    revoke: sessionProcedure
      .input(z.object({ id: field().min(1) }))
      .mutation(async ({ ctx, input }) => {
        await wrap(() => ctx.apiKeys.revoke(input.id, ctx.user.id));
        return { ok: true };
      }),
  }),
  // The AI clients a person let in through this server's OAuth provider, and
  // the way to cut one off. A person's own decision, so a session only.
  connectedClients: t.router({
    list: sessionProcedure.query(({ ctx }) =>
      ctx.oauth ? ctx.oauth.listConnectedClients(ctx.user.id) : [],
    ),
    disconnect: sessionProcedure
      .input(z.object({ clientId: field().min(1) }))
      .mutation(async ({ ctx, input }) => {
        await ctx.oauth?.disconnectClient(ctx.user.id, input.clientId);
        return { ok: true };
      }),
  }),
  // The caller's own crawls only: whoever shared a folder with them never sees
  // what they asked.
  crawls: t.router({
    list: protectedProcedure
      .input(z.object({ limit: z.number().int().min(1).max(50).optional() }).optional())
      .query(async ({ ctx, input }) => ({
        enabled: ctx.crawls.enabled,
        // Ages are told against the server's clock, the one `createdAt` comes from.
        now: Date.now(),
        items: await ctx.crawls.list(ctx.user.id, input?.limit),
      })),
    get: protectedProcedure
      .input(z.object({ id: z.string().min(1).max(64) }))
      .query(({ ctx, input }) => wrap(() => ctx.crawls.get(ctx.user.id, input.id))),
  }), // `@username` mentions. Usernames are the account's own, so setting one
  // takes a session; reading who can be mentioned in a note takes being able
  // to read the note.
  mentions: t.router({
    me: sessionProcedure.query(async ({ ctx }) => ({
      username: await mentionsOf(ctx).ensureUsername(ctx.user.id),
    })),
    setUsername: sessionProcedure
      .input(z.object({ username: field().min(1) }))
      .mutation(async ({ ctx, input }) => ({
        username: await mentionsOf(ctx).setUsername(ctx.user.id, input.username),
      })),
    /** Who `@` may suggest in a note: the people who can read it, the caller left out. */
    people: protectedProcedure
      .input(z.object({ path: field().min(1), ownerId: OwnerInput }))
      .query(async ({ ctx, input }) => {
        const owner = ownerOf(ctx, input.ownerId);
        await ctx.sharing.assertCanRead(ctx.user.id, owner, input.path);
        const readers = await ctx.sharing.readersOf(owner, input.path);
        return mentionsOf(ctx).people(readers.filter((id) => id !== ctx.user.id));
      }),
    /**
     * The mentions the caller wrote in a note, with whether each was read.
     * Only their own: being able to read the note does not show who else
     * mentioned whom in it, or who has opened it.
     */
    sentIn: protectedProcedure
      .input(z.object({ path: field().min(1), ownerId: OwnerInput }))
      .query(async ({ ctx, input }) =>
        wrap(async () => {
          const owner = ownerOf(ctx, input.ownerId);
          await ctx.sharing.assertCanRead(ctx.user.id, owner, input.path);
          const sent = await mentionsOf(ctx).sent(ctx.user.id, {
            ownerId: owner,
            path: normalizeNoteKey(input.path),
          });
          // Newest per person: mentioning someone twice is one question, "did they read it".
          const byPerson = new Map<string, (typeof sent)[number]>();
          for (const m of sent) if (!byPerson.has(m.to.id)) byPerson.set(m.to.id, m);
          return [...byPerson.values()].map((m) => ({
            username: m.to.username,
            displayName: m.to.displayName,
            mentionedAt: m.createdAt,
            readAt: m.readAt,
          }));
        }),
      ),
  }),
});

export type AppRouter = typeof appRouter;

/** What a plugin builds its procedures with; see `BrainStackPlugin.trpc`. */
export interface PluginTrpc {
  router: typeof t.router;
  publicProcedure: typeof publicProcedure;
  protectedProcedure: typeof protectedProcedure;
  sessionProcedure: typeof sessionProcedure;
}

export const pluginTrpc: PluginTrpc = {
  router: t.router,
  publicProcedure,
  protectedProcedure,
  sessionProcedure,
};

/**
 * BrainStack's router with each plugin's under `plugins.<name>`. Without any,
 * it is `appRouter` itself. The web app's `AppRouter` type does not include
 * them: a plugin's client knows its own procedures.
 */
export function withPluginRouters(routers: Record<string, AnyTRPCRouter>): AnyTRPCRouter {
  if (Object.keys(routers).length === 0) return appRouter;
  return t.mergeRouters(appRouter, t.router({ plugins: t.router(routers) }));
}
