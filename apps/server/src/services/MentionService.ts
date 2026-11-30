// `@username` mentions: the name each person is mentioned by, the mentions a
// save adds, and handing them to the mentioned person's assistant.
//
// What a mention is, and which ones a save added, is Sentinel's
// (`handles.ts`). This service keeps the rows: whose username is which, and
// the mentions waiting to be told. Whether the person may read the note is
// asked through `canRead`, wired to `SharingService` — someone who cannot open
// a note is never told it exists, however it names them.
//
// Everyone has a username: one made from their first name or email, given the first time
// it is needed (at boot for the accounts already here), which they can change.
//
// There is no live channel. A mention waits here until the mentioned person
// next uses their assistant: every MCP answer carries what is pending (see
// `mcp/notices.ts`). Being handed a notice is not passing it on — an assistant
// busy with something else can leave it out — so it is handed again, spaced
// out, a few times, until the person asks for their mentions. And someone
// whose assistant never calls BrainStack would never hear at all, so a
// mention no assistant was handed within the hour goes out by email, where
// the instance can send one, on the next run of whatever calls
// `emailUnheard`: every ten minutes on a long-lived server, every six hours on Netlify.
//
// Reading is not the same as being told. A mention is read the first time the
// mentioned person opens its note — in the web app, or through their
// assistant's `get_note` / `get_notes`; a note that only came along in a
// search or a `gather_context` does not count. Whoever wrote the mention can
// see when it was read (`sent`), so a notice left for someone can be cleaned
// up once it has done its job — by its author, who is asked first, never on
// its own.

