/**
 * @vitest-environment happy-dom
 *
 * Tests for the authLoading gate in PublicLayoutShell:
 *   shouldMountPublicOverlays = !authLoading && !effectiveAuthenticated
 *
 * Covers:
 *   1. authLoading=true  → overlays NOT mounted (neither FAB nor PublicTour)
 *   2. authLoading=false & unauthenticated → overlays ARE mounted
 *   3. authenticated (server prop true) → overlays NOT mounted
 *   4. authenticated (client auth) → overlays NOT mounted
 *   5. auth pages skip the shell entirely (no header, no overlays)
 *   6. /features route with overlays → TourProvider wraps content
 */
import * as React from 'react';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mock next/navigation — pathname is controlled per-test via the variable
// ---------------------------------------------------------------------------
let currentPathname = '/';
vi.mock('next/navigation', () => ({
  usePathname: () => currentPathname,
}));

// ---------------------------------------------------------------------------
// Mock @/lib/auth/AuthContext — isLoading + isAuthenticated controlled per test
// ---------------------------------------------------------------------------
let mockAuthLoading = false;
let mockClientAuthenticated = false;

vi.mock('@/lib/auth/AuthContext', () => ({
  useAuth: () => ({
    isLoading: mockAuthLoading,
    isAuthenticated: mockClientAuthenticated,
    user: null,
    session: null,
    mfa: { required: false, challengeId: null, methods: [] },
    error: null,
    login: vi.fn(),
    loginWithOAuth: vi.fn(),
    loginWithSso: vi.fn(),
    verifyMfa: vi.fn(),
    logout: vi.fn(),
    refreshSession: vi.fn(),
    clearError: vi.fn(),
    setMfaRequired: vi.fn(),
  }),
}));

// ---------------------------------------------------------------------------
// Mock public components to isolate PublicLayoutShell rendering logic
// ---------------------------------------------------------------------------
vi.mock('@/components/aurora-site/AuroraSiteHeader', () => ({
  AuroraSiteHeader: () => <div data-testid="public-header">AuroraSiteHeader</div>,
}));
vi.mock('@/components/aurora-site/aurora-site.css', () => ({}));

vi.mock('@/components/public/feedback-widget-public', () => ({
  PublicFeedbackFab: () => <div data-testid="public-feedback-fab">FeedbackFab</div>,
}));

vi.mock('@/components/public/tour-components', () => ({
  TourProvider: ({ children }: { children: React.ReactNode; config: unknown }) => (
    <div data-testid="tour-provider">{children}</div>
  ),
  PublicTour: () => <div data-testid="public-tour">PublicTour</div>,
}));

vi.mock('@/lib/public/tour-config', () => ({
  FEATURES_TOUR_CONFIG: { id: 'features-v1', route: '/features', steps: [] },
}));

// ---------------------------------------------------------------------------
// Import component under test AFTER mocks are declared
// ---------------------------------------------------------------------------
import { FORGOT_PASSWORD_PATH, RESET_PASSWORD_PATH } from '@/lib/auth/auth-paths';
import { PublicLayoutShell } from '../PublicLayoutShell';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function renderShell(opts: { isAuthenticated?: boolean; pathname?: string } = {}) {
  currentPathname = opts.pathname ?? '/';
  return render(
    <PublicLayoutShell
      isAuthenticated={opts.isAuthenticated ?? false}
      footer={<footer data-testid="site-footer">Footer</footer>}
    >
      <div data-testid="child-content">Content</div>
    </PublicLayoutShell>
  );
}

beforeEach(() => {
  cleanup();
  currentPathname = '/';
  mockAuthLoading = false;
  mockClientAuthenticated = false;
});

afterEach(() => {
  cleanup();
});

// ===========================================================================
// Prerendered public pages: the chrome is marked while the session is unknown,
// so CSS can hide it from a visitor who has an access-token cookie.
// ===========================================================================
describe('data-auth-pending marks the public chrome until auth resolves', () => {
  it('is set while auth is loading', () => {
    mockAuthLoading = true;
    const { container } = renderShell({ pathname: '/pricing' });

    expect(container.querySelector('.aurora-site')?.hasAttribute('data-auth-pending')).toBe(true);
  });

  it('is gone once a signed-out session is confirmed', () => {
    const { container } = renderShell({ pathname: '/pricing' });

    expect(container.querySelector('.aurora-site')?.hasAttribute('data-auth-pending')).toBe(false);
  });
});

// ===========================================================================
// 1. authLoading=true → overlays NOT mounted
// ===========================================================================
describe('authLoading=true → overlays suppressed', () => {
  it('does NOT render PublicFeedbackFab while auth is loading', () => {
    mockAuthLoading = true;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
  });

  it('does NOT render PublicTour while auth is loading on /features', () => {
    mockAuthLoading = true;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/features' });

    expect(screen.queryByTestId('public-tour')).toBeNull();
  });

  it('does NOT wrap with TourProvider while auth is loading on /features', () => {
    mockAuthLoading = true;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/features' });

    expect(screen.queryByTestId('tour-provider')).toBeNull();
  });

  it('still renders children while auth is loading', () => {
    mockAuthLoading = true;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false });

    expect(screen.getByTestId('child-content')).toBeDefined();
  });
});

