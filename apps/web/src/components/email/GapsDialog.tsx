import { ConfirmationDialog } from '@intelliflow/ui';

/** Asks before an email goes out with text in square brackets (owner 25/12). */
export function GapsDialog({
  gaps,
  onGoBack,
  onSendAnyway,
}: Readonly<{ gaps: readonly string[] | null; onGoBack: () => void; onSendAnyway: () => void }>) {
  return (
    <ConfirmationDialog
      open={gaps !== null}
      onOpenChange={(open) => {
        if (!open) onGoBack();
      }}
      title="Send with text in brackets?"
      description={`This email still says ${gaps?.join(', ') ?? ''}. If that is a detail to fill in, go back and replace it first.`}
      cancelLabel="Go back"
      confirmLabel="Send anyway"
      onConfirm={onSendAnyway}
    />
  );
}
