'use client';

/**
 * Reset Password Callback Page
 *
 * IMPLEMENTS: IFC-120 (AC-002)
 *
 * Supabase sends people back here from the reset email with the outcome after a `#`:
 * `#access_token=...&type=recovery` or `#error=...&error_code=otp_expired`. The older
 * `?access_token=...&type=recovery` form is still read (see lib/auth/recovery-link).
 *
 * The fragment never reaches the server, so the first render (server and client alike) shows
 * the checking card, and the link is read in an effect. It is then taken out of the address
 * bar at once and never logged.
 */

import { Suspense, useState, useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useRedirectIfAuthenticated } from '@/lib/auth/AuthContext';
import { takeRecoveryLink, type RecoveryLink } from '@/lib/auth/recovery-link';
import { AuthBackground, AuthCard } from '@/components/shared';
import { PasswordResetForm, ResetSuccess } from '@/components/shared/password-reset';

type CallbackState =
  | { view: 'checking' }
  | { view: 'form'; accessToken: string }
  | { view: 'success' }
  | { view: 'expired' }
  | { view: 'invalid' };

function stateFor(link: RecoveryLink): CallbackState {
  switch (link.kind) {
    case 'token':
      return { view: 'form', accessToken: link.accessToken };
    case 'expired':
      return { view: 'expired' };
    default:
      return { view: 'invalid' };
  }
}

// ============================================
// Shared pieces
// ============================================

function BackToSignIn() {
  return (
    <p className="text-center text-sm text-slate-400">
      Remember your password?{' '}
      <Link
        href="/login"
        className="text-[#2a78f6] hover:text-[#2a78f6]/80 font-medium transition-colors"
      >
        Back to sign in
      </Link>
    </p>
  );
}

function CallbackShell({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <AuthBackground>
      <div className="relative z-10 w-full max-w-md mx-auto px-4">{children}</div>
    </AuthBackground>
  );
}

// ============================================
// Loading (Suspense fallback and the first render)
// ============================================

function ResetCallbackLoading() {
  return (
    <CallbackShell>
      <AuthCard badge="Aurora" badgeIcon="lock_reset" title="Validating...">
        <div className="flex flex-col items-center justify-center py-8 space-y-4">
          <div className="w-8 h-8 border-2 border-slate-600 border-t-[#2a78f6] rounded-full animate-spin" />
          <p className="text-sm text-slate-400">Verifying reset link...</p>
        </div>
      </AuthCard>
    </CallbackShell>
  );
}

// ============================================
// A link that cannot be used
// ============================================

/**
 * Shown only when there is no usable reset link: someone already signed in goes to the
 * dashboard, as on the other public auth pages. While a valid link is open the reset form
 * stays, even for a signed-in visitor.
 */
function UnusableLink({ expired }: Readonly<{ expired: boolean }>) {
  useRedirectIfAuthenticated('/dashboard');

  return (
    <CallbackShell>
      <AuthCard
        badge="Aurora"
        badgeIcon="lock_reset"
        title={expired ? 'Link Expired' : 'Invalid Reset Link'}
        footer={<BackToSignIn />}
      >
        <div className="text-center space-y-4 py-4">
          <div className="w-16 h-16 rounded-full bg-red-500/10 flex items-center justify-center mx-auto">
            <span className="material-symbols-outlined text-3xl text-red-400" aria-hidden="true">
              {expired ? 'schedule' : 'error'}
            </span>
          </div>
          <p className="text-slate-300 text-sm">
            {expired
              ? 'This reset link has expired or has already been used. Each link works once, for one hour.'
              : 'This password reset link is invalid or has expired.'}
          </p>
          <Link
            href="/forgot-password"
            className="inline-flex items-center gap-2 px-6 py-3 rounded-lg bg-[#2a78f6] text-white font-medium hover:bg-[#2a78f6]/90 transition-colors"
          >
            Request a new link
          </Link>
        </div>
      </AuthCard>
    </CallbackShell>
  );
}

// ============================================
// Inner Content (uses useSearchParams)
// ============================================

function ResetCallbackContent() {
  const searchParams = useSearchParams();
  const [state, setState] = useState<CallbackState>({ view: 'checking' });
  // The link is read once: taking it clears the address, so a second read (React's
  // development double effect) would find nothing.
  const taken = useRef<RecoveryLink | null>(null);

  useEffect(() => {
    taken.current ??= takeRecoveryLink(searchParams);
    const link = taken.current;
    // Only the first check decides the screen; a later address change never puts the form back
    // over the success screen or an error.
    setState((current) => (current.view === 'checking' ? stateFor(link) : current));
  }, [searchParams]);

  const handleSuccess = useCallback(() => {
    setState({ view: 'success' });
  }, []);

  if (state.view === 'checking') return <ResetCallbackLoading />;
  if (state.view === 'invalid' || state.view === 'expired') {
    return <UnusableLink expired={state.view === 'expired'} />;
  }

  if (state.view === 'success') {
    return (
      <CallbackShell>
        <AuthCard badge="Aurora" badgeIcon="lock_reset" title="Password Reset">
          <ResetSuccess />
        </AuthCard>
      </CallbackShell>
    );
  }

  return (
    <CallbackShell>
      <AuthCard
        badge="Aurora"
        badgeIcon="lock_reset"
        title="Create new password"
        description="Your new password must be different from previously used passwords."
        footer={<BackToSignIn />}
      >
        <PasswordResetForm token={state.accessToken} onSuccess={handleSuccess} />
      </AuthCard>

      <div className="mt-6 text-center">
        <p className="text-xs text-slate-500">
          <span className="material-symbols-outlined text-sm align-middle mr-1" aria-hidden="true">
            security
          </span>{' '}
          This link can only be used once and expires in 1 hour.
        </p>
      </div>
    </CallbackShell>
  );
}

// ============================================
// Page Export
// ============================================

export default function ResetPasswordCallbackPage() {
  return (
    <Suspense fallback={<ResetCallbackLoading />}>
      <ResetCallbackContent />
    </Suspense>
  );
}
