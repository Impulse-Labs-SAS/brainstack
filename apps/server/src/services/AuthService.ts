// AuthService: email + password auth, email verification, password reset and
// session lifecycle. Google OAuth and TOTP 2FA live in their own files but
// reuse the helpers here.
//
// Security invariants, unchanged from the sqlite version:
//   - Plaintext tokens are never persisted. Only sha256 hashes hit the DB.
//   - Passwords are hashed with scrypt from node:crypto (see lib/password.ts).
//   - Email enumeration is avoided: "forgot password" and login report the
//     same thing whether or not the account exists, and cost the same time.
//
// What Postgres changed: every read is a round trip now, so the methods that
// used to return straight are async. And there are no interactive transactions
// over the Neon HTTP driver, so the two read-then-write flows — verifying an
// email, resetting a password — claim their token in a single conditional
// UPDATE instead. That is stronger than the transaction was: two concurrent
// clicks on the same link race inside one statement and exactly one wins.

import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import type { Logger } from 'pino';

import { pgSchema, type PgDb } from '@brainstack/core/pg';

import { AppError } from '../lib/errors.js';
import { DECOY_HASH, hashPassword, verifyPassword } from '../lib/password.js';
import { generateToken, sha256 } from '../lib/tokens.js';

import type { EmailSender } from './EmailSender.js';
import type { TotpService } from './TotpService.js';
import type { EmitEvent } from './events.js';

const {
  emailVerificationTokens,
  folderShareInvites,
  loginChallenges,
  oauthTokens,
  passwordResetTokens,
  sessions,
  users,
} = pgSchema;

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
/** Time to type the code after Google sends someone back. */
const SECOND_FACTOR_TTL_MS = 10 * 60 * 1000; // 10 minutes
/** Shortest gap between two reset or verification emails to one address. */
const EMAIL_COOLDOWN_MS = 60 * 1000;
/*
 * Eight, with the character-class rule below still in force: the NIST floor
 * for a memorised secret, with TOTP available on top.
 */
const PASSWORD_MIN = 8;

/** Room for a long name, short of enough to break the layouts that print it. */
const MAX_DISPLAY_NAME = 120;

/**
 * A display name as stored: one line, inner whitespace collapsed, control
 * characters gone, null when nothing is left. A name is shown to other people
 * and handed to their assistants (a mention's author, a folder's owner); a line
 * break in it is how text someone typed into their profile could pass for
 * something the server wrote. Cut to the limit rather than refused, since a
 * name from Google is not something the person typed here.
 */
export function cleanDisplayName(input: string | null | undefined): string | null {
  const one = (input ?? '')
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return one === '' ? null : one.slice(0, MAX_DISPLAY_NAME);
}

export interface AuthServiceOptions {
  db: PgDb;
  /** Null when the instance has no email configured. */
  email: EmailSender | null;
  logger: Logger;
  /** Where this server answers. Links to endpoints are built from it. */
  publicOrigin: string;
  /**
   * Where the web app lives. Links to pages are built from this instead.
   *
   * In production both are one origin and this can be omitted. In development
   * the server is on :3000 and the app on :3001, and sending somebody to a page
   * on the server's origin lands them on a 404 — which is exactly the mistake
   * that made the magic link fail on the Netlify line.
   */
  appOrigin?: string;
  /**
   * Lowercased emails that may create an account once the first one exists.
   * When set, the first account must be on it too.
   */
  authorizedEmails: Set<string>;
  /** Anyone may create an account. Off unless the operator turns it on. */
  openSignup?: boolean;
  /**
   * Prefix the HTTP API is mounted under, for links that point at an endpoint
   * rather than a page. Empty when the app serves its own routes at the root;
   * `/api` behind the Next catch-all. Getting this wrong is what made every
   * magic link 404 before, so it is passed in rather than assumed.
   */
  apiBasePath?: string;
  /**
   * Optional TOTP gate. When set and the user has a secret, `login` requires a
   * code and verifies it before handing out a session.
   */
  totp?: TotpService;
  /** Override timestamp source for tests. */
  now?: () => number;
  /** Told about what this service changes. See `events.ts`. */
  emit?: EmitEvent;
}

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  emailVerified: boolean;
  hasPassword: boolean;
  hasGoogle: boolean;
  hasTotp: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}

