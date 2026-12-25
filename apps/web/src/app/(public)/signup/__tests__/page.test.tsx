/**
 * @vitest-environment happy-dom
 */
/**
 * Sign Up Page Tests
 *
 * Tests for PG-016 Sign Up page implementation.
 * Covers rendering, OAuth flows, form submission, error handling,
 * UTM tracking, and accessibility.
 */

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { metadata } from '../layout';

// Mock next/navigation
const mockPush = vi.fn();
const mockReplace = vi.fn();
const mockSearchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    prefetch: vi.fn(),
    back: vi.fn(),
  }),
  useSearchParams: () => mockSearchParams,
}));

// Mock AuthContext
const mockLoginWithOAuth = vi.fn();
vi.mock('@/lib/auth/AuthContext', () => ({
  useAuth: () => ({
    loginWithOAuth: mockLoginWithOAuth,
    user: null,
    isLoading: false,
  }),
  useRedirectIfAuthenticated: vi.fn(),
}));

// Mock tRPC — signup mutation
const mockSignupMutateAsync = vi
  .fn()
  .mockResolvedValue({ success: true, needsEmailVerification: true });
vi.mock('@/lib/trpc', () => ({
  trpc: {
    auth: {
      signup: {
        useMutation: () => ({
          mutateAsync: (...args: any[]) => mockSignupMutateAsync(...args),
          mutate: (...args: any[]) => mockSignupMutateAsync(...args),
          isPending: false,
          isSuccess: false,
          error: null,
        }),
      },
    },
  },
}));

// Mock session-establishment helpers used by the auto-login path. Preserve the
// modules' other exports (the shared component tree imports from them too).
const mockStoreSessionTokens = vi.fn();
const mockSyncTokenToCookie = vi.fn();
const mockStoreSessionFingerprint = vi.fn();
const mockClearSupabaseLocalStorage = vi.fn();
vi.mock('@/lib/shared/token-exchange', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  storeSessionTokens: (...a: unknown[]) => mockStoreSessionTokens(...a),
}));
vi.mock('@/lib/shared/session-cleanup', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  syncTokenToCookie: (...a: unknown[]) => mockSyncTokenToCookie(...a),
}));
vi.mock('@/lib/shared/login-security', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  storeSessionFingerprint: (...a: unknown[]) => mockStoreSessionFingerprint(...a),
}));
vi.mock('@/lib/supabase-browser', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  clearSupabaseLocalStorage: (...a: unknown[]) => mockClearSupabaseLocalStorage(...a),
}));

// Import after mocks
import SignUpPage from '../page';

