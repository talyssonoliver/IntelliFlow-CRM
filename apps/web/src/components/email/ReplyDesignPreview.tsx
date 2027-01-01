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

/**
 * How the reply goes out, as the person knows it. The look only: gaps stop the send in any of them.
 * `none`: nothing was said (an ordinary draft, or an API from before the design). `undecided`:
 * nobody knows and the person has not chosen, so Send waits.
 */
export type ReplyLook = 'none' | 'undecided' | 'designed' | 'ordinary';

export interface ReplyDesignPreviewProps {
  /** The email draft open in Compose. */
  draftId: string;
  getBodyHtml: () => string;
  /** What the person was told about the look; must keep its identity. */
  onLook: (look: ReplyLook) => void;
  /** The mail is being sent: too late to change how it looks. */
  disabled: boolean;
}

/** `plain`: nothing to say about it. `gone`: the server no longer has this draft. */
type Look = 'checking' | 'plain' | 'gone' | 'designed' | 'failed';

const isOldApi = (error: unknown) => error instanceof Error && /no procedure/i.test(error.message);

function noteFor(look: Look, ordinary: boolean, signed: boolean | undefined): string {
  if (ordinary) return 'Sent as an ordinary email, as written. No design or signature is added.';
  if (look === 'checking') return 'Checking how this email will look\u2026';
  if (signed) return 'Sent in your workspace\u2019s design, with the default signature.';
  // Undefined when the person chose the design without having seen it: nothing is known then.
  if (signed === undefined) return 'Sent in your workspace\u2019s design.';
  return 'Sent in your workspace\u2019s design. No default signature is set, so none is added.';
}

const PROBLEMS: Partial<Record<Look, string>> = {
  failed: 'The finished email could not be loaded. Try again, or choose how to send it.',
  gone: 'This draft was removed, so the design and signature can\u2019t be added. It can only be sent as an ordinary email.',
};

function lookFor(look: Look, ordinary: boolean): ReplyLook {
  if (look === 'plain') return 'none';
  if (ordinary) return 'ordinary';
  return look === 'designed' ? 'designed' : 'undecided';
}

export function ReplyDesignPreview({
  draftId,
  getBodyHtml,
  onLook,
  disabled,
}: Readonly<ReplyDesignPreviewProps>) {
  const { mutateAsync } = trpc.replyDraft.previewComposed.useMutation();
  const [look, setLook] = useState<Look>('checking');
  const [ordinary, setOrdinary] = useState(false);
  const [signed, setSigned] = useState<boolean>();
  const [loading, setLoading] = useState(false);
  const [html, setHtml] = useState<string | null>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLDivElement>(null);
  /** A pressed button may go away with the answer; the note then takes the keyboard's place. */
  const pressedRef = useRef(false);

  const build = {
    disabled,
    text: getBodyHtml,
    ask: (htmlBody: string) => mutateAsync({ emailDraftId: draftId, htmlBody }),
  };
  const buildRef = useRef(build);
  buildRef.current = build;
  // Only the newest answer counts: an older one says how another text, or another draft, looked.
  const askedRef = useRef(0);

  const ask = useCallback(async (show: boolean) => {
    askedRef.current += 1;
    const asked = askedRef.current;
    const isCurrent = () => asked === askedRef.current;
    setLoading(true);
    try {
      let text: string;
      let built: { html: string | null; signed: boolean; missing: boolean };
      do {
        text = buildRef.current.text();
        built = await buildRef.current.ask(text);
        // Changed while the server was building it: what is shown must be what is sent.
      } while (show && isCurrent() && built.html !== null && text !== buildRef.current.text());
      if (!isCurrent()) return;
      if (built.html === null) {
        setLook(built.missing ? 'gone' : 'plain');
        return;
      }
      setSigned(built.signed);
      setLook('designed');
      // Not over a mail that is being sent meanwhile.
      if (show && !buildRef.current.disabled) setHtml(built.html);
    } catch (error) {
      if (isCurrent()) setLook(isOldApi(error) ? 'plain' : 'failed');
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLook('checking');
    ask(false).catch(() => setLook('failed'));
    return () => {
      askedRef.current += 1;
    };
  }, [draftId, ask]);

  const said = lookFor(look, ordinary);
  useEffect(() => {
    onLook(said);
    return () => onLook('none');
  }, [said, onLook]);

  useEffect(() => {
    if (loading || !pressedRef.current) return;
    pressedRef.current = false;
    if (document.activeElement === document.body) noteRef.current?.focus();
  }, [loading, look, ordinary]);

  if (look === 'plain') return null;

  const problem = ordinary ? undefined : PROBLEMS[look];
  const canPreview = !ordinary && (look === 'designed' || look === 'failed');
  // A choice stands: an answer still on its way no longer changes it. The first check goes on,
  // because it says whether there is a design at all.
  const settle = () => {
    if (look === 'checking') return;
    askedRef.current += 1;
    setLoading(false);
  };
  const chooseDesign = () => {
    settle();
    // Also when it could not be shown.
    if (look === 'failed') setLook('designed');
    setOrdinary(false);
    previewRef.current?.focus();
  };
  const chooseOrdinary = () => {
    settle();
    pressedRef.current = true;
    setOrdinary(true);
  };

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-4 py-2 text-xs text-muted-foreground">
      <div ref={noteRef} tabIndex={-1} className="focus:outline-none">
        {problem ? (
          <span role="alert" className="text-red-700 dark:text-red-300">
            {problem}
          </span>
        ) : (
          <output>{noteFor(look, ordinary, signed)}</output>
        )}
      </div>
      {canPreview && (
        <Button
          ref={previewRef}
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          // Not `disabled` while it loads: that would take the keyboard's place on the page away.
          aria-disabled={loading}
          className="aria-disabled:cursor-progress aria-disabled:opacity-50"
          onClick={() => {
            if (loading) return;
            pressedRef.current = true;
            ask(true).catch(() => setLook('failed'));
          }}
        >
          {look === 'failed' ? 'Try again' : 'Preview email'}
        </Button>
      )}
      {/* Never off while something loads: a server that does not answer must not hold the person. */}
      {!(ordinary && look === 'gone') && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={ordinary ? chooseDesign : chooseOrdinary}
        >
          {ordinary ? 'Use the design' : 'Send as ordinary email'}
        </Button>
      )}
      {look === 'failed' && !ordinary && (
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={chooseDesign}>
          Use the design
        </Button>
      )}
      <Dialog
        open={html !== null}
        onOpenChange={(open) => {
          if (!open) setHtml(null);
        }}
      >
        <DialogContent
          className="sm:max-w-3xl"
          // The dialog itself, not the mail's frame: Escape does not reach the page from in there.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            previewRef.current?.focus();
          }}
        >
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