export interface Session {
  id: string;
  userId: string;
  /** Plaintext token. Only returned at creation time. */
  token: string;
  createdAt: number;
  expiresAt: number;
}

export interface SignupResult {
  user: User;
  /**
   * The verification that was emailed, or null when the account needed none:
   * the first account on an instance is its owner, and is verified already
   * (unless AUTHORIZED_EMAILS is set and mail can be sent; see `signup`).
   */
  verification: { token: string; url: string; expiresAt: number } | null;
}

export interface PasswordResetRequestResult {
  token: string | null;
  url: string | null;
  expiresAt: number | null;
}

/** Row shape shared by every select that builds a `User`. */
interface UserRow {
  id: string;
  email: string;
  displayName: string | null;
  emailVerified: boolean;
  passwordHash: string | null;
  googleId: string | null;
  totpSecret: string | null;
  createdAt: number;
  lastLoginAt: number | null;
}

export function validatePassword(password: string): string | null {
  if (password.length < PASSWORD_MIN) return `password must be at least ${PASSWORD_MIN} characters`;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((re) =>
    re.test(password),
  ).length;
  if (classes < 3) {
    return 'password must include at least 3 of: lowercase, uppercase, digit, symbol';
  }
  return null;
}

function toUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    emailVerified: row.emailVerified,
    hasPassword: row.passwordHash != null,
    hasGoogle: row.googleId != null,
    hasTotp: row.totpSecret != null,
    createdAt: Number(row.createdAt),
    lastLoginAt: row.lastLoginAt === null ? null : Number(row.lastLoginAt),
  };
}

export class AuthService {
  constructor(private readonly opts: AuthServiceOptions) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private normaliseEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private originBase(): string {
    return this.opts.publicOrigin.replace(/\/+$/, '');
  }

  /** Base for links that land on an endpoint. Pages do not get the prefix. */
  private apiBase(): string {
    return `${this.originBase()}${this.opts.apiBasePath ?? ''}`;
  }

  /** Base for links that land on a page of the web app. */
  private appBase(): string {
    return (this.opts.appOrigin ?? this.opts.publicOrigin).replace(/\/+$/, '');
  }

  /** Whether this instance can send email at all. */
  get canSendEmail(): boolean {
    return this.opts.email !== null;
  }

  /**
   * Who may create an account, closed unless the operator opens it.
   *
   * The first account on an instance is its owner and may always be created
   * (if AUTHORIZED_EMAILS is set, only by an address on it). After that:
   * anyone when OPEN_SIGNUP is on, an address on AUTHORIZED_EMAILS, or an
   * address a pending email invitation was sent to. Everyone else is refused,
   * so an instance nobody configured is not a free account for whoever finds it.
   *
   * Returns whether this is the first account.
   */
  private async assertMaySignUp(email: string): Promise<{ first: boolean }> {
    const listed = this.opts.authorizedEmails;
    const [existing] = await this.opts.db.select({ id: users.id }).from(users).limit(1);
    if (!existing) {
      if (listed.size > 0 && !listed.has(email)) {
        throw new AppError('sign-up is closed on this instance', 'SIGNUP_CLOSED', 403);
      }
      return { first: true };
    }
    if (this.opts.openSignup || listed.has(email)) return { first: false };

    const [invited] = await this.opts.db
      .select({ id: folderShareInvites.id })
      .from(folderShareInvites)
      .where(
        and(
          eq(folderShareInvites.mode, 'email'),
          eq(sql`lower(${folderShareInvites.inviteeEmail})`, email),
          isNull(folderShareInvites.revokedAt),
          isNull(folderShareInvites.acceptedAt),
          gt(folderShareInvites.expiresAt, this.now()),
        ),
      )
      .limit(1);
    if (invited) return { first: false };

    throw new AppError(
      'sign-up is closed on this instance; ask its owner for an invitation',
      'SIGNUP_CLOSED',
      403,
    );
  }

  /** Sends through the configured sender, or refuses when there is none. */
  private async send(message: Parameters<EmailSender['send']>[0]): Promise<void> {
    if (!this.opts.email) throw emailUnavailable();
    await this.opts.email.send(message);
  }

  // -- Lookups ---------------------------------------------------------------

  private async rowById(id: string): Promise<UserRow | null> {
    const [row] = await this.opts.db.select().from(users).where(eq(users.id, id)).limit(1);
    return (row as UserRow | undefined) ?? null;
  }