// ===========================================================================
// 2. authLoading=false & unauthenticated → overlays ARE mounted
// ===========================================================================
describe('authLoading=false & unauthenticated → overlays mounted', () => {
  it('renders PublicFeedbackFab when not loading and not authenticated', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    expect(screen.getByTestId('public-feedback-fab')).toBeDefined();
  });

  it('renders PublicTour on /features when not loading and not authenticated', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/features' });

    expect(screen.getByTestId('public-tour')).toBeDefined();
  });

  it('wraps with TourProvider on /features when not loading and not authenticated', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/features' });

    expect(screen.getByTestId('tour-provider')).toBeDefined();
  });

  it('renders a public booking page without the Aurora header, footer or feedback FAB (PG-203)', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/book/smith-law/initial-consultation' });

    expect(screen.getByTestId('child-content')).toBeDefined();
    expect(screen.queryByTestId('public-header')).toBeNull();
    expect(screen.queryByTestId('site-footer')).toBeNull();
    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
  });

  it('gives /dsar/transfer the product header and footer, unlike the firm-facing DSAR pages (IFC-317)', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/dsar/transfer' });
    expect(screen.getByTestId('public-header')).toBeDefined();
    expect(screen.getByTestId('site-footer')).toBeDefined();
    expect(screen.getByTestId('child-content')).toBeDefined();
  });

  it('keeps firm-facing DSAR pages free of Aurora chrome, even for a handle starting with transfer', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    for (const pathname of ['/dsar/smith-law', '/dsar/transfer-law', '/dsar/transfer-law/export']) {
      const { unmount } = renderShell({ isAuthenticated: false, pathname });
      expect(screen.queryByTestId('public-header')).toBeNull();
      unmount();
    }
  });

  it('renders /dsar/transfer the same way for a signed-in visitor, with no feedback button', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = true;
    renderShell({ isAuthenticated: true, pathname: '/dsar/transfer' });
    expect(screen.getByTestId('public-header')).toBeDefined();
    expect(screen.getByTestId('child-content')).toBeDefined();
    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
  });

  it('renders PublicHeader on non-auth pages for unauthenticated visitor', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    expect(screen.getByTestId('public-header')).toBeDefined();
  });

  it('does NOT render PublicTour on non-features routes', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    // FAB rendered, but no tour
    expect(screen.getByTestId('public-feedback-fab')).toBeDefined();
    expect(screen.queryByTestId('public-tour')).toBeNull();
    expect(screen.queryByTestId('tour-provider')).toBeNull();
  });
});

// ===========================================================================
// 3. Server-authenticated (isAuthenticated prop = true) → overlays NOT mounted
// ===========================================================================
describe('server isAuthenticated=true → overlays suppressed', () => {
  it('does NOT render PublicFeedbackFab', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: true, pathname: '/' });

    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
  });

  it('does NOT render PublicTour on /features', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: true, pathname: '/features' });

    expect(screen.queryByTestId('public-tour')).toBeNull();
    expect(screen.queryByTestId('tour-provider')).toBeNull();
  });

  it('does NOT render PublicHeader for authenticated user', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: true, pathname: '/' });

    expect(screen.queryByTestId('public-header')).toBeNull();
  });

  it('still renders children for authenticated user', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: true });

    expect(screen.getByTestId('child-content')).toBeDefined();
  });
});

// ===========================================================================
// 4. Client-authenticated (useAuth returns isAuthenticated=true) → overlays NOT mounted
// ===========================================================================
describe('client isAuthenticated=true → overlays suppressed', () => {
  it('does NOT render PublicFeedbackFab when client auth is resolved as authenticated', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = true;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
  });

  it('does NOT render PublicTour on /features when client auth is authenticated', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = true;
    renderShell({ isAuthenticated: false, pathname: '/features' });

    expect(screen.queryByTestId('public-tour')).toBeNull();
  });

  it('does NOT render PublicHeader when client auth is authenticated', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = true;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    expect(screen.queryByTestId('public-header')).toBeNull();
  });
});

// ===========================================================================
// 5. Auth pages — shell renders children only (no header, no overlays)
// ===========================================================================
const AUTH_PAGES = [
  '/login',
  '/signup',
  FORGOT_PASSWORD_PATH,
  RESET_PASSWORD_PATH,
  '/logout',
  '/verify-email',
  '/mfa',
  '/auth/callback',
  '/sso',
];

describe('auth pages skip header and overlays', () => {
  AUTH_PAGES.forEach((page) => {
    it(`renders only children for ${page}`, () => {
      mockAuthLoading = false;
      mockClientAuthenticated = false;
      currentPathname = page;
      render(
        <PublicLayoutShell isAuthenticated={false}>
          <div data-testid="child-content">Content</div>
        </PublicLayoutShell>
      );

      expect(screen.getByTestId('child-content')).toBeDefined();
      expect(screen.queryByTestId('public-header')).toBeNull();
      expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
      expect(screen.queryByTestId('public-tour')).toBeNull();
      cleanup();
    });
  });
});