import {
  addedHandleMentions,
  normalizeUsername,
  suggestUsername,
  USERNAME_RULES,
} from '@brainstack/core/sentinel';
import { pgSchema, type PgDb } from '@brainstack/core/pg';
import { and, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import type { Logger } from 'pino';

import { AppError } from '../lib/errors.js';

import type { EmailSender } from './EmailSender.js';
import type { NoteWrite } from './NoteService.js';

const { users, userMentions } = pgSchema;

/** Mentions one answer hands on, at most; the rest wait for the next. */
export const MAX_MENTIONS_PER_NOTICE = 10;
/** People one save may notify. Past it the rest are ignored, not queued. */
export const MAX_MENTIONS_PER_WRITE = 20;
/** Answers that carry one mention, at most, before it is left to `list_mentions`. */
export const MAX_NOTICES_PER_MENTION = 3;
/** How long a mention handed over waits before it is handed again. */
export const NOTICE_REPEAT_MS = 30 * 60 * 1000;
/** A mention no assistant was handed in this long goes out by email. */
export const EMAIL_AFTER_MS = 60 * 60 * 1000;
/** Older than this, a mention is not emailed: news that late is noise. */
export const EMAIL_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

export interface MentionServiceOptions {
  db: PgDb;
  logger: Logger;
  /** Whether `userId` may read `path` in `ownerId`'s vault. */
  canRead: (userId: string, ownerId: string, path: string) => Promise<boolean>;
  /** Without one, mentions are only ever passed on by the person's assistant. */
  email?: EmailSender | null;
  /** Where the web app lives, for the link in a mention email. */
  appOrigin?: string;
  now?: () => number;
}

export interface Mention {
  id: string;
  ownerId: string;
  path: string;
  snippet: string;
  createdAt: number;
  deliveredAt: number | null;
  /** The first time the mentioned person opened the note; null until then. */
  readAt: number | null;
  /** Answers that have carried it so far. */
  noticeCount: number;
  /** Who wrote it, as others see them. Null once their account is gone. */
  author: { id: string; username: string | null; displayName: string | null } | null;
}

export interface PersonRef {
  userId: string;
  username: string;
  displayName: string | null;
}

/** A mention the user wrote, and whether the person it named has read it. */
export interface SentMention {
  id: string;
  ownerId: string;
  path: string;
  snippet: string;
  createdAt: number;
  readAt: number | null;
  /** Who was mentioned. */
  to: { id: string; username: string | null; displayName: string | null };
}

/** What became of the mentions one write added, as its writer's assistant hears it. */
export interface MentionReport {
  path: string;
  ownerId: string;
  /** Told the next time they use their assistant. */
  reached: Array<{ username: string; name: string | null }>;
  /** Nobody by that username can read the note: nobody was told. */
  notReached: string[];
}

/** What an assistant should pass on with its answer, if anything. */
export interface MentionNotices {
  mentions: Mention[];
  /** The user's username, the one time their assistant should tell them what it is. */
  newUsername: string | null;
}

export class MentionService {
  constructor(private readonly opts: MentionServiceOptions) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  // -- Usernames -------------------------------------------------------------

  async getUsername(userId: string): Promise<string | null> {
    const [row] = await this.opts.db
      .select({ username: users.username })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row?.username ?? null;
  }

  /**
   * Set the name the user is mentioned by. Refused when it breaks the rules
   * or someone else has it; setting the one they already have is a no-op.
   */
  async setUsername(userId: string, input: string): Promise<string> {
    const username = normalizeUsername(input);
    if (!username) {
      throw new AppError(
        `"${input}" cannot be a username: ${USERNAME_RULES}`,
        'INVALID_INPUT',
        400,
      );
    }
    if (await this.isTaken(username, userId)) {
      throw new AppError(`@${username} is already taken`, 'ALREADY_EXISTS', 409);
    }
    try {
      const updated = await this.opts.db
        .update(users)
        // They chose it, so nobody has to tell them what it is.
        .set({ username, updatedAt: this.now(), usernameToldAt: this.now() })
        .where(eq(users.id, userId))
        .returning({ id: users.id });
      if (updated.length === 0) throw new AppError('user not found', 'NOT_FOUND', 404);
    } catch (err) {
      // Two people claiming the same name at once: the index decides.
      if (err instanceof AppError) throw err;
      if (await this.isTaken(username, userId)) {
        throw new AppError(`@${username} is already taken`, 'ALREADY_EXISTS', 409);
      }
      throw err;
    }
    return username;
  }

  /**
   * The user's username, giving them one made from their first name — or
   * their email, without a name — if they have none. Everyone gets one without being asked — a person who could only be
   * mentioned after choosing a name would miss every mention written before —
   * and anyone can change theirs afterwards.
   */
  async ensureUsername(userId: string): Promise<string | null> {
    const [row] = await this.opts.db
      .select({ username: users.username, email: users.email, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row) return null;
    if (row.username) return row.username;
    const base = suggestUsername(row.email, row.displayName) ?? 'user';
    for (let n = 0; n < 50; n++) {
      const candidate = n === 0 ? base : normalizeUsername(`${base.slice(0, 26)}${n + 1}`);
      if (!candidate || (await this.isTaken(candidate, userId))) continue;
      try {
        const set = await this.opts.db
          .update(users)
          .set({ username: candidate })
          .where(and(eq(users.id, userId), isNull(users.username)))
          .returning({ id: users.id });
        // Someone gave them one in between: that one stands.
        return set.length > 0 ? candidate : this.getUsername(userId);
      } catch {
        // Taken between the check and the write: try the next.
      }
    }
    return null;
  }

  /**
   * Give a username to every account without one. Run at boot, so the people
   * who were here before mentions existed can be mentioned from the start.
   */
  async ensureAllUsernames(): Promise<number> {
    const rows = await this.opts.db
      .select({ id: users.id })
      .from(users)
      .where(isNull(users.username));
    let given = 0;
    for (const { id } of rows) if (await this.ensureUsername(id)) given++;
    return given;
  }

  private async isTaken(username: string, exceptUserId: string): Promise<boolean> {
    const rows = await this.opts.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.username, username), ne(users.id, exceptUserId)))
      .limit(1);
    return rows.length > 0;
  }

  /** `userIds` as people to mention, for the editor's `@`. */
  async people(userIds: readonly string[]): Promise<PersonRef[]> {
    if (userIds.length === 0) return [];
    const rows = await this.opts.db
      .select({ userId: users.id, username: users.username, displayName: users.displayName })
      .from(users)
      .where(inArray(users.id, [...userIds]));
    const people: PersonRef[] = [];
    for (const r of rows) {
      // An account made since the last boot has none yet.
      const username = r.username ?? (await this.ensureUsername(r.userId));
      if (username) people.push({ ...r, username });
    }
    return people.sort((a, b) => a.username.localeCompare(b.username));
  }

  // -- Recording -------------------------------------------------------------

  /**
   * Keep the mentions a write added, for each person who exists, may read the
   * note and is not who wrote it. Called after the write has landed; logs and
   * swallows its own failures, since the note is saved either way.
   *
   * Returns what became of each mention, for the writer's assistant to confirm
   * (`mcp/notices.ts`), or null when the write added none or recording failed.
   * A username nobody has and one whose owner cannot read the note are reported
   * alike, so a write cannot be used to find out which usernames exist.
   */
  async recordWrite(write: NoteWrite, authorId: string | null): Promise<MentionReport | null> {
    try {
      const added = addedHandleMentions(write.before, write.after).slice(0, MAX_MENTIONS_PER_WRITE);
      if (added.length === 0) return null;
      const found = await this.opts.db
        .select({ id: users.id, username: users.username, displayName: users.displayName })
        .from(users)
        .where(
          inArray(
            users.username,
            added.map((m) => m.username),
          ),
        );
      const byName = new Map(found.map((u) => [u.username!, u]));
      // Without a known author — a command, a test — the note's owner wrote it.
      const author = authorId ?? write.ownerId;
      const at = this.now();
      const rows = [];
      const report: MentionReport = {
        path: write.path,
        ownerId: write.ownerId,
        reached: [],
        notReached: [],
      };
      for (const m of added) {
        const user = byName.get(m.username);
        if (user?.id === author) continue;
        if (!user || !(await this.opts.canRead(user.id, write.ownerId, write.path))) {
          report.notReached.push(m.username);
          continue;
        }
        report.reached.push({ username: m.username, name: user.displayName });
        rows.push({
          id: nanoid(),
          userId: user.id,
          authorId: author,
          ownerId: write.ownerId,
          path: write.path,
          snippet: m.snippet,
          createdAt: at,
        });
      }
      if (rows.length > 0) await this.opts.db.insert(userMentions).values(rows);
      return report.reached.length + report.notReached.length > 0 ? report : null;
    } catch (err) {
      this.opts.logger.error({ err }, 'recording @mentions failed');
      return null;
    }
  }

  // -- Delivery --------------------------------------------------------------

  /**
   * What the user's assistant should pass on now, oldest first: mentions they
   * have not seen, handed over fewer than `MAX_NOTICES_PER_MENTION` times and
   * not in the last `NOTICE_REPEAT_MS`; and, once, the username they were
   * given. What is handed over is stamped, so the next answers stay quiet
   * until it is due again.
   */
  async takeNotices(userId: string): Promise<MentionNotices> {
    const at = this.now();
    const [user] = await this.opts.db
      .select({ username: users.username, toldAt: users.usernameToldAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) return { mentions: [], newUsername: null };

    let newUsername: string | null = null;
    if (user.toldAt === null) {
      newUsername = user.username ?? (await this.ensureUsername(userId));
      await this.opts.db.update(users).set({ usernameToldAt: at }).where(eq(users.id, userId));
    }

    const pending = await this.list(userId, {
      due: at,
      limit: MAX_MENTIONS_PER_NOTICE,
      oldestFirst: true,
    });
    // Asked again now: a folder unshared since the mention was written takes
    // its note out of reach. Those are used up at once, so they stop being
    // asked about, and never shown.
    const readable: Mention[] = [];
    const gone: string[] = [];
    for (const m of pending) {
      if (await this.opts.canRead(userId, m.ownerId, m.path)) readable.push(m);
      else gone.push(m.id);
    }
    for (const m of readable) {
      await this.opts.db
        .update(userMentions)
        .set({ deliveredAt: m.deliveredAt ?? at, noticedAt: at, noticeCount: m.noticeCount + 1 })
        .where(and(eq(userMentions.userId, userId), eq(userMentions.id, m.id)));
    }
    if (gone.length > 0) {
      await this.opts.db
        .update(userMentions)
        .set({ deliveredAt: at, noticedAt: at, noticeCount: MAX_NOTICES_PER_MENTION })
        .where(and(eq(userMentions.userId, userId), inArray(userMentions.id, gone)));
    }
    return {
      mentions: readable.map((m) => ({ ...m, deliveredAt: m.deliveredAt ?? at })),
      newUsername,
    };
  }

  /**
   * The user's latest mentions, newest first — only those whose note they may
   * still read. They asked to see them, so these are seen: no assistant hands
   * them on again and none goes out by email.
   */
  async recent(userId: string, limit = 20): Promise<Mention[]> {
    const rows = await this.list(userId, { limit });
    const readable = [];
    for (const m of rows) {
      if (await this.opts.canRead(userId, m.ownerId, m.path)) readable.push(m);
    }
    if (readable.length > 0) {
      await this.opts.db
        .update(userMentions)
        .set({ seenAt: this.now() })
        .where(
          and(
            eq(userMentions.userId, userId),
            isNull(userMentions.seenAt),
            inArray(
              userMentions.id,
              readable.map((m) => m.id),
            ),
          ),
        );
    }
    return readable;
  }

  // -- Reading ---------------------------------------------------------------

  /**
   * `readerId` opened `path` in `ownerId`'s vault: every mention of them in
   * that note is read, and seen, so it is neither handed on again nor emailed.
   * Called by whatever showed them the note, once it has been allowed to;
   * logs and swallows its own failures, since the note was shown either way.
   */
  async markRead(readerId: string, ownerId: string, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    const at = this.now();
    try {
      await this.opts.db
        .update(userMentions)
        .set({ readAt: at, seenAt: sql`COALESCE(${userMentions.seenAt}, ${at})` })
        .where(
          and(
            eq(userMentions.userId, readerId),
            eq(userMentions.ownerId, ownerId),
            inArray(userMentions.path, [...new Set(paths)]),
            isNull(userMentions.readAt),
          ),
        );
    } catch (err) {
      this.opts.logger.error({ err }, 'marking @mentions read failed');
    }
  }

  /**
   * The mentions the user wrote, newest first, with whether each was read.
   * Narrowed to one note with `path` (and `ownerId`, for a shared folder).
   * Theirs to see whatever has happened to the note since: they wrote it.
   */
  async sent(
    authorId: string,
    opts: { ownerId?: string; path?: string; limit?: number } = {},
  ): Promise<SentMention[]> {
    const rows = await this.opts.db
      .select({
        id: userMentions.id,
        ownerId: userMentions.ownerId,
        path: userMentions.path,
        snippet: userMentions.snippet,
        createdAt: userMentions.createdAt,
        readAt: userMentions.readAt,
        to: { id: users.id, username: users.username, displayName: users.displayName },
      })
      .from(userMentions)
      .innerJoin(users, eq(users.id, userMentions.userId))
      .where(
        and(
          eq(userMentions.authorId, authorId),
          opts.path !== undefined
            ? and(
                eq(userMentions.ownerId, opts.ownerId ?? authorId),
                eq(userMentions.path, opts.path),
              )
            : undefined,
        ),
      )
      .orderBy(desc(userMentions.createdAt))
      .limit(opts.limit ?? 50);
    return rows.map((r) => ({
      ...r,
      createdAt: Number(r.createdAt),
      readAt: r.readAt === null ? null : Number(r.readAt),
    }));
  }

  /**
   * Notes moved within `ownerId`'s vault: their mentions follow them, so the
   * person can still read them there and the note still counts as read when
   * they open it at its new path. Logs and swallows its own failures.
   */
  async notesMoved(
    ownerId: string,
    moved: ReadonlyArray<{ from: string; to: string }>,
  ): Promise<void> {
    try {
      for (const { from, to } of moved) {
        if (from === to) continue;
        await this.opts.db
          .update(userMentions)
          .set({ path: to })
          .where(and(eq(userMentions.ownerId, ownerId), eq(userMentions.path, from)));
      }
    } catch (err) {
      this.opts.logger.error({ err }, 'moving @mentions with their notes failed');
    }
  }

  // -- Email -------------------------------------------------------------------

  /**
   * Email the mentions that no assistant was handed within `EMAIL_AFTER_MS`:
   * one message per person, listing them. Each is claimed before it is sent,
   * so two runs at once cannot both send it; one that fails to send is
   * released and tried on the next run. Does nothing without an email sender.
   * Logs and never throws. Returns how many mentions went out.
   */
  async emailUnheard(): Promise<number> {
    const sender = this.opts.email;
    if (!sender) return 0;
    const at = this.now();
    let sent = 0;
    try {
      const claimed = await this.opts.db
        .update(userMentions)
        .set({ emailedAt: at })
        .where(
          and(
            isNull(userMentions.emailedAt),
            isNull(userMentions.seenAt),
            isNull(userMentions.deliveredAt),
            lte(userMentions.createdAt, at - EMAIL_AFTER_MS),
            gte(userMentions.createdAt, at - EMAIL_WITHIN_MS),
          ),
        )
        .returning({ id: userMentions.id, userId: userMentions.userId });
      const byUser = new Map<string, string[]>();
      for (const c of claimed) byUser.set(c.userId, [...(byUser.get(c.userId) ?? []), c.id]);

      for (const [userId, ids] of byUser) {
        try {
          sent += await this.emailOne(sender, userId, ids);
        } catch (err) {
          this.opts.logger.error({ err }, 'emailing mentions failed; will try again');
          await this.opts.db
            .update(userMentions)
            .set({ emailedAt: null })
            .where(inArray(userMentions.id, ids));
        }
      }
    } catch (err) {
      this.opts.logger.error({ err }, 'reading mentions to email failed');
    }
    return sent;
  }

  private async emailOne(sender: EmailSender, userId: string, ids: string[]): Promise<number> {
    const [user] = await this.opts.db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user?.email) return 0;
    const rows = (await this.list(userId, { ids, limit: ids.length })).reverse();
    const readable = [];
    for (const m of rows) {
      if (await this.opts.canRead(userId, m.ownerId, m.path)) readable.push(m);
    }
    if (readable.length === 0) return 0;
    await sender.send({ to: user.email, ...mentionEmail(readable, userId, this.opts.appOrigin) });
    return readable.length;
  }

  /** The user's mentions, newest first unless asked otherwise. Unchecked. */
  private async list(
    userId: string,
    opts: {
      /** Only those due to be handed over at this time. */
      due?: number;
      ids?: string[];
      limit?: number;
      oldestFirst?: boolean;
    } = {},
  ): Promise<Mention[]> {
    const author = {
      id: users.id,
      username: users.username,
      displayName: users.displayName,
    };
    const rows = await this.opts.db
      .select({
        id: userMentions.id,
        ownerId: userMentions.ownerId,
        path: userMentions.path,
        snippet: userMentions.snippet,
        createdAt: userMentions.createdAt,
        deliveredAt: userMentions.deliveredAt,
        readAt: userMentions.readAt,
        noticeCount: userMentions.noticeCount,
        author,
      })
      .from(userMentions)
      .leftJoin(users, eq(users.id, userMentions.authorId))
      .where(
        and(
          eq(userMentions.userId, userId),
          opts.due !== undefined
            ? and(
                isNull(userMentions.seenAt),
                lt(userMentions.noticeCount, MAX_NOTICES_PER_MENTION),
                or(
                  isNull(userMentions.noticedAt),
                  lte(userMentions.noticedAt, opts.due - NOTICE_REPEAT_MS),
                ),
              )
            : undefined,
          opts.ids ? inArray(userMentions.id, opts.ids) : undefined,
        ),
      )
      .orderBy(opts.oldestFirst ? userMentions.createdAt : desc(userMentions.createdAt))
      .limit(opts.limit ?? 50);
    return rows.map((r) => ({
      ...r,
      createdAt: Number(r.createdAt),
      deliveredAt: r.deliveredAt === null ? null : Number(r.deliveredAt),
      readAt: r.readAt === null ? null : Number(r.readAt),
      author: r.author?.id ? r.author : null,
    }));
  }
}