  private async rowByEmail(email: string): Promise<UserRow | null> {
    const [row] = await this.opts.db
      .select()
      .from(users)
      .where(eq(users.email, this.normaliseEmail(email)))
      .limit(1);
    return (row as UserRow | undefined) ?? null;
  }

  async findUserById(id: string): Promise<User | null> {
    const row = await this.rowById(id);
    return row ? toUser(row) : null;
  }

  /**
   * Each account's username, for naming people to an assistant: a username is
   * the one name a user sets that cannot carry free text. An id that names no
   * account is left out; one without a username maps to null.
   */
  async usernamesOf(ids: readonly string[]): Promise<Map<string, string | null>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await this.opts.db
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(inArray(users.id, unique));
    return new Map(rows.map((r) => [r.id, r.username]));
  }

  async findUserByEmail(email: string): Promise<User | null> {
    const row = await this.rowByEmail(email);
    return row ? toUser(row) : null;
  }

  // -- Signup and login ------------------------------------------------------

  async signup(
    rawEmail: string,
    password: string,
    displayName?: string | null,
  ): Promise<SignupResult> {
    const email = this.normaliseEmail(rawEmail);
    if (!email.includes('@')) throw new AppError('invalid email', 'INVALID_INPUT', 400);

    const policyError = validatePassword(password);
    if (policyError) throw new AppError(policyError, 'INVALID_INPUT', 400);

    const { first } = await this.assertMaySignUp(email);
    // The first account is the owner and needs no mail to prove anything:
    // whoever gets there first owns the instance. Not so when the operator
    // named who may sign up: then the address is the credential, and whoever
    // merely knows one on the list could claim the instance before its owner.
    // So it is verified like any other, wherever this instance can send mail.
    const verified = first && (this.opts.authorizedEmails.size === 0 || !this.opts.email);
    // Checked before the row exists: an account whose verification can never
    // arrive would hold the address and let nobody in.
    if (!verified && !this.opts.email) throw emailUnavailable();

    const passwordHash = await hashPassword(password);
    const now = this.now();

    // Insert-or-nothing, so a duplicate email is one statement rather than a
    // check followed by a write that could race with another signup.
    const [row] = await this.opts.db
      .insert(users)
      .values({
        id: nanoid(),
        email,
        displayName: cleanDisplayName(displayName),
        emailVerified: verified,
        passwordHash,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null,
      })
      .onConflictDoNothing({ target: users.email })
      .returning();

    if (!row) throw new AppError('email already registered', 'ALREADY_EXISTS', 409);

    const user = toUser(row as UserRow);
    const signedUp = () =>
      this.opts.emit?.({
        type: 'auth.signed_up',
        userId: user.id,
        actorId: user.id,
        method: 'password',
      });
    if (verified) {
      await signedUp();
      return { user, verification: null };
    }

    try {
      const verification = await this.issueEmailVerification(row as UserRow, email);
      await signedUp();
      return { user, verification };
    } catch (err) {
      // The mail never left. Kept, the row would hold the address unverified
      // and answer every retry with "already registered"; gone, the person can
      // simply try again once the mail server is back. Its token goes with it.
      await this.opts.db.delete(users).where(eq(users.id, (row as UserRow).id));
      throw err;
    }
  }

  async login(
    rawEmail: string,
    password: string,
    context: { userAgent?: string; ipAddress?: string; totpCode?: string } = {},
  ): Promise<{ user: User; session: Session }> {
    const row = await this.rowByEmail(rawEmail);

    // Always verify against something, so a missing account and a wrong
    // password are indistinguishable from the outside.
    let ok = false;
    try {
      ok = await verifyPassword(row?.passwordHash ?? DECOY_HASH, password);
    } catch {
      ok = false;
    }

    if (!row || !row.passwordHash || !ok) {
      throw new AppError('invalid email or password', 'UNAUTHORIZED', 401);
    }
    if (!row.emailVerified) {
      throw new AppError('email not verified', 'FORBIDDEN', 403);
    }

    if (row.totpSecret && this.opts.totp) {
      if (!context.totpCode) throw new AppError('totp code required', 'UNAUTHORIZED', 401);
      const valid = await this.opts.totp.verifyForUser(row.id, context.totpCode);
      if (!valid) throw new AppError('invalid totp code', 'UNAUTHORIZED', 401);
    }

    const now = this.now();
    await this.opts.db
      .update(users)
      .set({ lastLoginAt: now, updatedAt: now })
      .where(eq(users.id, row.id));

    const session = await this.createSession(row.id, context);
    return { user: toUser({ ...row, lastLoginAt: now }), session };
  }

  // -- Sessions --------------------------------------------------------------

  async createSession(
    userId: string,
    context: { userAgent?: string; ipAddress?: string } = {},
  ): Promise<Session> {
    const now = this.now();
    const expiresAt = now + SESSION_TTL_MS;
    const token = generateToken(32);
    const id = nanoid();

    await this.opts.db.insert(sessions).values({
      id,
      userId,
      tokenHash: sha256(token),
      createdAt: now,
      expiresAt,
      userAgent: context.userAgent ?? null,
      ipAddress: context.ipAddress ?? null,
    });

    await this.opts.emit?.({ type: 'auth.signed_in', userId, actorId: userId });
    return { id, userId, token, createdAt: now, expiresAt };
  }

  // -- Second factor on other ways in ------------------------------------------
  //
  // `login` asks for the code itself. Every other way that ends in a session
  // proves only control of the email address — a reset link, Google, a
  // verification link — and a second factor exists precisely so that the
  // address alone is not enough. So each of those asks here before it opens a
  // session.

  /** Whether signing this account in takes a code as well. */
  needsSecondFactor(user: User): boolean {
    return user.hasTotp && this.opts.totp != null;
  }

  /**
   * Hold a sign-in that has passed Google until the code arrives. Returns the
   * token the browser keeps (in a cookie); only its hash is stored.
   */
  async issueSecondFactorChallenge(userId: string): Promise<{ token: string; expiresAt: number }> {
    const now = this.now();
    const token = generateToken(32);
    const expiresAt = now + SECOND_FACTOR_TTL_MS;
    await this.opts.db.insert(loginChallenges).values({
      id: nanoid(),
      userId,
      tokenHash: sha256(token),
      createdAt: now,
      expiresAt,
    });
    return { token, expiresAt };
  }

  /**
   * Finish a held sign-in with the code. A wrong code leaves the challenge in
   * place for another try; guessing is bounded by the second factor's own
   * lock, which counts in the database. A right one spends the challenge.
   */
  async completeSecondFactor(
    challengeToken: string,
    code: string,
    context: { userAgent?: string; ipAddress?: string } = {},
  ): Promise<{ user: User; session: Session }> {
    const now = this.now();
    const tokenHash = sha256(challengeToken);
    const [challenge] = await this.opts.db
      .select({ id: loginChallenges.id, userId: loginChallenges.userId })
      .from(loginChallenges)
      .where(and(eq(loginChallenges.tokenHash, tokenHash), gt(loginChallenges.expiresAt, now)))
      .limit(1);
    if (!challenge) {
      throw new AppError('sign-in expired; start again', 'UNAUTHORIZED', 401);
    }

    if (!this.opts.totp || !(await this.opts.totp.verifyForUser(challenge.userId, code))) {
      throw new AppError('invalid totp code', 'UNAUTHORIZED', 401);
    }

    // Spent in a conditional delete, so one challenge opens one session even
    // when the same right code is sent twice at once.
    const [spent] = await this.opts.db
      .delete(loginChallenges)
      .where(eq(loginChallenges.id, challenge.id))
      .returning({ id: loginChallenges.id });
    if (!spent) throw new AppError('sign-in expired; start again', 'UNAUTHORIZED', 401);

    const [row] = await this.opts.db
      .update(users)
      .set({ lastLoginAt: now, updatedAt: now })
      .where(eq(users.id, challenge.userId))
      .returning();
    if (!row) throw new AppError('sign-in expired; start again', 'UNAUTHORIZED', 401);

    const session = await this.createSession(challenge.userId, context);
    return { user: toUser(row as UserRow), session };
  }

  async validateSession(token: string): Promise<User | null> {
    if (!token) return null;
    const now = this.now();

    const [row] = await this.opts.db
      .select({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        emailVerified: users.emailVerified,
        passwordHash: users.passwordHash,
        googleId: users.googleId,
        totpSecret: users.totpSecret,
        createdAt: users.createdAt,
        lastLoginAt: users.lastLoginAt,
      })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, now)))
      .limit(1);

    return row ? toUser(row as UserRow) : null;
  }

  async revokeSession(token: string): Promise<void> {
    if (!token) return;
    await this.opts.db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
  }

  /**
   * Sign an account out everywhere: every session, and every token an AI
   * client obtained through the OAuth provider. Used when a password is reset
   * or changed, which is what someone does when they suspect an intruder — an
   * intruder who connected an MCP client would otherwise keep refreshing its
   * token for months. `keepSessionToken` spares the session that asked.
   *
   * API keys stay: the user minted each one by hand and sees them listed in
   * Settings, where they can be revoked one by one.
   */
  async revokeAllSessionsFor(userId: string, keepSessionToken?: string): Promise<void> {
    await this.opts.db
      .delete(sessions)
      .where(
        keepSessionToken
          ? and(eq(sessions.userId, userId), ne(sessions.tokenHash, sha256(keepSessionToken)))
          : eq(sessions.userId, userId),
      );
    await this.opts.db
      .update(oauthTokens)
      .set({ revokedAt: this.now() })
      .where(and(eq(oauthTokens.userId, userId), isNull(oauthTokens.revokedAt)));
  }

  // -- Email verification ----------------------------------------------------

  private async issueEmailVerification(
    row: UserRow,
    targetEmail: string,
  ): Promise<{ token: string; url: string; expiresAt: number }> {
    const now = this.now();
    const expiresAt = now + VERIFICATION_TTL_MS;
    const token = generateToken(32);
    const email = this.normaliseEmail(targetEmail);

    await this.opts.db.insert(emailVerificationTokens).values({
      id: nanoid(),
      userId: row.id,
      email,
      tokenHash: sha256(token),
      createdAt: now,
      expiresAt,
      usedAt: null,
    });

    const url = `${this.apiBase()}/auth/verify-email?token=${token}`;
    await this.send({
      to: email,
      subject: 'Verify your BrainStack email',
      text: `Click to verify your email: ${url}\nYou will be asked for the password you signed up with. This link expires in 24 hours.\nIf you did not sign up, ignore this email.`,
      html: `<p>Click to verify your email: <a href="${url}">${url}</a></p><p>You will be asked for the password you signed up with. This link expires in 24 hours.</p><p>If you did not sign up, ignore this email.</p>`,
    });
    return { token, url, expiresAt };
  }

  async resendVerification(rawEmail: string): Promise<{ url: string | null }> {
    const row = await this.rowByEmail(rawEmail);
    if (!row || row.emailVerified) return { url: null };
    if (!this.opts.email) {
      this.opts.logger.warn(
        'verification email requested, but this instance has no email configured',
      );
      return { url: null };
    }
    // One message per address per cooldown: anyone may ask for it, and
    // without a pause they could flood the inbox and the instance's sending
    // quota. The answer is the same either way.
    const [recent] = await this.opts.db
      .select({ createdAt: emailVerificationTokens.createdAt })
      .from(emailVerificationTokens)
      .where(eq(emailVerificationTokens.userId, row.id))
      .orderBy(desc(emailVerificationTokens.createdAt))
      .limit(1);
    if (recent && recent.createdAt > this.now() - EMAIL_COOLDOWN_MS) return { url: null };

    const issued = await this.issueEmailVerification(row, row.email);
    return { url: issued.url };
  }

  /**
   * Verifies the address, given the password the account was created with.
   *
   * The link alone is not enough. Anyone may sign up with an address that is
   * allowed in (an invitation is pending for it, say) and pick the password;
   * if its real owner then opened the mail and the link sufficed, the account
   * would be verified with a stranger's password. Asking for the password ties
   * the verification to whoever created the account. The real owner, who does
   * not know it, uses "forgot password" instead, which sets a new one and
   * verifies the address (see `consumePasswordReset`).
   *
   * A wrong password leaves the token unused, so the person can try again.
   */
  async consumeEmailVerification(token: string, password: string): Promise<User> {
    const tokenHash = sha256(token);
    const now = this.now();

    const [pending] = await this.opts.db
      .select({ userId: emailVerificationTokens.userId, passwordHash: users.passwordHash })
      .from(emailVerificationTokens)
      .innerJoin(users, eq(users.id, emailVerificationTokens.userId))
      .where(
        and(
          eq(emailVerificationTokens.tokenHash, tokenHash),
          isNull(emailVerificationTokens.usedAt),
          gt(emailVerificationTokens.expiresAt, now),
        ),
      )
      .limit(1);
    if (!pending) {
      throw await this.explainFailedClaim(emailVerificationTokens, tokenHash, now);
    }

    let ok = false;
    try {
      ok = await verifyPassword(pending.passwordHash ?? DECOY_HASH, password);
    } catch {
      ok = false;
    }
    if (!pending.passwordHash || !ok) {
      throw new AppError('incorrect password', 'UNAUTHORIZED', 401);
    }

    const [claimed] = await this.opts.db
      .update(emailVerificationTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(emailVerificationTokens.tokenHash, tokenHash),
          isNull(emailVerificationTokens.usedAt),
          gt(emailVerificationTokens.expiresAt, now),
        ),
      )
      .returning({ userId: emailVerificationTokens.userId });

    if (!claimed) {
      throw await this.explainFailedClaim(emailVerificationTokens, tokenHash, now);
    }

    const [row] = await this.opts.db
      .update(users)
      .set({ emailVerified: true, lastLoginAt: now, updatedAt: now })
      .where(eq(users.id, claimed.userId))
      .returning();

    if (!row) throw new AppError('user not found', 'NOT_FOUND', 404);
    return toUser(row as UserRow);
  }

  // -- Password reset --------------------------------------------------------

  /**
   * Also the way an account without a password gets one.
   *
   * The accounts that predate password sign-in have no hash, and would
   * otherwise be stuck: signup rejects them as existing, and a reset that
   * required a current password would never issue. Whoever opens the link
   * controls the address, which is the same proof a reset ever had.
   */
  async requestPasswordReset(rawEmail: string): Promise<PasswordResetRequestResult> {
    // Refused before the lookup, the same for every address, so it says
    // something about the instance and nothing about the account. Saying it
    // beats "check your email" for a message that will never come: the person
    // learns to ask whoever runs the server for the reset-password command.
    if (!this.opts.email) throw emailUnavailable();

    const row = await this.rowByEmail(rawEmail);
    if (!row) {
      // Do not leak account existence — the caller reports success either way.
      return { token: null, url: null, expiresAt: null };
    }

    const now = this.now();

    // One message per address per cooldown, as for verification. A new link
    // replaces the ones before it, so only the latest email works.
    const [recent] = await this.opts.db
      .select({ createdAt: passwordResetTokens.createdAt })
      .from(passwordResetTokens)
      .where(and(eq(passwordResetTokens.userId, row.id), isNull(passwordResetTokens.usedAt)))
      .orderBy(desc(passwordResetTokens.createdAt))
      .limit(1);
    if (recent && recent.createdAt > now - EMAIL_COOLDOWN_MS) {
      return { token: null, url: null, expiresAt: null };
    }
    await this.opts.db
      .delete(passwordResetTokens)
      .where(and(eq(passwordResetTokens.userId, row.id), isNull(passwordResetTokens.usedAt)));

    const expiresAt = now + RESET_TTL_MS;
    const token = generateToken(32);

    await this.opts.db.insert(passwordResetTokens).values({
      id: nanoid(),
      userId: row.id,
      tokenHash: sha256(token),
      createdAt: now,
      expiresAt,
      usedAt: null,
    });

    const url = `${this.appBase()}/reset-password?token=${token}`;
    await this.send({
      to: row.email,
      subject: 'Reset your BrainStack password',
      text: `Reset your password: ${url}\nThis link expires in 1 hour. Ignore this email if you didn't request it.`,
      html: `<p>Reset your password: <a href="${url}">${url}</a></p><p>This link expires in 1 hour. Ignore this email if you didn't request it.</p>`,
    });
    return { token, url, expiresAt };
  }

  async consumePasswordReset(token: string, newPassword: string): Promise<User> {
    const policyError = validatePassword(newPassword);
    if (policyError) throw new AppError(policyError, 'INVALID_INPUT', 400);

    const tokenHash = sha256(token);
    const now = this.now();
    const newHash = await hashPassword(newPassword);

    const [claimed] = await this.opts.db
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(passwordResetTokens.tokenHash, tokenHash),
          isNull(passwordResetTokens.usedAt),
          gt(passwordResetTokens.expiresAt, now),
        ),
      )
      .returning({ userId: passwordResetTokens.userId });

    if (!claimed) {
      throw await this.explainFailedClaim(passwordResetTokens, tokenHash, now);
    }

    const [row] = await this.opts.db
      .update(users)
      // Opening the link proves control of the address, which is exactly what
      // verification asks for — so an account that arrives here unverified
      // leaves verified, rather than setting a password it cannot sign in with.
      .set({ passwordHash: newHash, emailVerified: true, updatedAt: now })
      .where(eq(users.id, claimed.userId))
      .returning();

    if (!row) throw new AppError('user not found', 'NOT_FOUND', 404);

    // Whoever knew the old password loses their sessions with it.
    await this.revokeAllSessionsFor(claimed.userId);
    return toUser(row as UserRow);
  }

  /**
   * The operator's way back into an account when the instance cannot send a
   * reset link: sets a new random password, verifies the address and signs
   * out every session. Only reachable from the server's command line.
   */
  async resetPasswordFromServer(rawEmail: string): Promise<string> {
    const row = await this.rowByEmail(rawEmail);
    if (!row) throw new AppError('no account with that email', 'NOT_FOUND', 404);

    const password = generateToken(12);
    const now = this.now();
    await this.opts.db
      .update(users)
      .set({ passwordHash: await hashPassword(password), emailVerified: true, updatedAt: now })
      .where(eq(users.id, row.id));
    await this.revokeAllSessionsFor(row.id);
    return password;
  }

  /**
   * Change the password and sign out every other session and connected AI
   * client. `currentSessionToken` is the session that asked, which stays.
   */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    currentSessionToken?: string,
  ): Promise<void> {
    const row = await this.rowById(userId);
    if (!row || !row.passwordHash) {
      throw new AppError('no password set on this account', 'INVALID_INPUT', 400);
    }

    const ok = await verifyPassword(row.passwordHash, currentPassword);
    if (!ok) throw new AppError('current password is incorrect', 'UNAUTHORIZED', 401);

    const policyError = validatePassword(newPassword);
    if (policyError) throw new AppError(policyError, 'INVALID_INPUT', 400);

    const now = this.now();
    await this.opts.db
      .update(users)
      .set({ passwordHash: await hashPassword(newPassword), updatedAt: now })
      .where(eq(users.id, userId));
    await this.revokeAllSessionsFor(userId, currentSessionToken);
  }

  // -- Google OAuth helpers --------------------------------------------------

  async findUserByGoogleId(googleId: string): Promise<User | null> {
    const [row] = await this.opts.db
      .select()
      .from(users)
      .where(eq(users.googleId, googleId))
      .limit(1);
    return row ? toUser(row as UserRow) : null;
  }

  /**
   * Link a Google identity to an account, creating it if the email is new.
   *
   * Two refusals, both about account takeover:
   *
   * Google's own claim that the address is verified is required, because an
   * unverified one proves only that somebody typed it.
   *
   * And an existing local account that has never verified its email cannot be
   * linked to. Otherwise anyone could sign up with somebody else's address,
   * wait for them to arrive through Google, and end up holding a password on
   * their account.
   */
  async upsertGoogleUser(input: {
    googleId: string;
    email: string;
    googleEmailVerified: boolean;
    displayName?: string | null;
  }): Promise<User> {
    const email = this.normaliseEmail(input.email);

    if (!input.googleEmailVerified) {
      throw new AppError('google email is unverified', 'FORBIDDEN', 403);
    }

    const existing = await this.rowByEmail(email);
    // Signing in with Google creates an account, and the same people may do
    // that as may sign up with a password.
    if (!existing) await this.assertMaySignUp(email);
    if (existing && !existing.emailVerified && existing.passwordHash) {
      throw new AppError(
        'local account exists and is not verified; verify it before linking Google',
        'FORBIDDEN',
        403,
      );
    }

    const now = this.now();

    const [row] = await this.opts.db
      .insert(users)
      .values({
        id: nanoid(),
        email,
        displayName: cleanDisplayName(input.displayName),
        emailVerified: true,
        googleId: input.googleId,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
      })
      .onConflictDoUpdate({
        target: users.email,
        set: {
          googleId: input.googleId,
          emailVerified: true,
          lastLoginAt: now,
          updatedAt: now,
        },
        // The refusal above, again inside the statement. A password sign-up
        // for this address landing between that read and this write would
        // otherwise be merged: the stranger's password on the Google
        // owner's verified account.
        setWhere: sql`${users.emailVerified} = true OR ${users.passwordHash} IS NULL`,
      })
      .returning();

    if (!row) {
      throw new AppError(
        'local account exists and is not verified; verify it before linking Google',
        'FORBIDDEN',
        403,
      );
    }
    const user = toUser(row as UserRow);
    if (!existing) {
      await this.opts.emit?.({
        type: 'auth.signed_up',
        userId: user.id,
        actorId: user.id,
        method: 'google',
      });
    }
    return user;
  }

  async unlinkGoogle(userId: string): Promise<void> {
    const row = await this.rowById(userId);
    if (!row) throw new AppError('user not found', 'NOT_FOUND', 404);
    if (!row.passwordHash) {
      // Unlinking the only way in would lock the account.
      throw new AppError('set a password before unlinking Google', 'INVALID_INPUT', 400);
    }
    await this.opts.db
      .update(users)
      .set({ googleId: null, updatedAt: this.now() })
      .where(eq(users.id, userId));
  }

  // -- Profile ---------------------------------------------------------------

  /**
   * Set the name other people see.
   *
   * It is not decoration: this is what shows up next to a folder in someone
   * else's "shared with me", so an account with no name is an email address
   * to whoever received the share. Blank clears it back to null rather than
   * storing an empty string, so "unset" has one representation.
   */
  async updateProfile(userId: string, input: { displayName?: string | null }): Promise<User> {
    const row = await this.rowById(userId);
    if (!row) throw new AppError('user not found', 'NOT_FOUND', 404);

    const patch: { displayName?: string | null; updatedAt: number } = { updatedAt: this.now() };

    if (input.displayName !== undefined) {
      const trimmed = (input.displayName ?? '').trim();
      // Too long is refused here, where the person typed it and can shorten it.
      if (trimmed.length > MAX_DISPLAY_NAME) {
        throw new AppError(
          `display name is longer than ${MAX_DISPLAY_NAME} characters`,
          'INVALID_INPUT',
          400,
        );
      }
      patch.displayName = cleanDisplayName(trimmed);
    }

    const [updated] = await this.opts.db
      .update(users)
      .set(patch)
      .where(eq(users.id, userId))
      .returning();

    return toUser(updated as UserRow);
  }

  // -- Misc ------------------------------------------------------------------

  /** Get-or-create without a password, for invites and for seeding. */
  async ensureUser(rawEmail: string): Promise<User> {
    const email = this.normaliseEmail(rawEmail);
    const now = this.now();

    const [row] = await this.opts.db
      .insert(users)
      .values({
        id: nanoid(),
        email,
        displayName: null,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null,
      })
      // No-op update rather than DO NOTHING, so RETURNING always yields a row.
      .onConflictDoUpdate({ target: users.email, set: { email: sql`excluded.email` } })
      .returning();

    if (!row) throw new AppError('could not create user', 'INTERNAL', 500);
    return toUser(row as UserRow);
  }

  /**
   * The claim already failed; this only decides which error to report. Kept
   * separate so the atomic path stays a single statement.
   */
  private async explainFailedClaim(
    table: typeof emailVerificationTokens | typeof passwordResetTokens,
    tokenHash: string,
    now: number,
  ): Promise<AppError> {
    const [row] = await this.opts.db
      .select({ usedAt: table.usedAt, expiresAt: table.expiresAt })
      .from(table)
      .where(eq(table.tokenHash, tokenHash))
      .limit(1);

    if (!row) return new AppError('invalid token', 'UNAUTHORIZED', 401);
    if (row.usedAt != null) return new AppError('token already used', 'UNAUTHORIZED', 401);
    if (row.expiresAt < now) return new AppError('token expired', 'UNAUTHORIZED', 401);
    return new AppError('invalid token', 'UNAUTHORIZED', 401);
  }
}

function emailUnavailable(): AppError {
  return new AppError(
    'this instance has no email configured, so it cannot send this message; ask its owner',
    'UNAVAILABLE',
    503,
  );
}
