// Postgres migrations for the BrainStack store.
//
// Same contract as the sqlite ones: ordered and recorded in
// `_brainstack_migrations`. Declared as a list of individual statements rather
// than one blob because the Neon HTTP driver runs a single statement per round
// trip. Every statement is `IF NOT EXISTS`, so a partially applied migration is
// safe to re-run — which is what stands in for the transaction we cannot open
// over HTTP.
//
// ## Adding one
//
// Do not write the SQL by hand. Edit `schema.ts`, then:
//
//     pnpm db:generate
//
// `drizzle-kit` diffs the schema against its snapshot and writes the statements
// to `src/pg/drizzle/`. Copy them into a new `PgMigration` at the end of the
// list below, adding `IF NOT EXISTS` where it applies — the generator does not,
// because it assumes a migration runs exactly once inside a transaction, and
// ours cannot.
//
// `schema-parity.test.ts` applies both this list and the generated SQL to two
// empty databases and fails if the results differ, so a migration that does not
// match the schema it came from does not get past the test run.
//
// 0001-0005 predate the generator and were written by hand. The snapshot was
// baselined against them, so diffs from here on are real diffs.

export interface PgMigration {
  name: string;
  statements: readonly string[];
}

/**
 * The search vector indexes each note twice, and both halves earn their place:
 *
 *  - `simple` keeps words unstemmed, which is what makes prefix search work.
 *    FTS5 behaved this way, so `despleg` still finds "desplegamos".
 *  - `spanish` stores stems, so "notas" also finds "nota".
 *
 * Querying the union of both gives prefix matching *and* morphology. Configs are
 * inlined as literals because Postgres only accepts `to_tsvector` in a generated
 * column when the config is constant — that is what makes it IMMUTABLE.
 */
const init: PgMigration = {
  name: '0001_pg_init',
  statements: [
    `CREATE TABLE IF NOT EXISTS notes (
       path         TEXT PRIMARY KEY,
       title        TEXT NOT NULL,
       frontmatter  JSONB NOT NULL DEFAULT '{}'::jsonb,
       body         TEXT NOT NULL,
       updated_at   BIGINT NOT NULL,
       created_at   BIGINT NOT NULL,
       checksum     TEXT NOT NULL,
       body_tsv     tsvector GENERATED ALWAYS AS (
         setweight(to_tsvector('simple',  coalesce(title, '')), 'A') ||
         setweight(to_tsvector('spanish', coalesce(title, '')), 'A') ||
         setweight(to_tsvector('simple',  coalesce(body,  '')), 'B') ||
         setweight(to_tsvector('spanish', coalesce(body,  '')), 'B')
       ) STORED
     )`,
    `CREATE INDEX IF NOT EXISTS idx_notes_tsv ON notes USING GIN (body_tsv)`,
    `CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes (updated_at DESC)`,
    `CREATE TABLE IF NOT EXISTS api_keys (
       id           TEXT PRIMARY KEY,
       name         TEXT NOT NULL,
       prefix       TEXT NOT NULL,
       token_hash   TEXT NOT NULL UNIQUE,
       created_at   BIGINT NOT NULL,
       last_used_at BIGINT,
       revoked_at   BIGINT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys (token_hash)`,
  ],
};

/**
 * Added after the spike. Kept as a separate migration rather than folded into
 * 0001 so a database that already ran the spike migrates forward instead of
 * silently missing these tables.
 */