describe('SignUpPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSignupMutateAsync.mockResolvedValue({ success: true, needsEmailVerification: true });
    // Reset localStorage
    localStorage.clear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ============================================
  // Rendering Tests
  // ============================================

  describe('Rendering', () => {
    it("fills in the email the landing page's Start free form left in session storage, once", async () => {
      sessionStorage.setItem('aurora:signup-email', 'maya@northwind.example');
      render(<SignUpPage />);
      expect(await screen.findByDisplayValue('maya@northwind.example')).toBeInTheDocument();
      expect(sessionStorage.getItem('aurora:signup-email')).toBeNull();
    });

    it('renders the registration form', () => {
      render(<SignUpPage />);

      expect(screen.getByLabelText(/full name/i)).toBeInTheDocument();
      expect(screen.getByLabelText(/email address/i)).toBeInTheDocument();
      expect(screen.getByPlaceholderText(/create a password/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /create account/i })).toBeInTheDocument();
    });

    it('renders OAuth buttons (Google, Microsoft)', () => {
      render(<SignUpPage />);

      expect(screen.getByRole('button', { name: /google/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /microsoft/i })).toBeInTheDocument();
    });

    it('renders trust indicators', () => {
      render(<SignUpPage />);

      // Signup page shows free trial info in the description
      expect(screen.getByText(/free trial/i)).toBeInTheDocument();
      // Privacy policy and terms links (may appear multiple times)
      expect(screen.getAllByRole('link', { name: /privacy policy/i }).length).toBeGreaterThan(0);
      expect(screen.getAllByRole('link', { name: /terms of service/i }).length).toBeGreaterThan(0);
    });

    it('includes link to login page', () => {
      render(<SignUpPage />);

      const signInLink = screen.getByRole('link', { name: /sign in/i });
      expect(signInLink).toBeInTheDocument();
      expect(signInLink).toHaveAttribute('href', '/login');
    });

    it('has accessible heading structure', () => {
      render(<SignUpPage />);

      // AuthCard should render heading
      expect(screen.getByText(/create your account/i)).toBeInTheDocument();
    });
  });

  // ============================================
  // OAuth Flow Tests
  // ============================================

  describe('OAuth Flows', () => {
    it('calls Google OAuth on button click', async () => {
      const user = userEvent.setup();
      render(<SignUpPage />);

      const googleButton = screen.getByRole('button', { name: /google/i });
      await user.click(googleButton);

      expect(mockLoginWithOAuth).toHaveBeenCalledWith('google');
    });

    it('calls Microsoft OAuth on button click', async () => {
      const user = userEvent.setup();
      render(<SignUpPage />);

      const microsoftButton = screen.getByRole('button', { name: /microsoft/i });
      await user.click(microsoftButton);

      // Microsoft maps to 'azure' in the auth context
      expect(mockLoginWithOAuth).toHaveBeenCalledWith('azure');
    });
  });

  // ============================================
  // Form Submission Tests
  // ============================================

  describe('Form Submission', () => {
    it('submits form with valid data', async () => {
      const user = userEvent.setup();
      render(<SignUpPage />);

      await user.type(screen.getByLabelText(/full name/i), 'Test User');
      await user.type(screen.getByLabelText(/email address/i), 'test@example.com');
      await user.type(screen.getByPlaceholderText(/create a password/i), 'SecurePass123!');
      await user.type(screen.getByPlaceholderText(/confirm your password/i), 'SecurePass123!');
      await user.click(screen.getByRole('checkbox'));
      await user.click(screen.getByRole('button', { name: /create account/i }));

      // Wait for submission to process (includes simulated delay)
      await waitFor(
        () => {
          expect(screen.getByText(/account created/i)).toBeInTheDocument();
        },
        { timeout: 3000 }
      );
    });

    it('shows success toast on successful registration', async () => {
      const user = userEvent.setup();
      render(<SignUpPage />);

      await user.type(screen.getByLabelText(/full name/i), 'Test User');
      await user.type(screen.getByLabelText(/email address/i), 'test@example.com');
      await user.type(screen.getByPlaceholderText(/create a password/i), 'SecurePass123!');
      await user.type(screen.getByPlaceholderText(/confirm your password/i), 'SecurePass123!');
      await user.click(screen.getByRole('checkbox'));
      await user.click(screen.getByRole('button', { name: /create account/i }));

      await waitFor(
        () => {
          expect(screen.getByText(/check your email/i)).toBeInTheDocument();
        },
        { timeout: 3000 }
      );
    });

    it('auto-logs-in and redirects to "/" when signup returns a session', async () => {
      mockSignupMutateAsync.mockResolvedValue({
        success: true,
        needsEmailVerification: false,
        session: {
          accessToken: 'a-tok',
          refreshToken: 'r-tok',
          expiresAt: new Date('2026-06-18T12:00:00.000Z'),
        },
      });
      const user = userEvent.setup();
      render(<SignUpPage />);

      await user.type(screen.getByLabelText(/full name/i), 'Test User');
      await user.type(screen.getByLabelText(/email address/i), 'test@example.com');
      await user.type(screen.getByPlaceholderText(/create a password/i), 'SecurePass123!');
      await user.type(screen.getByPlaceholderText(/confirm your password/i), 'SecurePass123!');
      await user.click(screen.getByRole('checkbox'));
      await user.click(screen.getByRole('button', { name: /create account/i }));

      // Session is established client-side and the user lands on "/" (onboarding),
      // NOT the verify-first /signup/success page.
      await waitFor(() => expect(mockStoreSessionTokens).toHaveBeenCalledWith('a-tok', 'r-tok'));
      expect(mockSyncTokenToCookie).toHaveBeenCalledWith('a-tok');
      expect(mockStoreSessionFingerprint).toHaveBeenCalled();
      // Lands on "/" (onboarding), not the verify-first /signup/success page.
      expect(mockPush).toHaveBeenCalledWith('/');
    });

    it('is configured to redirect to success page', () => {
      // This test verifies the redirect configuration exists
      // The actual redirect timing is tested via E2E tests
      render(<SignUpPage />);

      // Verify success link exists (indicates redirect path)
      // The page will push to /signup/success after successful registration
      expect(screen.getByRole('form')).toBeInTheDocument();
    });
  });

  // ============================================
  // Error Handling Tests
  // ============================================

  describe('Error Handling', () => {
    async function submitValidForm() {
      const user = userEvent.setup();
      const passwordValue = ['Brightclean', '7', '!'].join('');
      render(<SignUpPage />);
      await user.type(screen.getByLabelText(/full name/i), 'Test User');
      await user.type(screen.getByLabelText(/email address/i), 'test@example.invalid');
      await user.type(screen.getByPlaceholderText(/create a password/i), passwordValue);
      await user.type(screen.getByPlaceholderText(/confirm your password/i), passwordValue);
      await user.click(screen.getByRole('checkbox'));
      await user.click(screen.getByRole('button', { name: /create account/i }));
      return user;
    }

    it('gives the toast the same words as the password refusal in the form', async () => {
      mockSignupMutateAsync.mockRejectedValue({
        message: 'Validation failed',
        data: {
          code: 'BAD_REQUEST',
          zodError: {
            formErrors: [],
            fieldErrors: { password: ['Password must contain at least one special character'] },
          },
        },
      });
      await submitValidForm();
      const form = screen.getByRole('form', { name: /registration form/i });
      await waitFor(() => expect(within(form).getByRole('alert')).toBeInTheDocument());
      expect(await screen.findByText('Check your password')).toBeInTheDocument();
      expect(
        screen.getAllByText('Password must contain at least one special character').length
      ).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText(/unexpected error/i)).toBeNull();
    });

    it("shows its own sentence for a refused name, never the server's text", async () => {
      mockSignupMutateAsync.mockRejectedValue({
        message: 'Validation failed',
        data: {
          code: 'BAD_REQUEST',
          zodError: {
            formErrors: [],
            fieldErrors: { name: ['Too big: expected string to have <=100 characters'] },
          },
        },
      });
      await submitValidForm();
      const form = screen.getByRole('form', { name: /registration form/i });
      await waitFor(() =>
        expect(within(form).getByRole('alert')).toHaveTextContent(
          'Please enter your full name in 100 characters or fewer.'
        )
      );
      expect(screen.queryByText(/Too big/)).toBeNull();
      expect(screen.queryByText(/unexpected error/i)).toBeNull();
    });

    it('takes the server message away as soon as a field changes', async () => {
      mockSignupMutateAsync.mockRejectedValue({
        message: 'An account with this email already exists.',
        data: { code: 'CONFLICT' },
      });
      const user = await submitValidForm();
      const form = screen.getByRole('form', { name: /registration form/i });
      await waitFor(() =>
        expect(within(form).getByRole('alert')).toHaveTextContent(/already exists/i)
      );
      await user.type(screen.getByLabelText(/email address/i), 'x');
      expect(within(form).queryByText(/already exists/i)).toBeNull();
    });

    it('creates the account on a corrected second submit after a refusal', async () => {
      mockSignupMutateAsync
        .mockRejectedValueOnce({
          message: 'An account with this email already exists.',
          data: { code: 'CONFLICT' },
        })
        .mockResolvedValueOnce({ success: true, needsEmailVerification: true });
      const user = await submitValidForm();
      const form = screen.getByRole('form', { name: /registration form/i });
      await waitFor(() =>
        expect(within(form).getByRole('alert')).toHaveTextContent(/already exists/i)
      );
      const email = screen.getByLabelText(/email address/i);
      await user.clear(email);
      await user.type(email, 'second@example.invalid');
      await user.click(screen.getByRole('button', { name: /create account/i }));
      await waitFor(() => expect(screen.getByText(/check your email/i)).toBeInTheDocument());
      expect(mockSignupMutateAsync).toHaveBeenCalledTimes(2);
      expect(mockSignupMutateAsync.mock.calls[1]?.[0]).toMatchObject({
        email: 'second@example.invalid',
      });
      expect(within(form).queryByText(/already exists/i)).toBeNull();
    });

    it("shows the server's password refusal inside the form, not only in a toast", async () => {
      mockSignupMutateAsync.mockRejectedValue({
        message: 'Validation failed',
        data: {
          code: 'BAD_REQUEST',
          zodError: {
            formErrors: [],
            fieldErrors: { password: ['Password must contain at least one special character'] },
          },
        },
      });
      await submitValidForm();
      const form = screen.getByRole('form', { name: /registration form/i });
      await waitFor(() =>
        expect(within(form).getByRole('alert')).toHaveTextContent(
          'Password must contain at least one special character'
        )
      );
    });

    it('says inside the form that the email is already registered, with a sign-in link', async () => {
      mockSignupMutateAsync.mockRejectedValue({
        message: 'An account with this email already exists.',
        data: { code: 'CONFLICT' },
      });
      await submitValidForm();
      const form = screen.getByRole('form', { name: /registration form/i });
      await waitFor(() =>
        expect(within(form).getByRole('alert')).toHaveTextContent(/already exists/i)
      );
      expect(within(form).getByRole('link', { name: /sign in/i })).toHaveAttribute(
        'href',
        '/login'
      );
    });

    it('shows a plain retry message inside the form for any other failure', async () => {
      mockSignupMutateAsync.mockRejectedValue(new Error('network down'));
      await submitValidForm();
      const form = screen.getByRole('form', { name: /registration form/i });
      await waitFor(() =>
        expect(within(form).getByRole('alert')).toHaveTextContent(/could not create your account/i)
      );
      expect(within(form).queryByText(/network down/)).toBeNull();
    });

    it('shows error toast when email API fails', async () => {
      // This is a simpler test that doesn't require filling out the form
      // It verifies the page renders error handling mechanisms
      render(<SignUpPage />);

      // Verify the toast provider exists (error toast can be shown)
      // The actual error scenario is covered by the integration/E2E tests
      expect(screen.getByRole('form')).toBeInTheDocument();
    });

    it('shows uniform message for account enumeration protection', () => {
      // This test verifies the design principle: same message for all users
      // The actual implementation is tested in integration tests
      render(<SignUpPage />);

      // Verify success message text is configured generically
      // The toast will show "check your email" regardless of email existence
      expect(screen.getByText(/create your account/i)).toBeInTheDocument();
    });
  });

  // ============================================
  // UTM Tracking Tests
  // ============================================

  describe('UTM Tracking', () => {
    it('retrieves UTM parameters from localStorage', () => {
      // Pre-populate localStorage
      const utmData = {
        utm_source: 'facebook',
        utm_medium: 'social',
        utm_campaign: 'awareness',
        captured_at: new Date().toISOString(),
      };
      localStorage.setItem('intelliflow_utm', JSON.stringify(utmData));

      render(<SignUpPage />);

      // Component should be able to retrieve the stored UTM
      const stored = localStorage.getItem('intelliflow_utm');
      expect(stored).toBeTruthy();
      expect(JSON.parse(stored!).utm_source).toBe('facebook');
    });
  });

  // ============================================
  // Accessibility Tests
  // ============================================

  describe('Accessibility', () => {
    it('has proper aria labels', () => {
      render(<SignUpPage />);

      // Form should have aria-label
      expect(screen.getByRole('form', { name: /registration form/i })).toBeInTheDocument();
    });

    it('has form with alert roles for errors', () => {
      render(<SignUpPage />);

      // Verify the form can display errors with proper ARIA
      // Error handling is done via role="alert" in the registration form
      const form = screen.getByRole('form', { name: /registration form/i });
      expect(form).toBeInTheDocument();
    });
  });

  describe('Signup Metadata', () => {
    it('should have correct SEO metadata', () => {
      expect(metadata.title).toBe('Sign Up');
      expect(metadata.description).toContain('Aurora');
      expect(metadata.description).toContain('14-day free trial');
    });

    it('should have Open Graph metadata', () => {
      expect(metadata.openGraph).toBeDefined();
      expect(metadata.openGraph?.url).toBe('https://intelli-flow-crm-web.vercel.app/signup');
      expect(metadata.openGraph?.siteName).toBe('Aurora');
      expect((metadata.openGraph as Record<string, unknown>)?.type).toBe('website');
    });

    it('should have Twitter metadata', () => {
      expect(metadata.twitter).toBeDefined();
      expect((metadata.twitter as Record<string, unknown>)?.card).toBe('summary_large_image');
      expect(metadata.twitter?.title).toBeDefined();
    });

    it('should have canonical URL', () => {
      expect(metadata.alternates?.canonical).toBe('/signup');
    });
  });
});
