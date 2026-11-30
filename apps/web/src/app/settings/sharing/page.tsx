'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef } from 'react';

import { AppShell } from '@/components/layout/app-shell';
import { Button } from '@/components/ui/button';
import { trpc } from '@/lib/trpc';

/*
 * The decisions about sharing that only a signed-in person can make.
 *
 * An assistant asks to share instead of sharing: it reads notes other people
 * wrote, so "share this with x@y" may not be the user's own idea. Its requests
 * wait here. So do the folders other people shared with you — a share arrives
 * without being asked for, so it waits for you to accept it (unless you
 * accepted one from the same person before), can be left, and its sender
 * refused.
 *
 * An assistant hands the user a link here with `?request=<id>`: that request
 * is shown first and marked, so approving it is one tap.
 *
 * Moving notes into another vault waits here too (`?move=<id>`): it changes
 * who owns them, and the previous owner cannot undo it.
 */
export default function SharingSettingsPage() {
  return (
    <Suspense fallback={null}>
      <SharingSettings />
    </Suspense>
  );
}

function SharingSettings() {
  const params = useSearchParams();
  const focusId = params.get('request');
  const focusMoveId = params.get('move');
  const focusRef = useRef<HTMLLIElement>(null);
  const utils = trpc.useUtils();
  const requests = trpc.sharing.listShareRequests.useQuery();
  const moves = trpc.sharing.listMoveRequests.useQuery();
  const sharedWithMe = trpc.sharing.listSharedWithMe.useQuery();
  const waiting = trpc.sharing.listPendingShares.useQuery();
  const blocked = trpc.sharing.listBlocked.useQuery();

  const refresh = (): void => {
    void utils.sharing.listShareRequests.invalidate();
    void utils.sharing.listMoveRequests.invalidate();
    void utils.sharing.listSharedWithMe.invalidate();
    void utils.sharing.listPendingShares.invalidate();
    void utils.sharing.listBlocked.invalidate();
    void utils.sharing.listMyShares.invalidate();
    void utils.notes.tree.invalidate();
  };
  const approve = trpc.sharing.approveShareRequest.useMutation({ onSuccess: refresh });
  const reject = trpc.sharing.rejectShareRequest.useMutation({ onSuccess: refresh });
  const leave = trpc.sharing.leave.useMutation({ onSuccess: refresh });
  const respond = trpc.sharing.respondToShare.useMutation({ onSuccess: refresh });
  const unblock = trpc.sharing.unblock.useMutation({ onSuccess: refresh });
  const approveMove = trpc.sharing.approveMoveRequest.useMutation({ onSuccess: refresh });
  const rejectMove = trpc.sharing.rejectMoveRequest.useMutation({ onSuccess: refresh });

  const pending = [...(requests.data ?? [])].sort(
    (a, b) => Number(b.id === focusId) - Number(a.id === focusId),
  );
  const focusMissing =
    focusId !== null && requests.data !== undefined && !requests.data.some((r) => r.id === focusId);
  const pendingMoves = [...(moves.data ?? [])].sort(
    (a, b) => Number(b.id === focusMoveId) - Number(a.id === focusMoveId),
  );
  const focusMoveMissing =
    focusMoveId !== null && moves.data !== undefined && !moves.data.some((m) => m.id === focusMoveId);
  useEffect(() => {
    focusRef.current?.scrollIntoView({ block: 'center' });
  }, [requests.data, moves.data]);

  const busy =
    approve.isPending ||
    reject.isPending ||
    leave.isPending ||
    respond.isPending ||
    unblock.isPending ||
    approveMove.isPending ||
    rejectMove.isPending;
  const error =
    approve.error ??
    reject.error ??
    leave.error ??
    respond.error ??
    unblock.error ??
    approveMove.error ??
    rejectMove.error;
  const vault = (owner: string | null) => (owner ? `${owner}'s vault` : 'your vault');

  return (
    <AppShell>
      <div className="flex h-12 items-center border-b border-border-subtle px-4 font-mono text-xs text-fg-muted">
        Settings · Sharing
      </div>
      <div className="flex-1 space-y-8 overflow-y-auto p-6 text-sm">
        {error && <div className="max-w-3xl text-xs text-danger">{error.message}</div>}
        {approve.data && (
          <div className="max-w-3xl rounded border border-border bg-bg-elevated p-3 text-xs text-fg-primary">
            {approve.data.status === 'granted'
              ? `Shared ${approve.data.folderPath} with ${approve.data.email}. Unless they accepted a folder from you before, they see it once they accept it.`
              : `Invitation sent to ${approve.data.email} for ${approve.data.folderPath}.`}
          </div>
        )}
        {focusMissing && !approve.data && (
          <div className="max-w-3xl text-xs text-fg-muted">
            That request is no longer waiting: it was already approved or declined, or it expired.
          </div>
        )}

        <section className="max-w-3xl">
          <h2 className="mb-1 text-base font-medium text-fg-primary">Waiting for your approval</h2>
          <p className="mb-3 text-xs text-fg-muted">
            Shares an assistant asked for. Nothing is shared until you approve it; approving gives
            that address access to the folder and everything under it.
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
                    <span className="font-mono">{r.folderPath}</span> → {r.email}
                  </div>
                  <div className="text-xs text-fg-muted">
                    {r.permission === 'write' ? 'Read and write' : 'Read only'}
                    {r.requestedBy ? ` · asked by ${r.requestedBy}` : ''} ·{' '}
                    {new Date(r.createdAt).toLocaleString()}
                  </div>
                </div>
                <Button size="sm" isDisabled={busy} onPress={() => reject.mutate({ id: r.id })}>
                  Decline
                </Button>
                <Button
                  size="sm"
                  intent="primary"
                  isDisabled={busy}
                  onPress={() => approve.mutate({ id: r.id })}
                >
                  Approve
                </Button>
              </li>
            ))}
            {requests.data?.length === 0 && (
              <li className="p-3 text-xs text-fg-muted">Nothing is waiting.</li>
            )}
          </ul>
        </section>

        {approveMove.data && (
          <div className="max-w-3xl rounded border border-border bg-bg-elevated p-3 text-xs text-fg-primary">
            Moved {approveMove.data.fromPath} ({approveMove.data.movedNotes} note
            {approveMove.data.movedNotes === 1 ? '' : 's'}) to {approveMove.data.path}.
          </div>
        )}
        {focusMoveMissing && !approveMove.data && (
          <div className="max-w-3xl text-xs text-fg-muted">
            That move is no longer waiting: it was already approved or declined, or it expired.
          </div>
        )}

        {(moves.data?.length ?? 0) > 0 && (
          <section className="max-w-3xl">
            <h2 className="mb-1 text-base font-medium text-fg-primary">Moves waiting for your approval</h2>
            <p className="mb-3 text-xs text-fg-muted">
              An assistant asked to move these into another vault. Nothing moves until you approve
              it; approving gives the notes to the destination&apos;s owner, and whoever owned them
              cannot undo it.
            </p>
            <ul className="divide-y divide-border-subtle rounded border border-border">
              {pendingMoves.map((m) => (
                <li
                  key={m.id}
                  ref={m.id === focusMoveId ? focusRef : undefined}
                  className={`flex items-center gap-3 p-3 ${m.id === focusMoveId ? 'bg-bg-elevated ring-1 ring-inset ring-accent' : ''}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-fg-primary">
                      <span className="font-mono">{m.fromPath}</span> → <span className="font-mono">{m.toPath}</span>
                    </div>
                    <div className="text-xs text-fg-muted">
                      From {vault(m.fromOwner)} to {vault(m.toOwner)}
                      {m.requestedBy ? ` · asked by ${m.requestedBy}` : ''} ·{' '}
                      {new Date(m.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <Button size="sm" isDisabled={busy} onPress={() => rejectMove.mutate({ id: m.id })}>
                    Decline
                  </Button>
                  <Button
                    size="sm"
                    intent="primary"
                    isDisabled={busy}
                    onPress={() => approveMove.mutate({ id: m.id })}
                  >
                    Approve
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {(waiting.data?.length ?? 0) > 0 && (
          <section className="max-w-3xl">
            <h2 className="mb-1 text-base font-medium text-fg-primary">Shared with you, waiting for your answer</h2>
            <p className="mb-3 text-xs text-fg-muted">
              Nothing in these folders reaches your tree, your searches or your assistant until you
              accept. Accepting one also accepts what that person shares with you later.
            </p>
            <ul className="divide-y divide-border-subtle rounded border border-border">
              {(waiting.data ?? []).map((s) => (
                <li key={`${s.ownerId}/${s.folderPath}`} className="flex items-center gap-3 p-3">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-fg-primary">{s.folderPath}</div>
                    <div className="text-xs text-fg-muted">
                      From {s.ownerDisplayName ?? s.ownerEmail} ·{' '}
                      {s.permission === 'write' ? 'read and write' : 'read only'}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    intent="danger"
                    isDisabled={busy}
                    onPress={() =>
                      leave.mutate({ ownerId: s.ownerId, folderPath: s.folderPath, block: true })
                    }
                  >
                    Decline and block
                  </Button>
                  <Button
                    size="sm"
                    isDisabled={busy}
                    onPress={() =>
                      respond.mutate({ ownerId: s.ownerId, folderPath: s.folderPath, accept: false })
                    }
                  >
                    Decline
                  </Button>
                  <Button
                    size="sm"
                    intent="primary"
                    isDisabled={busy}
                    onPress={() =>
                      respond.mutate({ ownerId: s.ownerId, folderPath: s.folderPath, accept: true })
                    }
                  >
                    Accept
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="max-w-3xl">
          <h2 className="mb-1 text-base font-medium text-fg-primary">Shared with you</h2>
          <p className="mb-3 text-xs text-fg-muted">
            Folders other people shared with you. Leave one to remove it from your tree; block the
            person to refuse anything else they share.
          </p>
          <ul className="divide-y divide-border-subtle rounded border border-border">
            {(sharedWithMe.data ?? []).map((s) => (
              <li key={`${s.ownerId}/${s.folderPath}`} className="flex items-center gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-fg-primary">{s.folderPath}</div>
                  <div className="text-xs text-fg-muted">
                    From {s.ownerDisplayName ?? s.ownerEmail} ·{' '}
                    {s.permission === 'write' ? 'read and write' : 'read only'}
                  </div>
                </div>
                <Button
                  size="sm"
                  isDisabled={busy}
                  onPress={() => leave.mutate({ ownerId: s.ownerId, folderPath: s.folderPath })}
                >
                  Leave
                </Button>
                <Button
                  size="sm"
                  intent="danger"
                  isDisabled={busy}
                  onPress={() =>
                    leave.mutate({ ownerId: s.ownerId, folderPath: s.folderPath, block: true })
                  }
                >
                  Leave and block
                </Button>
              </li>
            ))}
            {sharedWithMe.data?.length === 0 && (
              <li className="p-3 text-xs text-fg-muted">Nobody has shared a folder with you.</li>
            )}
          </ul>
        </section>

        <section className="max-w-3xl">
          <h2 className="mb-1 text-base font-medium text-fg-primary">Blocked</h2>
          <p className="mb-3 text-xs text-fg-muted">People whose shares you refuse.</p>
          <ul className="divide-y divide-border-subtle rounded border border-border">
            {(blocked.data ?? []).map((b) => (
              <li key={b.ownerId} className="flex items-center gap-3 p-3">
                <div className="min-w-0 flex-1 truncate text-fg-primary">
                  {b.displayName ?? b.email}
                  {b.displayName && <span className="ml-2 text-xs text-fg-muted">{b.email}</span>}
                </div>
                <Button size="sm" isDisabled={busy} onPress={() => unblock.mutate({ ownerId: b.ownerId })}>
                  Unblock
                </Button>
              </li>
            ))}
            {blocked.data?.length === 0 && (
              <li className="p-3 text-xs text-fg-muted">You have not blocked anyone.</li>
            )}
          </ul>
        </section>
      </div>
    </AppShell>
  );
}
