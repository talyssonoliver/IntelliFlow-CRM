'use client';

/**
 * MVP-012 (owner 25/12): in Compose, a reply Aurora drafted says that it goes out in the workspace's
 * design, and shows it on request, built from the text now in the editor. One control sends it as an
 * ordinary email instead. When the server cannot say how the mail will look, that is said and Send
 * waits until the person chooses. Renders nothing for an ordinary draft, or on an API from before
 * the design.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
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
  /** True while nobody knows how the mail will look and the person has not chosen: Send waits. */
  onUndecided: (undecided: boolean) => void;
  /** The mail is being sent: too late to change how it looks. */
  disabled: boolean;
}

/** `plain`: nothing to say about it. `gone`: there was a design, and now the server has no such draft. */
type Look = 'checking' | 'plain' | 'gone' | 'designed' | 'failed';

const isOldApi = (error: unknown) => error instanceof Error && /no procedure/i.test(error.message);

function noteFor(look: Look, ordinary: boolean, signed: boolean | undefined): string {
  if (look === 'gone') return 'This draft can no longer be found, so there is nothing to preview.';
  if (ordinary) return 'Sent as an ordinary email, as written. No design or signature is added.';
  if (look === 'checking') return 'Checking how this email will look\u2026';
  if (signed) return 'Sent in your workspace\u2019s design, with the default signature.';
  // Undefined when the person chose the design without having seen it: nothing is known then.
  if (signed === undefined) return 'Sent in your workspace\u2019s design.';
  return 'Sent in your workspace\u2019s design. No default signature is set, so none is added.';
}

export function ReplyDesignPreview({
  draftId,
  getBodyHtml,
  ordinary,
  onOrdinaryChange,
  onUndecided,
  disabled,
}: Readonly<ReplyDesignPreviewProps>) {
  const { mutateAsync } = trpc.replyDraft.previewComposed.useMutation();
  const [look, setLook] = useState<Look>('checking');
  const [signed, setSigned] = useState<boolean>();
  const [loading, setLoading] = useState(false);
  const [html, setHtml] = useState<string | null>(null);
  const previewRef = useRef<HTMLButtonElement>(null);

  const buildRef = useRef(() => mutateAsync({ emailDraftId: draftId, htmlBody: getBodyHtml() }));
  buildRef.current = () => mutateAsync({ emailDraftId: draftId, htmlBody: getBodyHtml() });
  // Only the newest answer counts: an older one says how another text, or another draft, looked.
  const askedRef = useRef(0);

  const ask = useCallback(async (show: boolean) => {
    askedRef.current += 1;
    const asked = askedRef.current;
    setLoading(true);
    try {
      const built = await buildRef.current();
      if (asked !== askedRef.current) return;
      if (built.html === null) {
        setLook(show ? 'gone' : 'plain');
      } else {
        setSigned(built.signed);
        setLook('designed');
        if (show) setHtml(built.html);
      }
    } catch (error) {
      if (asked === askedRef.current) setLook(isOldApi(error) ? 'plain' : 'failed');
    } finally {
      if (asked === askedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLook('checking');
    ask(false).catch(() => setLook('failed'));
    return () => {
      askedRef.current += 1;
    };
  }, [draftId, ask]);

  const undecided = !ordinary && (look === 'checking' || look === 'failed');
  useEffect(() => {
    onUndecided(undecided);
    return () => onUndecided(false);
  }, [undecided, onUndecided]);

  if (look === 'plain') return null;

  const failed = look === 'failed' && !ordinary;
  const off = disabled || loading;
  const chooseDesign = () => {
    setLook('designed');
    previewRef.current?.focus();
  };

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-4 py-2 text-xs text-muted-foreground">
      {failed ? (
        <span role="alert" className="text-red-700 dark:text-red-300">
          The finished email could not be loaded. Try again, or choose how to send it.
        </span>
      ) : (
        <output>{noteFor(look, ordinary, signed)}</output>
      )}
      {!ordinary && (look === 'designed' || failed) && (
        <Button
          ref={previewRef}
          type="button"
          size="sm"
          variant="outline"
          disabled={off}
          onClick={() => void ask(true)}
        >
          {failed ? 'Try again' : 'Preview email'}
        </Button>
      )}
      {look !== 'gone' && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          // While the first check runs, this is the way to send without waiting for it.
          disabled={disabled || (loading && look !== 'checking')}
          onClick={() => {
            // Going back to the design is a choice too, also when it could not be shown.
            if (ordinary && look === 'failed') setLook('designed');
            onOrdinaryChange(!ordinary);
          }}
        >
          {ordinary ? 'Use the design' : 'Send as ordinary email'}
        </Button>
      )}
      {failed && (
        <Button type="button" size="sm" variant="ghost" disabled={off} onClick={chooseDesign}>
          Use the design
        </Button>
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