const graphAndAuth: PgMigration = {
  name: '0002_pg_graph_auth',
  statements: [
    `CREATE TABLE IF NOT EXISTS links (
       source_path TEXT NOT NULL REFERENCES notes(path) ON DELETE CASCADE,
       target_path TEXT NOT NULL,
       target_type TEXT NOT NULL,
       link_kind   TEXT NOT NULL,
       alias       TEXT,
       section     TEXT,
       position    INTEGER NOT NULL,
       PRIMARY KEY (source_path, target_path, position)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_links_target ON links (target_path)`,
    `CREATE INDEX IF NOT EXISTS idx_links_source ON links (source_path)`,

    `CREATE TABLE IF NOT EXISTS tags (
       note_path TEXT NOT NULL REFERENCES notes(path) ON DELETE CASCADE,
       tag       TEXT NOT NULL,
       PRIMARY KEY (note_path, tag)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_tags_tag ON tags (tag)`,

    `CREATE TABLE IF NOT EXISTS users (
       id            TEXT PRIMARY KEY,
       email         TEXT NOT NULL UNIQUE,
       display_name  TEXT,
       created_at    BIGINT NOT NULL,
       last_login_at BIGINT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_users_email ON users (email)`,

    `CREATE TABLE IF NOT EXISTS sessions (
       id         TEXT PRIMARY KEY,
       user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       token_hash TEXT NOT NULL UNIQUE,
       created_at BIGINT NOT NULL,
       expires_at BIGINT NOT NULL,
       user_agent TEXT,
       ip_address TEXT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id)`,

    `CREATE TABLE IF NOT EXISTS magic_link_tokens (
       id          TEXT PRIMARY KEY,
       email       TEXT NOT NULL,
       token_hash  TEXT NOT NULL UNIQUE,
       created_at  BIGINT NOT NULL,
       expires_at  BIGINT NOT NULL,
       consumed_at BIGINT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_magic_token_hash ON magic_link_tokens (token_hash)`,

    // 0001 shipped api_keys without an owner or scopes. Both are nullable/defaulted
    // so an already-migrated spike database takes this without a backfill.
    `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS user_id TEXT REFERENCES users(id) ON DELETE CASCADE`,
    `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scopes JSONB NOT NULL DEFAULT '[]'::jsonb`,
    `CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys (user_id)`,
  ],
};

/**
 * Ownership and folder sharing, ported from the May line (see
 * `rescate/mayo-tree-sharing`, docs/Sharing-design.md §4).
 *
 * `owner_id` is nullable because the notes already in the database predate it;
 * OwnerBackfill assigns them on boot. `links` and `tags` deliberately do not
 * carry it — they inherit the owner of their note through a join, so there is
 * one place where ownership can be wrong instead of three.
 *
 * The May migration also added `owner_id` to `attachments`. That table does not
 * exist here: binaries do not belong in Postgres, and Netlify Blobs is not
 * wired up yet.
 */
const ownerAndSharing: PgMigration = {
  name: '0003_pg_owner_sharing',
  statements: [
    `ALTER TABLE notes ADD COLUMN IF NOT EXISTS owner_id TEXT REFERENCES users(id)`,
    `CREATE INDEX IF NOT EXISTS idx_notes_owner ON notes (owner_id)`,

    `CREATE TABLE IF NOT EXISTS folder_shares (
       id                  TEXT PRIMARY KEY,
       folder_path         TEXT NOT NULL,
       owner_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       shared_with_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       granted_at          BIGINT NOT NULL,
       granted_by          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       UNIQUE (folder_path, owner_id, shared_with_user_id)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_folder_shares_target
       ON folder_shares (shared_with_user_id, folder_path)`,
    `CREATE INDEX IF NOT EXISTS idx_folder_shares_owner
       ON folder_shares (owner_id, folder_path)`,

    `CREATE TABLE IF NOT EXISTS folder_share_invites (
       id                  TEXT PRIMARY KEY,
       folder_path         TEXT NOT NULL,
       owner_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       mode                TEXT NOT NULL CHECK (mode IN ('email', 'link')),
       invitee_email       TEXT,
       token_hash          TEXT NOT NULL UNIQUE,
       expires_at          BIGINT NOT NULL,
       accepted_at         BIGINT,
       accepted_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
       revoked_at          BIGINT,
       created_at          BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_share_invites_owner
       ON folder_share_invites (owner_id, folder_path)`,
    `CREATE INDEX IF NOT EXISTS idx_share_invites_email
       ON folder_share_invites (invitee_email)`,
  ],
};

/**
 * Email + password, Google OAuth and optional TOTP, ported from the May line
 * (migration 0004_password_oauth_totp).
 *
 * `email_verified` becomes a real BOOLEAN rather than the 0/1 integer sqlite
 * forced, and every timestamp is BIGINT epoch millis like the rest of this
 * schema.
 *
 * `magic_link_tokens` is deliberately left standing. The May line dropped it
 * when it replaced magic links with passwords, but the rows in it belong to
 * sessions handed out by the Netlify line, and dropping a table is not
 * something a migration should do on the way past.
 */
