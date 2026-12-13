'use client';

/**
 * The unsubscribe screen behind the link in a survey email (MVP-012). Opening the link changes
 * nothing, because mail scanners and previews open links; the button does the work. The server finds
 * the tenant and address from the link's own token, so this screen knows neither.
 */
import { useState } from 'react';
import { Button } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';

export default function UnsubscribeContent({ token }: Readonly<{ token: string }>) {
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const unsubscribe = trpc.publicSurvey.unsubscribe.useMutation();

  const onClick = async () => {
    setFailure(null);
    try {
      const result = await unsubscribe.mutateAsync({ token });
      if (result.status === 'ok') setDone(true);
      else setFailure('This unsubscribe link is not valid.');
    } catch {
      setFailure('We could not do that. Please try again in a moment.');
    }
  };

  return (
    <main className="mx-auto flex min-h-[60vh] w-full max-w-xl flex-col justify-center px-4 py-10">
      <div className="rounded-xl border bg-card p-6 shadow-sm sm:p-8">
        {done ? (
          <>
            <h1 className="text-xl font-semibold">You are unsubscribed</h1>
            <p className="mt-2 text-muted-foreground">
              You will not get any more survey emails from this company.
            </p>
          </>
        ) : (
          <div className="space-y-4">
            <h1 className="text-xl font-semibold">Stop survey emails?</h1>
            <p className="text-muted-foreground">
              Press the button and this company will not send you customer surveys again.
            </p>
            {failure && (
              <p role="alert" className="text-sm text-destructive">
                {failure}
              </p>
            )}
            <Button type="button" onClick={onClick} disabled={unsubscribe.isPending}>
              {unsubscribe.isPending ? 'Working...' : 'Stop survey emails'}
            </Button>
          </div>
        )}
      </div>
    </main>
  );
}
