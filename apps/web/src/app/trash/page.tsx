'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';

import { AppShell } from '@/components/layout/app-shell';
import { Button } from '@/components/ui/button';
import { trpc } from '@/lib/trpc';
import { notePathToRoute } from '@/lib/wikilinks-client';

/*
 * The trash: everything deleted from your vault in the last 30 days — by you,
 * by somebody writing in a folder you share, or by an assistant — restored
 * whole with one tap, or deleted for good.
 *
 * Folder deletes an assistant asked for wait here too. It reads notes other
 * people wrote, so "delete this folder" may not be the user's own idea; an
 * assistant hands the user a link with `?delete=<id>`, and that request is
 * shown first and marked, so approving it is one tap.
 */
export default function TrashPage() {
  return (
    <Suspense fallback={null}>
      <Trash />
    </Suspense>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "in 12 days", for when an entry goes for good. */
function daysLeft(expiresAt: number): string {
  const days = Math.max(0, Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000)));
  return days <= 1 ? 'goes for good within a day' : `goes for good in ${days} days`;
}

function Trash() {
  const params = useSearchParams();
  const focusId = params.get('delete');
  const focusRef = useRef<HTMLLIElement>(null);
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const entries = trpc.trash.list.useQuery();
  const requests = trpc.trash.listDeleteRequests.useQuery();
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const contents = trpc.trash.contents.useQuery({ id: open ?? '' }, { enabled: open !== null });

  const refresh = (): void => {
    void utils.trash.list.invalidate();
    void utils.trash.listDeleteRequests.invalidate();
    void utils.notes.tree.invalidate();
    void utils.notes.list.invalidate();
  };
  const restore = trpc.trash.restore.useMutation({
    onSuccess: () => {
      approve.reset();
      refresh();
    },
  });
  const discard = trpc.trash.discard.useMutation({ onSuccess: refresh });
  const empty = trpc.trash.empty.useMutation({
    onSuccess: () => {
      setConfirmEmpty(false);
      refresh();
    },
  });
  const approve = trpc.trash.approveDeleteRequest.useMutation({
    onSuccess: () => {
      restore.reset();
      refresh();
    },
  });
  const reject = trpc.trash.rejectDeleteRequest.useMutation({ onSuccess: refresh });

  const pending = [...(requests.data ?? [])].sort(
    (a, b) => Number(b.id === focusId) - Number(a.id === focusId),
  );
  const focusMissing =
    focusId !== null && requests.data !== undefined && !requests.data.some((r) => r.id === focusId);
  useEffect(() => {
    focusRef.current?.scrollIntoView({ block: 'center' });
  }, [requests.data]);

  const busy =
    restore.isPending ||
    discard.isPending ||
    empty.isPending ||
    approve.isPending ||
    reject.isPending;
  const error = restore.error ?? discard.error ?? empty.error ?? approve.error ?? reject.error;
  const vault = (owner: string | null) => (owner ? `${owner}'s vault` : 'your vault');

  return (
    <AppShell>
      <div className="flex h-12 items-center border-b border-border-subtle px-4 font-mono text-xs text-fg-muted">
        Trash
      </div>
      <div className="flex-1 space-y-8 overflow-y-auto p-6 text-sm">
        {error && <div className="max-w-3xl text-xs text-danger">{error.message}</div>}
        {restore.data && (
          <div className="max-w-3xl rounded border border-border bg-bg-elevated p-3 text-xs text-fg-primary">
            Restored {restore.data.path} ({plural(restore.data.restored.length, 'note', 'notes')}).{' '}
            {restore.data.restored.length === 1 &&
              restore.data.restored[0] === restore.data.path && (
                <Link
                  className="text-accent hover:underline"
                  href={notePathToRoute(restore.data.path)}
                >
                  Open it
                </Link>
              )}
          </div>
        )}
        {approve.data && (
          <div className="max-w-3xl rounded border border-border bg-bg-elevated p-3 text-xs text-fg-primary">
            Deleted {approve.data.path} ({plural(approve.data.deleted.length, 'note', 'notes')}).{' '}
            {approve.data.ownerId === me.data?.user?.id
              ? 'It is in the trash below if you change your mind.'
              : 'It is in its owner’s trash, where they can restore it.'}
          </div>
        )}
        {focusMissing && !approve.data && (
          <div className="max-w-3xl text-xs text-fg-muted">
            That delete is no longer waiting: it was already approved or declined, or it expired.
          </div>
        )}

        {(requests.data?.length ?? 0) > 0 && (
          <section className="max-w-3xl">
            <h2 className="mb-1 text-base font-medium text-fg-primary">
              Deletes waiting for your approval
            </h2>
            <p className="mb-3 text-xs text-fg-muted">
              An assistant asked to delete these folders. Nothing is deleted until you approve it;
              once approved, the folder and its notes go to the trash.
            </p>
            <ul className="divide-y divide-border-subtle rounded border border-border">
              {pending.map((r) => (
                <li
                  key={r.id}
                  ref={r.id === focusId ? focusRef : undefined}
                  className={`flex items-center gap-3 p-3 ${r.id === focusId ? 'bg-bg-elevated ring-1 ring-inset ring-accent' : ''}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-fg-primary">
                      <span className="font-mono">{r.path}/</span> ·{' '}
                      {plural(r.notes, 'note', 'notes')}
                    </div>
                    <div className="text-xs text-fg-muted">
                      In {vault(r.owner)}
                      {r.requestedBy ? ` · asked by ${r.requestedBy}` : ''} ·{' '}
                      {new Date(r.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <Button size="sm" isDisabled={busy} onPress={() => reject.mutate({ id: r.id })}>
                    Decline
                  </Button>
                  <Button
                    size="sm"
                    intent="danger"
                    isDisabled={busy}
                    onPress={() => approve.mutate({ id: r.id })}
                  >
                    Delete folder
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="max-w-3xl">
          <div className="mb-1 flex items-center gap-3">
            <h2 className="flex-1 text-base font-medium text-fg-primary">Deleted notes</h2>
            {(entries.data?.length ?? 0) > 0 &&
              (confirmEmpty ? (
                <>
                  <span className="text-xs text-fg-muted">Delete everything here for good?</span>
                  <Button size="sm" isDisabled={busy} onPress={() => setConfirmEmpty(false)}>
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    intent="danger"
                    isDisabled={busy}
                    onPress={() => empty.mutate()}
                  >
                    Empty trash
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  intent="danger"
                  isDisabled={busy}
                  onPress={() => setConfirmEmpty(true)}
                >
                  Empty trash
                </Button>
              ))}
          </div>
          <p className="mb-3 text-xs text-fg-muted">
            What was deleted from your vault in the last 30 days. Restoring puts it back where it
            was, with every note in it; it does not share a folder again.
          </p>
          <ul className="divide-y divide-border-subtle rounded border border-border">
            {(entries.data ?? []).map((e) => (
              <li key={e.id} className="p-3">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-fg-primary">
                      <span className="font-mono">
                        {e.path}
                        {e.isFolder ? '/' : ''}
                      </span>
                      {e.isFolder && (
                        <>
                          {' · '}
                          <button
                            type="button"
                            className="text-xs text-fg-muted hover:text-fg-primary hover:underline"
                            onClick={() => setOpen(open === e.id ? null : e.id)}
                          >
                            {plural(e.noteCount, 'note', 'notes')}
                          </button>
                        </>
                      )}
                    </div>
                    <div className="text-xs text-fg-muted">
                      Deleted {new Date(e.deletedAt).toLocaleString()}
                      {e.deletedBy ? ` by ${e.deletedBy}` : ''}
                      {e.requestedBy ? ` through ${e.requestedBy}` : ''} · {daysLeft(e.expiresAt)}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    intent="danger"
                    isDisabled={busy}
                    onPress={() => discard.mutate({ id: e.id })}
                  >
                    Delete for good
                  </Button>
                  <Button
                    size="sm"
                    intent="primary"
                    isDisabled={busy}
                    onPress={() => restore.mutate({ id: e.id })}
                  >
                    Restore
                  </Button>
                </div>
                {open === e.id && (
                  <ul className="mt-2 space-y-0.5 pl-3 font-mono text-xs text-fg-muted">
                    {(contents.data ?? []).map((p) => (
                      <li key={p} className="truncate">
                        {p}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
            {entries.data?.length === 0 && (
              <li className="p-3 text-xs text-fg-muted">The trash is empty.</li>
            )}
          </ul>
        </section>
      </div>
    </AppShell>
  );
}
