/**
 * Public survey answer page (MVP-012): /feedback/<token>, opened from the survey email.
 *
 * Also serves the unsubscribe link in the same email (?unsubscribe=1, a different token).
 *
 * Server shell only: the scale and the comment box are the FeedbackAnswerContent client component,
 * which talks to the publicSurvey tRPC router. Never indexed, and the title is generic so the response
 * reveals nothing about whether a link is real.
 */
import type { Metadata } from 'next';
import FeedbackAnswerContent from './FeedbackAnswerContent';
import UnsubscribeContent from './UnsubscribeContent';

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: 'Quick question',
    robots: { index: false, follow: false },
  };
}

export default async function FeedbackAnswerPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ token: string }>;
  searchParams: Promise<{ unsubscribe?: string }>;
}>) {
  const { token } = await params;
  const { unsubscribe } = await searchParams;
  // The unsubscribe link in the email is the survey page with ?unsubscribe=1 and its own token.
  if (unsubscribe === '1') return <UnsubscribeContent token={token} />;
  return <FeedbackAnswerContent token={token} />;
}
