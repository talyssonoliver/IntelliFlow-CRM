'use client';

/**
 * PG-084: the Compose sheet of a lead's or contact's page. One component for both, so they open
 * the same EmailCompose the same way: the recipient filled in, the person it is about passed on
 * (the sent mail is linked to them), a name and a description for assistive technology, and
 * focus kept inside the sheet (Radix dialog) and handed back to the button that opened it. Radix
 * only restores focus to a Dialog.Trigger, and this sheet is opened by the page's own buttons, so
 * the opener is remembered here and focused when the sheet has closed.
 */
import { useLayoutEffect, useRef } from 'react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@intelliflow/ui';
import { EmailCompose } from '@/components/email/EmailCompose';

export interface EntityComposeSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The person's name, as shown in the sheet's title. */
  name: string;
  /** Their address: the one recipient Compose starts with. */
  email: string;
  /** The lead or contact the mail is about. */
  link: { leadId?: string; contactId?: string };
  /** Told after the mail went out, once the sheet has closed. */
  onSent?: () => void;
}

export function EntityComposeSheet({
  open,
  onOpenChange,
  name,
  email,
  link,
  onSent,
}: Readonly<EntityComposeSheetProps>) {
  // Taken in a layout effect: it runs before the dialog's own focus scope moves focus inside.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement as HTMLElement | null;
  }, [open]);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="w-full sm:max-w-xl overflow-y-auto max-lg:scroll-pb-28"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = opener.current;
          if (target?.isConnected && target !== document.body) target.focus();
        }}
      >
        <SheetHeader>
          <SheetTitle>Email {name}</SheetTitle>
          <SheetDescription>
            Write an email to {name} at {email}. It is sent from your own mailbox and kept on their
            page.
          </SheetDescription>
        </SheetHeader>
        <div className="mt-4">
          <EmailCompose
            mode="new"
            initialTo={[{ name, email }]}
            link={link}
            onDiscard={() => onOpenChange(false)}
            onSent={() => {
              onOpenChange(false);
              onSent?.();
            }}
          />
        </div>
      </SheetContent>
    </Sheet>
  );
}