const fullAuth: PgMigration = {
  name: '0004_pg_auth_full',
  statements: [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at BIGINT NOT NULL DEFAULT 0`,
    // Partial, so the many users without a Google account do not collide on null.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users (google_id)
       WHERE google_id IS NOT NULL`,

    `CREATE TABLE IF NOT EXISTS password_reset_tokens (
       id         TEXT PRIMARY KEY,
       user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       token_hash TEXT NOT NULL UNIQUE,
       created_at BIGINT NOT NULL,
       expires_at BIGINT NOT NULL,
       used_at    BIGINT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens (user_id)`,

    `CREATE TABLE IF NOT EXISTS email_verification_tokens (
       id         TEXT PRIMARY KEY,
       user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       email      TEXT NOT NULL,
       token_hash TEXT NOT NULL UNIQUE,
       created_at BIGINT NOT NULL,
       expires_at BIGINT NOT NULL,
       used_at    BIGINT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_email_verification_user
       ON email_verification_tokens (user_id)`,

    `CREATE TABLE IF NOT EXISTS totp_backup_codes (
       id         TEXT PRIMARY KEY,
       user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       code_hash  TEXT NOT NULL UNIQUE,
       used_at    BIGINT,
       created_at BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_totp_backup_user ON totp_backup_codes (user_id)`,

    `CREATE TABLE IF NOT EXISTS oauth_states (
       state         TEXT PRIMARY KEY,
       code_verifier TEXT NOT NULL,
       redirect_to   TEXT,
       created_at    BIGINT NOT NULL,
       expires_at    BIGINT NOT NULL
     )`,
  ],
};

/**
 * Folders that exist on their own.
 *
 * The tree is derived from note paths, which covers every folder that has
 * something in it and none that do not. On a filesystem an empty directory
 * exists by itself; here it needs a row, or "new folder" has nothing to create
 * and has to invent a note to stand in for one.
 *
 * A folder may also be implied by a note beneath it and never appear here. The
 * tree unions both, so this table holds only what would otherwise be invisible.
 */
const folders: PgMigration = {
  name: '0005_pg_folders',
  statements: [
    `CREATE TABLE IF NOT EXISTS folders (
       path       TEXT PRIMARY KEY,
       owner_id   TEXT REFERENCES users(id) ON DELETE CASCADE,
       created_at BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_folders_owner ON folders (owner_id)`,
  ],
};

/**
 * BrainStack as an OAuth provider, so MCP hosts (claude.ai, Claude Code,
 * Cursor) can connect without pasting API keys.
 *
 * Three tables, one per lifetime: clients live until deleted, authorization
 * codes for ten minutes, tokens for hours to days. Everything secret is stored
 * as a sha256 hash, same rule as api_keys and every token table above.
 */
const oauthProvider: PgMigration = {
  name: '0006_pg_oauth_provider',
  statements: [
    `CREATE TABLE IF NOT EXISTS oauth_clients (
       id                         TEXT PRIMARY KEY,
       secret_hash                TEXT,
       name                       TEXT NOT NULL,
       redirect_uris              JSONB NOT NULL DEFAULT '[]'::jsonb,
       token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
       created_at                 BIGINT NOT NULL
     )`,

    `CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
       id             TEXT PRIMARY KEY,
       code_hash      TEXT NOT NULL UNIQUE,
       client_id      TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
       user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       redirect_uri   TEXT NOT NULL,
       code_challenge TEXT NOT NULL,
       scope          TEXT NOT NULL,
       resource       TEXT,
       created_at     BIGINT NOT NULL,
       expires_at     BIGINT NOT NULL,
       consumed_at    BIGINT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_oauth_codes_user
       ON oauth_authorization_codes (user_id)`,

    `CREATE TABLE IF NOT EXISTS oauth_tokens (
       id           TEXT PRIMARY KEY,
       kind         TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
       token_hash   TEXT NOT NULL UNIQUE,
       client_id    TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
       user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       scope        TEXT NOT NULL,
       pair_id      TEXT NOT NULL,
       family_id    TEXT NOT NULL DEFAULT '',
       created_at   BIGINT NOT NULL,
       expires_at   BIGINT NOT NULL,
       revoked_at   BIGINT,
       last_used_at BIGINT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user ON oauth_tokens (user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_oauth_tokens_pair ON oauth_tokens (pair_id)`,
    `CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens (family_id)`,
  ],
};

