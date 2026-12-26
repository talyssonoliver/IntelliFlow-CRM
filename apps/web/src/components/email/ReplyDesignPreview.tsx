'use client';

/**
 * MVP-012 (owner 25/12): in Compose, a reply Aurora drafted says that it goes out in the workspace's
 * design with the person's signature, and shows it on request, built from the text now in the
 * editor. One control sends it as an ordinary email instead. Renders nothing when the server says the draft is an ordinary email, or cannot say.
 */
import { useEffect, useRef, useState } from 'react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { DesignedMailFrame } from './DesignedMailFrame';

export interface ReplyDesignPreviewProps {
  /** The email draft open in Compose. */
  draftId: string;
  getBodyHtml: () => string;
  /** The person chose to send it without the design. The look only: gaps still stop the send. */
  ordinary: boolean;
  onOrdinaryChange: (ordinary: boolean) => void;
}

export function ReplyDesignPreview({
  draftId,
  getBodyHtml,
  ordinary,
  onOrdinaryChange,
}: Readonly<ReplyDesignPreviewProps>) {
  const { mutateAsync, isPending } = trpc.replyDraft.previewComposed.useMutation();
  const [designed, setDesigned] = useState(false);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState(false);

  const buildRef = useRef(async () => null as string | null);
  buildRef.current = async () =>
    (await mutateAsync({ emailDraftId: draftId, htmlBody: getBodyHtml() })).html;

  useEffect(() => {
    let current = true;
    buildRef
      .current()
      .then((built) => {
        if (current) setDesigned(built !== null);
      })
      // An API from before the design has no such call: Compose then stays as it was.
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [draftId]);

  if (!designed) return null;

  const show = async () => {
    setError(false);
    try {
      setHtml(await buildRef.current());
    } catch {
      setError(true);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-4 py-2 text-xs text-muted-foreground">
      <output>
        {ordinary
          ? 'Sent as an ordinary email, as written. No design or signature is added.'
          : 'Sent in your workspace\u2019s design, with your default signature.'}
      </output>
      {!ordinary && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isPending}
          onClick={() => void show()}
        >
          Preview email
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => {
          setError(false);
          onOrdinaryChange(!ordinary);
        }}
      >
        {ordinary ? 'Use the design' : 'Send as ordinary email'}
      </Button>
      {error && (
        <span role="alert" className="text-red-700 dark:text-red-300">
          The preview could not be loaded. Try again.
        </span>
      )}
      <Dialog
        open={html !== null}
        onOpenChange={(open) => {
          if (!open) setHtml(null);
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Preview email</DialogTitle>
            <DialogDescription>This is what the person receives.</DialogDescription>
          </DialogHeader>
          {html !== null && <DesignedMailFrame html={html} className="h-[60svh]" />}
        </DialogContent>
      </Dialog>
    </div>
  );
}
