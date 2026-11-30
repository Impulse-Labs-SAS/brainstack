'use client';

// Asked before a link in a note leaves BrainStack: names where it goes, so a
// link whose text says one thing and whose address says another is caught
// before the click hands that address over. See lib/external-link.ts.

import { Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components';

import { Button } from '@/components/ui/button';
import type { LinkDestination } from '@/lib/external-link';

export function ExternalLinkDialog({
  destination,
  onClose,
}: {
  destination: LinkDestination | null;
  onClose(): void;
}) {
  const open = () => {
    if (!destination) return;
    window.open(destination.href, '_blank', 'noopener,noreferrer');
    onClose();
  };
  return (
    <ModalOverlay
      isOpen={destination !== null}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
      isDismissable
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[18vh]"
    >
      <Modal className="w-[min(460px,90vw)] rounded-lg border border-border bg-bg-surface p-4 shadow-2xl">
        <Dialog role="alertdialog" className="outline-none" data-external-link-dialog>
          {destination && (
            <>
              <Heading slot="title" className="mb-3 text-sm font-medium text-fg-primary">
                {destination.kind === 'web'
                  ? 'This link goes to another site'
                  : 'This link opens another app'}
              </Heading>
              <div
                className="break-all font-mono text-base text-fg-primary"
                data-external-link-host
              >
                {destination.kind === 'web'
                  ? destination.host
                  : destination.scheme || 'an address that does not parse'}
              </div>
              <div className="mt-3 mb-1 text-[11px] text-fg-muted">Full address</div>
              <div className="max-h-32 overflow-y-auto break-all rounded border border-border-subtle bg-bg-elevated px-2 py-1.5 font-mono text-[12px] text-fg-secondary">
                {destination.href}
              </div>
              <p className="mt-3 text-[12px] text-fg-muted">
                Anything in the address reaches whoever runs that site. Open it only if you expected
                it.
              </p>
              <div className="mt-4 flex justify-end gap-2">
                {/* Focus starts on Cancel: Enter, pressed without reading, opens nothing. */}
                <Button size="sm" autoFocus onPress={onClose}>
                  Cancel
                </Button>
                <Button size="sm" intent="primary" onPress={open}>
                  Open link
                </Button>
              </div>
            </>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
