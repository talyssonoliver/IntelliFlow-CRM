'use client';

/**
 * MVP-012 (owner 25/12): a reply Aurora drafted as it will arrive, in the workspace's design. The
 * server builds the mail; this only shows it, in the same locked frame as a received mail. Pictures
 * load: the only one in it is the person's own signature photo, or one they put in themselves.
 */
import { useMemo } from 'react';
import { buildEmailFrame, EMAIL_FRAME_SANDBOX } from '@/lib/email/email-frame';
import { cn } from '@/lib/utils';

export function DesignedMailFrame({
  html,
  className,
}: Readonly<{ html: string; className?: string }>) {
  const { srcDoc } = useMemo(() => buildEmailFrame({ html, showRemoteImages: true }), [html]);
  return (
    <iframe
      title="The email as it will arrive"
      sandbox={EMAIL_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
      className={cn('w-full rounded-md border border-border bg-white', className)}
    />
  );
}