/**
 * What a share allows.
 *
 * Sharing was read-only until here, so the column defaults to 'read' and every
 * grant that predates it keeps meaning exactly what it meant.
 *
 * The check constraint cannot say IF NOT EXISTS — Postgres has no such form for
 * ADD CONSTRAINT — so it is asked for by name first. Every other statement in
 * this file is re-runnable and this one has to be too: the HTTP driver opens no
 * transaction, so a migration that dies halfway is resumed by running it again.
 */
const sharePermission: PgMigration = {
  name: '0007_pg_share_permission',
  statements: [
    `ALTER TABLE folder_shares
       ADD COLUMN IF NOT EXISTS permission TEXT NOT NULL DEFAULT 'read'`,
    `DO $$
     BEGIN
       IF NOT EXISTS (
         SELECT 1 FROM pg_constraint WHERE conname = 'folder_shares_permission_check'
       ) THEN
         ALTER TABLE folder_shares
           ADD CONSTRAINT folder_shares_permission_check
           CHECK (permission IN ('read', 'write'));
       END IF;
     END $$`,
  ],
};

/**
 * The same permission, on the invite that will become the share.
 *
 * Separate from 0007 rather than folded into it: a migration that has already
 * run is recorded by name and never runs again, so adding statements to one is
 * a way of shipping SQL that silently never executes.
 */
const invitePermission: PgMigration = {
  name: '0008_pg_invite_permission',
  statements: [
    `ALTER TABLE folder_share_invites
       ADD COLUMN IF NOT EXISTS permission TEXT NOT NULL DEFAULT 'read'`,
    `DO $$
     BEGIN
       IF NOT EXISTS (
         SELECT 1 FROM pg_constraint WHERE conname = 'folder_share_invites_permission_check'
       ) THEN
         ALTER TABLE folder_share_invites
           ADD CONSTRAINT folder_share_invites_permission_check
           CHECK (permission IN ('read', 'write'));
       END IF;
     END $$`,
  ],
};

/**
 * Generic frontmatter facets, alongside `tags`. Kept as its own table rather
 * than a wider `tags` (namespacing it `technologies/nextjs`, say) so an
 * object entry (`resources: [{url, label}]`) has somewhere to keep the raw
 * shape (`data`), and so a facet's `key` stays a first-class thing to filter
 * and browse by instead of a string prefix to parse back out.
 */
const facets: PgMigration = {
  name: '0009_pg_facets',
  statements: [
    `CREATE TABLE IF NOT EXISTS facets (
       note_path TEXT NOT NULL REFERENCES notes(path) ON DELETE CASCADE,
       key       TEXT NOT NULL,
       value     TEXT NOT NULL,
       data      JSONB,
       position  INTEGER NOT NULL,
       PRIMARY KEY (note_path, key, position)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_facets_key_value ON facets (key, value)`,
  ],
};

/**
 * What `gather_context` gave each user, for the Sentinel view to list and replay.
 * Pruned on every write, so the table stays a window rather than a log.
 */
const crawlHistory: PgMigration = {
  name: '0010_pg_crawl_history',
  statements: [
    `CREATE TABLE IF NOT EXISTS crawl_history (
       id         TEXT PRIMARY KEY,
       user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       source     TEXT NOT NULL CHECK (source IN ('assistant', 'web')),
       client_ref TEXT,
       prompt     TEXT NOT NULL,
       result     JSONB NOT NULL,
       created_at BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_crawl_history_user_created
       ON crawl_history (user_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_crawl_history_created ON crawl_history (created_at)`,
  ],
};

/**
 * What stops a second factor from being guessed: consecutive wrong codes and
 * the lock they earn, and the last time step accepted, so one code cannot be
 * used twice.
 */
