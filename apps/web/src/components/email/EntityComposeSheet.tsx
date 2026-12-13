'use client';

/**
 * PG-084: the Compose sheet of a lead's or contact's page. One component for both, so they open
 * the same EmailCompose the same way: the recipient filled in, the person it is about passed on
 * (the sent mail is linked to them), a name and a description for assistive technology, and
 * focus kept inside the sheet and handed back to the button that opened it (Radix dialog).
 */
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
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-xl overflow-y-auto">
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