/**
 * The email for mentions nobody's assistant passed on. Names and paths were
 * typed by other people: escaped in the HTML, and the line itself left out,
 * as in the assistant's notice — the note is one click away.
 */
export function mentionEmail(
  mentions: Mention[],
  userId: string,
  appOrigin: string | undefined,
): { subject: string; text: string; html: string } {
  const who = (m: Mention) =>
    oneLine(m.author?.displayName || (m.author?.username ? `@${m.author.username}` : 'Someone'));
  const base = appOrigin?.replace(/\/+$/, '');
  const link = (m: Mention) => {
    if (!base) return null;
    const route = m.path.replace(/\.md$/i, '').split('/').map(encodeURIComponent).join('/');
    return m.ownerId === userId
      ? `${base}/notes/${route}`
      : `${base}/notes/shared/${encodeURIComponent(m.ownerId)}/${route}`;
  };
  const subject =
    mentions.length === 1
      ? `${who(mentions[0]!)} mentioned you in BrainStack`
      : `You were mentioned ${mentions.length} times in BrainStack`;
  const lines = mentions.map((m) => {
    const url = link(m);
    return { text: `- ${who(m)}, in ${oneLine(m.path)}${url ? `: ${url}` : ''}`, m, url };
  });
  const text =
    `${mentions.length === 1 ? 'Someone mentioned you' : 'You were mentioned'} in BrainStack, ` +
    `and your assistant has not passed it on yet:\n\n${lines.map((l) => l.text).join('\n')}\n\n` +
    'Your assistant can show them too: ask it for your BrainStack mentions.\n';
  const html =
    `<p>${mentions.length === 1 ? 'Someone mentioned you' : 'You were mentioned'} in BrainStack, ` +
    'and your assistant has not passed it on yet:</p><ul>' +
    lines
      .map(
        ({ m, url }) =>
          `<li>${escapeHtml(who(m))}, in ` +
          (url
            ? `<a href="${escapeHtml(url)}">${escapeHtml(oneLine(m.path))}</a>`
            : escapeHtml(oneLine(m.path))) +
          '</li>',
      )
      .join('') +
    '</ul><p>Your assistant can show them too: ask it for your BrainStack mentions.</p>';
  return { subject, text, html };
}

function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