const totpAttempts: PgMigration = {
  name: '0011_pg_totp_attempts',
  statements: [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_failed_attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_locked_until BIGINT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT`,
  ],
};

/**
 * Shares an assistant asked for, waiting for the owner to approve them in the
 * web app; and the people a user no longer accepts shares from.
 *
 * Granting someone a folder reaches another account, so an assistant — which
 * may have read text written by somebody else — can only ask. And a share
 * lands in the recipient's vault uninvited, so the recipient can leave it and
 * refuse more from the same person.
 */
const shareRequestsAndBlocks: PgMigration = {
  name: '0012_pg_share_requests_and_blocks',
  statements: [
    `CREATE TABLE IF NOT EXISTS share_requests (
       id           TEXT PRIMARY KEY,
       owner_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       folder_path  TEXT NOT NULL,
       email        TEXT NOT NULL,
       permission   TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read', 'write')),
       requested_by TEXT,
       created_at   BIGINT NOT NULL,
       expires_at   BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_share_requests_owner ON share_requests (owner_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS share_blocks (
       user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       blocked_owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       created_at       BIGINT NOT NULL,
       PRIMARY KEY (user_id, blocked_owner_id)
     )`,
  ],
};

/**
 * Moves into another vault an assistant asked for, waiting for the person to
 * approve them in the web app — the same reason share requests wait: the
 * assistant may be acting on text somebody else wrote, and the previous owner
 * cannot undo a change of ownership.
 */
const moveRequests: PgMigration = {
  name: '0013_pg_move_requests',
  statements: [
    `CREATE TABLE IF NOT EXISTS move_requests (
       id            TEXT PRIMARY KEY,
       user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       from_owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       from_path     TEXT NOT NULL,
       to_owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       to_path       TEXT NOT NULL,
       requested_by  TEXT,
       created_at    BIGINT NOT NULL,
       expires_at    BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_move_requests_user ON move_requests (user_id, created_at)`,
  ],
};

/**
 * Email invites store their address lowercased, as accounts and share
 * requests already did. Revoking someone matched the address exactly, so an
 * invite sent to `Ana@x.com` outlived taking `ana@x.com` out of the folder.
 * New invites are written lowercased; this brings the old ones in line.
 * Idempotent: a second run finds nothing to change.
 */
const lowercaseInviteEmails: PgMigration = {
  name: '0014_pg_lowercase_invite_emails',
  statements: [
    `UPDATE folder_share_invites
        SET invitee_email = lower(trim(invitee_email))
      WHERE invitee_email IS NOT NULL
        AND invitee_email <> lower(trim(invitee_email))`,
  ],
};

/**
 * Sign-ins that have passed Google and still owe the second factor. Without a
 * place to hold that half-finished state, the Google callback could only open
 * a session outright, and a second factor stopped nobody who controlled the
 * email address.
 */
const loginChallenges: PgMigration = {
  name: '0015_pg_login_challenges',
  statements: [
    `CREATE TABLE IF NOT EXISTS login_challenges (
       id         TEXT PRIMARY KEY,
       user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       token_hash TEXT NOT NULL UNIQUE,
       created_at BIGINT NOT NULL,
       expires_at BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_login_challenges_user ON login_challenges (user_id)`,
  ],
};

/**
 * `@username` mentions: the name each user is mentioned by, and the mentions
 * waiting for their assistant to pass on. See Sentinel's `handles.ts`.
 */
const userMentions: PgMigration = {
  name: '0016_pg_user_mentions',
  statements: [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS username_told_at BIGINT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users (username)
       WHERE username IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS user_mentions (
       id           TEXT PRIMARY KEY,
       user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       author_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
       owner_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       path         TEXT NOT NULL,
       snippet      TEXT NOT NULL,
       created_at   BIGINT NOT NULL,
       delivered_at BIGINT
     )`,
    `CREATE INDEX IF NOT EXISTS idx_user_mentions_user ON user_mentions (user_id, created_at)`,
  ],
};

/**
 * A mention is handed to the assistant again until the person sees it, and
 * emailed when no assistant was handed it in time. Mentions already handed
 * over count as handed once, so they are repeated like any other.
 */
const mentionDelivery: PgMigration = {
  name: '0017_pg_mention_delivery',
  statements: [
    `ALTER TABLE user_mentions ADD COLUMN IF NOT EXISTS notice_count INTEGER DEFAULT 0 NOT NULL`,
    `ALTER TABLE user_mentions ADD COLUMN IF NOT EXISTS noticed_at BIGINT`,
    `ALTER TABLE user_mentions ADD COLUMN IF NOT EXISTS seen_at BIGINT`,
    `ALTER TABLE user_mentions ADD COLUMN IF NOT EXISTS emailed_at BIGINT`,
    `UPDATE user_mentions SET notice_count = 1, noticed_at = delivered_at
       WHERE delivered_at IS NOT NULL AND notice_count = 0`,
  ],
};

/**
 * When the mentioned person opened the note, for whoever wrote the mention.
 *
 * Nobody recorded reads before this, so a mention already here that was
 * passed on — handed to an assistant, seen, or emailed — counts as read from
 * then: it is never handed on again, so left unread it would read "not
 * opened" forever. One never passed on starts unread and is told as usual.
 */
const mentionRead: PgMigration = {
  name: '0018_pg_mention_read',
  statements: [
    `ALTER TABLE user_mentions ADD COLUMN IF NOT EXISTS read_at BIGINT`,
    `CREATE INDEX IF NOT EXISTS idx_user_mentions_author ON user_mentions (author_id, created_at)`,
    `UPDATE user_mentions SET read_at = COALESCE(seen_at, delivered_at, emailed_at)
       WHERE read_at IS NULL
         AND COALESCE(seen_at, delivered_at, emailed_at) IS NOT NULL`,
  ],
};

/**
 * The trash, and deletes waiting for approval.
 *
 * Every delete keeps what it took in its owner's trash for 30 days
 * (Sentinel's trash.ts says why); a folder delete an assistant asks for waits
 * in `delete_requests` until the person approves it.
 */
const trash: PgMigration = {
  name: '0019_pg_trash',
  statements: [
    `CREATE TABLE IF NOT EXISTS delete_requests (
       id            TEXT PRIMARY KEY,
       user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       owner_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       path          TEXT NOT NULL,
       notes         INTEGER NOT NULL,
       requested_by  TEXT,
       created_at    BIGINT NOT NULL,
       expires_at    BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_delete_requests_user ON delete_requests (user_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS trash_entries (
       id            TEXT PRIMARY KEY,
       owner_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       path          TEXT NOT NULL,
       is_folder     BOOLEAN NOT NULL,
       folders       JSONB NOT NULL DEFAULT '[]'::jsonb,
       note_count    INTEGER NOT NULL,
       deleted_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
       requested_by  TEXT,
       deleted_at    BIGINT NOT NULL,
       expires_at    BIGINT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_trash_entries_owner ON trash_entries (owner_id, deleted_at)`,
    `CREATE INDEX IF NOT EXISTS idx_trash_entries_expires ON trash_entries (expires_at)`,
    `CREATE TABLE IF NOT EXISTS trash_notes (
       entry_id      TEXT NOT NULL REFERENCES trash_entries(id) ON DELETE CASCADE,
       path          TEXT NOT NULL,
       title         TEXT NOT NULL,
       markdown      TEXT NOT NULL,
       created_at    BIGINT NOT NULL,
       updated_at    BIGINT NOT NULL,
       CONSTRAINT trash_notes_pkey PRIMARY KEY (entry_id, path)
     )`,
  ],
};

/**
 * Everyone who has written a note's content, in the order they first did.
 * The owner of a folder shared for writing is not its only author, and an
 * assistant reading the note has to know whose words it is reading. Notes
 * already here start with nobody recorded: who wrote them is not known.
 */
const noteAuthors: PgMigration = {
  name: '0020_pg_note_authors',
  statements: [
    `ALTER TABLE notes ADD COLUMN IF NOT EXISTS authors TEXT[] NOT NULL DEFAULT '{}'`,
    // A note in the trash keeps them, so restoring it does not make it anyone else's.
    `ALTER TABLE trash_notes ADD COLUMN IF NOT EXISTS authors TEXT[] NOT NULL DEFAULT '{}'`,
  ],
};

/**
 * A share waits for its recipient before it gives access.
 *
 * Every grant made before this was live the moment it was made, and its
 * recipient has been using it since; they count as accepted from then, so
 * nothing anybody already reads disappears.
 */
const shareAcceptance: PgMigration = {
  name: '0021_pg_share_acceptance',
  statements: [
    `ALTER TABLE folder_shares ADD COLUMN IF NOT EXISTS accepted_at BIGINT`,
    `ALTER TABLE folder_shares ADD COLUMN IF NOT EXISTS announced_at BIGINT`,
    `UPDATE folder_shares SET accepted_at = granted_at WHERE accepted_at IS NULL`,
  ],
};

export const pgMigrations: readonly PgMigration[] = [
  init,
  graphAndAuth,
  ownerAndSharing,
  fullAuth,
  folders,
  oauthProvider,
  sharePermission,
  invitePermission,
  facets,
  crawlHistory,
  totpAttempts,
  shareRequestsAndBlocks,
  moveRequests,
  lowercaseInviteEmails,
  loginChallenges,
  userMentions,
  mentionDelivery,
  mentionRead,
  trash,
  noteAuthors,
  shareAcceptance,
];
