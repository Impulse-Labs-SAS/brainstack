// Approving a delete an assistant asked for: the same outcome as the person
// deleting it themselves — it goes to the owner's trash. Permission is checked
// again here, because a grant may have changed since the assistant asked.

import { AppError } from '../lib/errors.js';

import type { NoteService } from './NoteService.js';
import type { SharingService } from './SharingService.js';

export interface ApprovedDelete {
  ownerId: string;
  path: string;
  deleted: string[];
  deletedFolders: string[];
  trashId: string | null;
}

export async function approveDeleteRequest(
  deps: { sharing: SharingService; notes: NoteService },
  userId: string,
  requestId: string,
): Promise<ApprovedDelete> {
  const request = await deps.sharing.takeDeleteRequest(userId, requestId);
  if (!request) throw new AppError('no such delete request, or it expired', 'NOT_FOUND', 404);
  await deps.sharing.assertCanWrite(userId, request.ownerId, request.path);
  const result = await deps.notes.remove(request.ownerId, request.path, {
    recursive: true,
    by: { userId, requestedBy: request.requestedBy },
  });
  return { ownerId: request.ownerId, path: request.path, ...result };
}
