'use client';

// Whether the people you mentioned in this note have opened it. Shown to the
// note's mention writer only — the server answers with their own mentions and
// nobody else's — and only once there is one, so a note without mentions
// looks as it always did.

import { Check, Clock } from 'lucide-react';

import { relativeTime } from '@/lib/relative-time';
import { trpc } from '@/lib/trpc';

/** Often enough to see a read land while the note is open, rarely enough to cost nothing. */
const REFRESH_MS = 60_000;

export function MentionReads({ path, ownerId }: { path: string; ownerId?: string }) {
  const sent = trpc.mentions.sentIn.useQuery(
    { path, ...(ownerId ? { ownerId } : {}) },
    { enabled: !!path, refetchInterval: REFRESH_MS, refetchOnWindowFocus: true, retry: false },
  );
  const people = sent.data ?? [];
  if (people.length === 0) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-subtle px-4 py-1.5 text-xs text-fg-muted"
      aria-label="Mentions you wrote in this note"
    >
      <span>You mentioned</span>
      {people.map((p) => {
        const name = p.username ? `@${p.username}` : (p.displayName ?? 'someone');
        return p.readAt !== null ? (
          <span
            key={name}
            className="inline-flex items-center gap-1 text-fg-primary"
            title={new Date(p.readAt).toLocaleString()}
          >
            <Check className="h-3 w-3" aria-hidden />
            {name} read it {relativeTime(p.readAt)}
          </span>
        ) : (
          <span key={name} className="inline-flex items-center gap-1">
            <Clock className="h-3 w-3" aria-hidden />
            {name} has not opened it yet
          </span>
        );
      })}
    </div>
  );
}