// ===========================================================================
// 6. effectiveAuthenticated computation: server OR (client && !loading)
// ===========================================================================
describe('effectiveAuthenticated logic', () => {
  it('server=true + clientAuth=false + loading=false → still authenticated (server wins)', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: true, pathname: '/' });

    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
    expect(screen.queryByTestId('public-header')).toBeNull();
  });

  it('server=false + clientAuth=true + loading=false → authenticated (client wins)', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = true;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
  });

  it('server=false + clientAuth=true + loading=true → NOT authenticated (loading blocks client result)', () => {
    // When loading=true, effectiveAuthenticated = server || (!loading && client) = false || false = false
    // But shouldMountPublicOverlays = !authLoading && !effectiveAuthenticated = false
    // So overlays are NOT mounted (loading blocks overlays regardless)
    mockAuthLoading = true;
    mockClientAuthenticated = true;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
  });
});

// ===========================================================================
// 7. Aurora: the landing page at / brings its own chrome; other pages share it
// ===========================================================================
describe('Aurora site chrome', () => {
  it('adds nothing around the landing page at / for logged-out visitors', () => {
    const { container } = renderShell({ isAuthenticated: false, pathname: '/' });

    expect(screen.getByTestId('child-content')).toBeDefined();
    expect(screen.queryByTestId('public-header')).toBeNull();
    expect(screen.queryByTestId('site-footer')).toBeNull();
    expect(screen.queryByTestId('public-feedback-fab')).toBeNull();
    expect(container.querySelector('.aurora-site')).toBeNull();
  });

  it('wraps every other public page in the Aurora header, main and footer', () => {
    const { container } = renderShell({ isAuthenticated: false, pathname: '/pricing' });

    const site = container.querySelector('.aurora-site')!;
    expect(screen.getByTestId('public-header')).toBeDefined();
    expect(site.querySelector('main#aurora-site-main')).not.toBeNull();
    expect(screen.getByTestId('site-footer')).toBeDefined();
  });

  it('keeps the app home for a logged-in user at /, without the Aurora chrome', () => {
    const { container } = renderShell({ isAuthenticated: true, pathname: '/' });

    expect(screen.getByTestId('child-content')).toBeDefined();
    expect(container.querySelector('.aurora-site')).toBeNull();
    expect(screen.queryByTestId('site-footer')).toBeNull();
  });
});

// ===========================================================================
// Signed-in public pages keep the .aurora-site style scope
// ===========================================================================
describe('signed in, a public page keeps the .aurora-site scope', () => {
  it.each(['/pricing', '/about', '/features', '/status', '/privacy'])(
    'wraps %s in .aurora-site inside the app shell',
    (pathname) => {
      mockAuthLoading = false;
      mockClientAuthenticated = false;
      renderShell({ isAuthenticated: true, pathname });

      const child = screen.getByTestId('child-content');
      expect(child.closest('.aurora-site')).not.toBeNull();
      expect(screen.queryByTestId('public-header')).toBeNull();
    }
  );

  it('also applies when the session is only known on the client', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = true;
    renderShell({ isAuthenticated: false, pathname: '/pricing' });

    expect(screen.getByTestId('child-content').closest('.aurora-site')).not.toBeNull();
  });

  it('leaves the signed-in home (/) outside the scope: it is the app itself', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: true, pathname: '/' });

    expect(screen.getByTestId('child-content').closest('.aurora-site')).toBeNull();
  });

  it('treats the rewritten signed-in home path as the home page too', () => {
    mockAuthLoading = false;
    mockClientAuthenticated = false;
    renderShell({ isAuthenticated: true, pathname: '/signed-in-home' });

    expect(screen.getByTestId('child-content').closest('.aurora-site')).toBeNull();
    expect(screen.queryByTestId('public-header')).toBeNull();
  });

  it('adds nothing around the landing page on the rewritten path when signed out', () => {
    const { container } = renderShell({ isAuthenticated: false, pathname: '/signed-in-home' });

    expect(screen.queryByTestId('public-header')).toBeNull();
    expect(container.querySelector('.aurora-site')).toBeNull();
  });
});

// ===========================================================================
// A prerendered page starts signed-out; resolving the session must not remount
// it, or whatever the visitor has typed is lost.
// ===========================================================================
describe('page content survives the session resolving', () => {
  it.each([
    ['a signed-in session', true],
    ['a signed-out session', false],
  ])('keeps typed input when auth resolves to %s', (_label, signedIn) => {
    currentPathname = '/contact';
    mockAuthLoading = true;
    const tree = () => (
      <PublicLayoutShell isAuthenticated={false} footer={<footer>Footer</footer>}>
        <input data-testid="draft" defaultValue="" />
      </PublicLayoutShell>
    );
    const { rerender } = render(tree());
    const draft = screen.getByTestId<HTMLInputElement>('draft');
    draft.value = 'typed before auth';

    mockAuthLoading = false;
    mockClientAuthenticated = signedIn;
    rerender(tree());

    expect(screen.getByTestId('draft')).toBe(draft);
    expect(draft.value).toBe('typed before auth');
  });
});
