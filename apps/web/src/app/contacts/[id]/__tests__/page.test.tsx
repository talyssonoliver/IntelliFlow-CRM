/**
 * @vitest-environment jsdom
 */

import * as React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

const mockUseSearchParams = vi.fn(() => new URLSearchParams('tab=ai-insights'));
const mockUseActivityFeed = vi.fn(() => ({
  items: [] as Array<Record<string, unknown>>,
  isLoading: false,
}));

const mockPush = vi.fn();
const mockReplace = vi.fn();
const mockEnsureInsightReviewMutate = vi.fn();
const mockLogActivityMutate = vi.fn();
const mockAddNoteMutate = vi.fn();
const mockScoreWithAIMutate = vi.fn();
let mockScoreWithAIIsPending = false;
const mockRevalidateContactCaches = vi.fn();
const mockGetByIdInvalidate = vi.fn();
const mockUnifiedFeedInvalidate = vi.fn();
const mockEntityFeedInvalidate = vi.fn();
type MutationOpts = { onSuccess?: () => Promise<unknown> };
let capturedLogActivityOpts: MutationOpts | undefined;
let capturedAddNoteOpts: MutationOpts | undefined;
let capturedScoreWithAIOpts: MutationOpts | undefined;

const mockContactQueryState = {
  data: {
    id: 'contact-1',
    firstName: 'Jane',
    lastName: 'Smith',
    email: 'jane@example.com',
    phone: '+1 555-0100',
    title: 'VP Sales',
    department: 'Revenue',
    status: 'ACTIVE',
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-02T00:00:00.000Z',
    avatarUrl: null,
    streetAddress: '123 Market St',
    city: 'San Francisco',
    zipCode: '94105',
    account: {
      id: 'account-1',
      name: 'Acme Corp',
      industry: 'SaaS',
      website: 'https://acme.example.com',
    },
    owner: {
      id: 'owner-1',
      name: 'Alex Owner',
      email: 'alex@example.com',
      avatarUrl: null,
    },
    activities: [] as unknown[],
    notes: [] as unknown[],
    aiInsight: null,
    opportunities: [] as unknown[],
    tasks: [] as unknown[],
    documents: [],
    tickets: [],
    ticketCount: 0,
    documentCount: 0,
    calendarEvents: [],
  },
  isLoading: false,
  error: null as { message?: string; data?: { code?: string } } | null,
};

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'contact-1' }),
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    back: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
  }),
  useSearchParams: () => mockUseSearchParams(),
}));

vi.mock('../../actions', () => ({
  revalidateContactCaches: (...args: unknown[]) => mockRevalidateContactCaches(...args),
}));

vi.mock('@/lib/auth/AuthContext', () => ({
  useRequireAuth: () => ({
    isLoading: false,
    isAuthenticated: true,
    user: { id: 'user-1', email: 'user@example.com' },
  }),
}));

vi.mock('@/lib/api', () => ({
  api: {
    useUtils: () => ({
      contact: { getById: { invalidate: mockGetByIdInvalidate } },
      activityFeed: {
        getUnifiedFeed: { invalidate: mockUnifiedFeedInvalidate },
        getEntityFeed: { invalidate: mockEntityFeedInvalidate },
      },
    }),
    contact: {
      getById: {
        useQuery: () => ({
          data: mockContactQueryState.data,
          isLoading: mockContactQueryState.isLoading,
          error: mockContactQueryState.error,
        }),
      },
      logActivity: {
        useMutation: (opts?: MutationOpts) => {
          capturedLogActivityOpts = opts;
          return {
            mutate: mockLogActivityMutate,
            mutateAsync: mockLogActivityMutate,
            isPending: false,
          };
        },
      },
      addNote: {
        useMutation: (opts?: MutationOpts) => {
          capturedAddNoteOpts = opts;
          return {
            mutate: mockAddNoteMutate,
            isPending: false,
          };
        },
      },
      scoreWithAI: {
        useMutation: (opts?: MutationOpts) => {
          capturedScoreWithAIOpts = opts;
          return {
            mutate: mockScoreWithAIMutate,
            isPending: mockScoreWithAIIsPending,
          };
        },
      },
    },
    home: {
      getInsightById: {
        useQuery: () => ({
          data: undefined,
        }),
      },
      ensureInsightReview: {
        useMutation: () => ({
          mutate: mockEnsureInsightReviewMutate,
          isPending: false,
        }),
      },
      dismissInsight: {
        useMutation: () => ({
          mutate: vi.fn(),
          isPending: false,
        }),
      },
    },
  },
}));

vi.mock('@intelliflow/ui', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  Button: ({
    children,
    onClick,
    className,
    disabled,
  }: Readonly<{
    children: React.ReactNode;
    onClick?: () => void;
    className?: string;
    disabled?: boolean;
  }>) => (
    <button type="button" onClick={onClick} className={className} disabled={disabled}>
      {children}
    </button>
  ),
  Card: ({
    children,
    className,
  }: Readonly<{
    children: React.ReactNode;
    className?: string;
  }>) => <div className={className}>{children}</div>,
  Skeleton: ({ className }: Readonly<{ className?: string }>) => <div className={className} />,
  ChurnRiskCard: () => <div>Churn Risk Card</div>,
  NextBestActionCard: ({ data }: Readonly<{ data: { actionType: string; title: string } }>) => (
    <div data-testid="next-step-card" data-type={data.actionType} title={data.title}>
      Next Best Action Card
    </div>
  ),
  toast: vi.fn(),
}));

vi.mock('@/components/shared/entity-action-sheet', () => ({
  EntityActionSheet: () => null,
}));

vi.mock('@/components/shared/more-actions-button', () => ({
  MoreActionsButton: () => <button type="button">More Actions</button>,
}));

// PG-203 DSAR: the banner has its own tests and reads a router these mocks do not stub.
vi.mock('@/components/privacy/RestrictionBanner', () => ({ RestrictionBanner: () => null }));

vi.mock('@/components/home/PinButton', () => ({
  PinButton: () => <button type="button">Pin</button>,
}));

vi.mock('@/components/shared/app-avatar', () => ({
  AppAvatar: ({ name }: Readonly<{ name?: string }>) => <div>{name ?? 'Avatar'}</div>,
}));

vi.mock('@/components/tasks/RelatedTasksCard', () => ({
  // Expose maxItems so the tasks-TAB instance (maxItems=20) can be told apart
  // from the always-present sidebar instance (maxItems=2). Text is unchanged so
  // existing presence assertions still hold.
  RelatedTasksCard: ({ maxItems }: { maxItems?: number }) => (
    <div data-testid="related-tasks" data-max-items={maxItems}>
      Related Tasks
    </div>
  ),
}));

vi.mock('@/components/shared', () => ({
  UpcomingEventsCard: () => <div>Upcoming Events</div>,
}));

vi.mock('@/components/shared/activity-feed', () => ({
  ActivityFeed: () => <div>Activity Feed</div>,
  ActivityFeedItem: () => <div>Activity Feed Item</div>,
  ActivityFeedItemActions: () => <div>Activity Feed Item Actions</div>,
}));

vi.mock('@/components/shared/SuggestedTagsRow', () => ({
  SuggestedTagsRow: () => null,
}));

vi.mock('@/components/contacts/ReplyDraftsPanel', () => ({
  ReplyDraftsPanel: () => null,
}));

vi.mock('@/hooks/useActivityFeed', () => ({
  useActivityFeed: () => mockUseActivityFeed(),
}));

vi.mock('@/hooks/useActivityReactions', () => ({
  useActivityReactions: () => ({
    reactions: {},
    toggleReaction: vi.fn(),
  }),
}));

vi.mock('@/hooks/useActivityComments', () => ({
  useActivityComments: () => ({
    comments: {},
    addComment: vi.fn(),
    isAdding: false,
  }),
}));

vi.mock('@/components/shared/entity-hover-card', () => ({
  EntityHoverCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/components/shared/quick-log-composer', () => ({
  QuickLogComposer: () => <div>Quick Log Composer</div>,
}));

vi.mock('@/lib/shared/avatar-utils', () => ({
  normalizeAvatarSource: (value: string | null | undefined) => value ?? null,
}));

// IFC-257: the header actions, map preview and Add Deal action are extracted into
// their own (separately unit-tested) components. Stub them here so the page render
// stays light (no EmailCompose/trpc graph) and existing blocks stay green.
vi.mock('@/components/contacts/ContactQuickActions', () => ({
  ContactQuickActions: ({ contact }: { contact: { id: string } }) => (
    <div data-testid="contact-quick-actions" data-contact-id={contact.id} />
  ),
}));

vi.mock('@/components/contacts/ContactAddDealButton', () => ({
  ContactAddDealButton: ({ contactId }: { contactId: string }) => (
    <button type="button" data-testid="contact-add-deal" data-contact-id={contactId}>
      Add Deal
    </button>
  ),
}));

// Stub the component but keep the real `buildContactLocation` re-export (page.tsx
// imports it from this module to compose the contact location).
vi.mock('@/components/contacts/ContactMapPreview', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  ContactMapPreview: ({ location }: { location: string | null | undefined }) => (
    <div data-testid="contact-map-preview" data-location={location ?? ''} />
  ),
}));

import Contact360Page from '../page';

describe('Contact360Page - AI null state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=ai-insights'));
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: false });
  });

  it('keeps the plus in the call link, so the phone dials the country', () => {
    render(<Contact360Page />);
    expect(screen.getByRole('link', { name: '+1 555-0100' })).toHaveAttribute(
      'href',
      'tel:+15550100'
    );
  });

  it('shows an honest pending AI state instead of fabricated fallback values', () => {
    render(<Contact360Page />);

    expect(screen.getByTestId('contact-ai-pending-banner')).toBeInTheDocument();
    expect(screen.getByTestId('contact-ai-pending-summary')).toBeInTheDocument();
    expect(screen.getAllByText('AI analysis has not been run for this contact yet.')).toHaveLength(
      2
    );
    expect(screen.getAllByRole('button', { name: 'Run AI Analysis' })).toHaveLength(2);

    expect(screen.queryByText('Conversion Probability')).not.toBeInTheDocument();
    expect(screen.queryByText('Engagement Score')).not.toBeInTheDocument();
    expect(screen.queryByText('No AI recommendations available yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument();
  });
});

describe('Contact360Page - Empty State CTA', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    // Override to overview tab for CTA tests
    mockUseSearchParams.mockReturnValue(new URLSearchParams());
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: false });
  });

  it('renders canonical empty-state title when recentUnifiedActivities is empty (AC-004)', () => {
    // Source renders `<EmptyState entity="activity" phase="passive" />`
    // (page.tsx:2291). packages/ui's EmptyState hides its CTA button behind
    // `phase === 'soft-cta'` (empty-state.tsx:387), so the legacy 'Log your
    // first activity' button is never in the passive DOM. Assert the
    // canonical empty-state title instead.
    render(<Contact360Page />);
    expect(screen.getByText('No recent activity')).toBeInTheDocument();
  });

  // Note: AC-005 (click CTA → switch to Activity tab) was deleted when the
  // CTA button was removed with the EmptyState migration. If the CTA returns,
  // add a fresh test targeting the new control.

  it('CTA button is NOT rendered when recentUnifiedActivities has items (AC-006)', () => {
    mockUseActivityFeed.mockReturnValue({
      items: [
        {
          id: 'act-1',
          source: 'manual',
          type: 'NOTE',
          title: 'Test Activity',
          description: 'A test',
          timestamp: '2026-03-10T00:00:00.000Z',
          actor: { name: 'Test User' },
          entity: { type: 'contact', id: 'contact-1' },
          metadata: {},
        },
      ],
      isLoading: false,
    });
    render(<Contact360Page />);
    expect(
      screen.queryByRole('button', { name: /Log your first activity/i })
    ).not.toBeInTheDocument();
  });

  it('CTA button is NOT rendered while isUnifiedLoading is true (AC-007)', () => {
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: true });
    render(<Contact360Page />);
    expect(
      screen.queryByRole('button', { name: /Log your first activity/i })
    ).not.toBeInTheDocument();
    expect(screen.getByText('Loading activity...')).toBeInTheDocument();
  });
});

describe('Contact360Page - scoreWithAI mutation (IFC-220)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    mockScoreWithAIIsPending = false;
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=ai-insights'));
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: false });
  });

  it('T-001: clicking "Run AI Analysis" calls scoreWithAI.mutate with contactId', () => {
    render(<Contact360Page />);
    const buttons = screen.getAllByRole('button', { name: 'Run AI Analysis' });
    // Click the main tab button (first one is the banner in the tab content)
    fireEvent.click(buttons[0]);
    expect(mockScoreWithAIMutate).toHaveBeenCalledWith({ contactId: 'contact-1' });
  });

  it('T-002: button shows "Analyzing..." and is disabled when mutation is pending', () => {
    mockScoreWithAIIsPending = true;
    render(<Contact360Page />);
    const banner = screen.getByTestId('contact-ai-pending-banner');
    const button = banner.querySelector('button');
    expect(button).toHaveTextContent('Analyzing...');
    expect(button).toBeDisabled();
  });

  it('T-003: sidebar compact pending state uses onViewAiTab, not scoreWithAI', () => {
    render(<Contact360Page />);
    const summaryBanner = screen.getByTestId('contact-ai-pending-summary');
    const button = summaryBanner.querySelector('button');
    fireEvent.click(button!);
    // Sidebar button navigates to AI tab rather than triggering mutation
    expect(mockScoreWithAIMutate).not.toHaveBeenCalled();
  });

  it('T-004: pending banner has amber dashed border styling', () => {
    render(<Contact360Page />);
    const banner = screen.getByTestId('contact-ai-pending-banner');
    expect(banner.className).toContain('border-dashed');
    expect(banner.className).toContain('border-amber-300');
    expect(banner.className).toContain('bg-amber-50');
  });

  it('T-004b: compact pending state uses p-3 while full banner uses p-4', () => {
    render(<Contact360Page />);
    const banner = screen.getByTestId('contact-ai-pending-banner');
    const summaryBanner = screen.getByTestId('contact-ai-pending-summary');
    // Non-compact (full banner) should have p-4
    expect(banner.className).toContain('p-4');
    // Compact (sidebar summary) should have p-3 (tighter padding for sidebar)
    expect(summaryBanner.className).toContain('p-3');
    // Compact should NOT have p-4 at the container level
    expect(summaryBanner.className).not.toContain('p-4');
  });

  it('T-005: no pending banners shown when aiInsight data exists', () => {
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      aiInsight: {
        conversionProbability: 0.75,
        lifetimeValue: 50000,
        churnRisk: 'LOW',
        nextBestAction: 'Schedule follow-up',
        sentiment: 'POSITIVE',
        engagementScore: 85,
        recommendations: ['Follow up this week'],
        quietPeriodAlert: null,
        sentimentTrend: 'IMPROVING',
        lastEngagementDays: 3,
      } as any,
    };
    render(<Contact360Page />);
    expect(screen.queryByTestId('contact-ai-pending-banner')).not.toBeInTheDocument();
  });

  it('takes the type of the next step from the code, not from its words', () => {
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      aiInsight: {
        conversionProbability: 75,
        lifetimeValue: 50000,
        churnRisk: 'LOW',
        nextBestAction: 'Bring in the director: No reply since the last call',
        nextStepCode: 'ESCALATE',
        sentiment: 'POSITIVE',
        engagementScore: 85,
        recommendations: [],
        sentimentTrend: 'stable',
        lastEngagementDays: 3,
      } as any,
    };
    render(<Contact360Page />);
    fireEvent.click(screen.getAllByRole('button', { name: /AI Insights/i })[0]);
    expect(screen.getByTestId('next-step-card')).toHaveAttribute('data-type', 'ESCALATE');
  });
});

describe('Contact360Page - Open Rate NaN fix (IFC-253 F-01)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    mockUseSearchParams.mockReturnValue(new URLSearchParams());
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: false });
  });

  it('renders em dash for Open Rate when emailsSent is 0 (AC-001)', () => {
    // activities: [] → emailsSent = 0, emailsOpened = 0 → should show —
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      activities: [],
    };
    render(<Contact360Page />);

    // Should NOT render NaN anywhere
    const body = document.body.textContent || '';
    expect(body).not.toContain('NaN');

    // Should render em dash for Open Rate
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('renders correct percentage when emailsSent > 0 (AC-002)', () => {
    // 5 EMAIL activities → emailsSent = 5, emailsOpened is hardcoded to 0 → 0%
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      activities: [
        {
          id: 'a1',
          type: 'EMAIL',
          title: 'Email 1',
          description: '',
          createdAt: '2026-03-01T00:00:00Z',
          userId: 'u1',
          contactId: 'c1',
          metadata: null,
        },
        {
          id: 'a2',
          type: 'EMAIL',
          title: 'Email 2',
          description: '',
          createdAt: '2026-03-01T00:00:00Z',
          userId: 'u1',
          contactId: 'c1',
          metadata: null,
        },
        {
          id: 'a3',
          type: 'EMAIL',
          title: 'Email 3',
          description: '',
          createdAt: '2026-03-01T00:00:00Z',
          userId: 'u1',
          contactId: 'c1',
          metadata: null,
        },
        {
          id: 'a4',
          type: 'EMAIL',
          title: 'Email 4',
          description: '',
          createdAt: '2026-03-01T00:00:00Z',
          userId: 'u1',
          contactId: 'c1',
          metadata: null,
        },
        {
          id: 'a5',
          type: 'EMAIL',
          title: 'Email 5',
          description: '',
          createdAt: '2026-03-01T00:00:00Z',
          userId: 'u1',
          contactId: 'c1',
          metadata: null,
        },
      ] as any,
    };
    render(<Contact360Page />);

    // emailsOpened is hardcoded to 0, emailsSent = 5 → 0%
    expect(screen.getByText('0%')).toBeInTheDocument();

    // Should NOT render NaN anywhere
    const body = document.body.textContent || '';
    expect(body).not.toContain('NaN');
  });
});

describe('Contact360Page - Company-to-Account Link (IFC-227)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    mockUseSearchParams.mockReturnValue(new URLSearchParams());
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: false });
    mockContactQueryState.data.account = {
      id: 'account-1',
      name: 'Acme Corp',
      industry: 'SaaS',
      website: 'https://acme.example.com',
    };
  });

  afterEach(() => {
    mockContactQueryState.data.account = {
      id: 'account-1',
      name: 'Acme Corp',
      industry: 'SaaS',
      website: 'https://acme.example.com',
    };
  });

  it('AC-004: contact with linked account renders profile card company as Link to /accounts/account-1', () => {
    render(<Contact360Page />);
    const accountLinks = screen
      .getAllByRole('link')
      .filter((l) => l.getAttribute('href') === '/accounts/account-1');
    expect(accountLinks.length).toBeGreaterThanOrEqual(1);
    expect(accountLinks[0]).toHaveTextContent(/Acme Corp/i);
  });

  it('AC-005: contact with no account renders plain company text with no /accounts/ href', () => {
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      account: null as any,
    };
    render(<Contact360Page />);
    const brokenLinks = screen
      .queryAllByRole('link')
      .filter((l) => (l.getAttribute('href') ?? '').includes('/accounts/'));
    expect(brokenLinks).toHaveLength(0);
  });

  it('AC-006: contact profile card company icon uses material-symbols-outlined, not inline SVG', () => {
    render(<Contact360Page />);
    // The profile card company link should contain a material symbol span, not an SVG
    const accountLink = screen
      .getAllByRole('link')
      .find((l) => l.getAttribute('href') === '/accounts/account-1');
    expect(accountLink).toBeDefined();
    const svgInsideLink = accountLink!.querySelector('svg');
    expect(svgInsideLink).toBeNull();
    const materialSymbol = accountLink!.querySelector('.material-symbols-outlined');
    expect(materialSymbol).toBeDefined();
  });

  it('NF-003: contact with linked account but empty company string shows account name in link', () => {
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      account: {
        id: 'account-1',
        name: 'Acme Corp',
        industry: 'SaaS',
        website: null as unknown as string,
      },
    };
    render(<Contact360Page />);
    const accountLinks = screen
      .getAllByRole('link')
      .filter((l) => l.getAttribute('href') === '/accounts/account-1');
    expect(accountLinks.length).toBeGreaterThanOrEqual(1);
    expect(accountLinks[0].textContent).not.toBe('');
  });
});

describe('Contact360Page - Tickets & Documents tabs (IFC-256)', () => {
  const sampleTicket = {
    id: 'tk-1',
    ticketNumber: 'T-00001',
    subject: 'Integration API question',
    status: 'RESOLVED',
    priority: 'MEDIUM',
    createdAt: '2025-01-10T09:00:00.000Z',
    resolvedAt: null,
  };
  const sampleDocument = {
    id: 'doc-1',
    name: 'Enterprise License Proposal',
    fileType: 'application/pdf',
    fileSize: 2_400_000,
    category: 'CONTRACT',
    createdAt: '2025-01-09T09:00:00.000Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: false });
    // Reset the relational arrays this suite mutates
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      tickets: [],
      documents: [],
      ticketCount: 0,
      documentCount: 0,
    } as typeof mockContactQueryState.data;
  });

  afterEach(() => {
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      tickets: [],
      documents: [],
      ticketCount: 0,
      documentCount: 0,
    } as typeof mockContactQueryState.data;
  });

  // --- Tickets tab (F-02, F-21) ---

  it('Tickets tab renders real tickets from the API, not the hardcoded TKT-1234', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=tickets'));
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      tickets: [
        sampleTicket,
        {
          ...sampleTicket,
          id: 'tk-2',
          ticketNumber: 'T-00002',
          subject: 'Billing discrepancy',
          status: 'OPEN',
          priority: 'HIGH',
        },
      ],
    } as typeof mockContactQueryState.data;

    render(<Contact360Page />);

    const panel = screen.getByTestId('contact-tickets-tab');
    expect(panel).toHaveTextContent('Integration API question');
    expect(panel).toHaveTextContent('T-00001');
    // open ticket renders its humanised status/priority meta line
    expect(panel).toHaveTextContent('Billing discrepancy');
    expect(panel).toHaveTextContent('T-00002 • Open • High Priority');
    expect(screen.queryByText(/TKT-1234/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Dec 15, 2024/)).not.toBeInTheDocument();
  });

  it('Tickets tab shows an empty state when the contact has no tickets', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=tickets'));

    render(<Contact360Page />);

    expect(screen.getByTestId('contact-tickets-empty')).toBeInTheDocument();
    expect(screen.queryByText(/TKT-1234/)).not.toBeInTheDocument();
  });

  it('Tickets tab badge shows the true total count (not the capped list length)', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=overview'));
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      // list is capped at 2 items but the contact actually has 24 tickets
      tickets: [sampleTicket, { ...sampleTicket, id: 'tk-2', ticketNumber: 'T-00002' }],
      ticketCount: 24,
    } as typeof mockContactQueryState.data;

    render(<Contact360Page />);

    const ticketsTab = screen.getByRole('button', { name: /Tickets/ });
    expect(ticketsTab).toHaveTextContent('24');
  });

  // --- Documents tab (F-03) ---

  it('Documents tab renders real documents from the API, not the hardcoded PDFs', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=documents'));
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      documents: [sampleDocument],
    } as typeof mockContactQueryState.data;

    render(<Contact360Page />);

    const panel = screen.getByTestId('contact-documents-tab');
    expect(panel).toHaveTextContent('Enterprise License Proposal');
    expect(screen.queryByText(/SOC2 Compliance Report\.pdf/)).not.toBeInTheDocument();
    // each document links to its detail page (where the signed download lives)
    const link = screen
      .getAllByRole('link')
      .find((l) => l.getAttribute('href') === `/documents/${sampleDocument.id}`);
    expect(link).toBeDefined();
  });

  it('Documents tab shows an empty state when the contact has no documents', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=documents'));

    render(<Contact360Page />);

    expect(screen.getByTestId('contact-documents-empty')).toBeInTheDocument();
    expect(screen.queryByText(/Enterprise License Proposal\.pdf/)).not.toBeInTheDocument();
    expect(screen.queryByText(/SOC2 Compliance Report\.pdf/)).not.toBeInTheDocument();
  });

  it('Documents tab badge shows the true total count (not the capped list length)', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=overview'));
    mockContactQueryState.data = {
      ...mockContactQueryState.data,
      // list is capped at 1 item but the contact actually has 51 documents
      documents: [sampleDocument],
      documentCount: 51,
    } as typeof mockContactQueryState.data;

    render(<Contact360Page />);

    const documentsTab = screen.getByRole('button', { name: /Documents/ });
    expect(documentsTab).toHaveTextContent('51');
  });
});

describe('Contact360Page - IFC-257 action wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    mockUseSearchParams.mockReturnValue(new URLSearchParams());
  });

  it('mounts the extracted ContactQuickActions and ContactMapPreview', () => {
    render(<Contact360Page />);
    expect(screen.getByTestId('contact-quick-actions')).toHaveAttribute(
      'data-contact-id',
      'contact-1'
    );
    expect(screen.getByTestId('contact-map-preview')).toBeInTheDocument();
  });

  it('composes the contact street/city/zip into the ContactMapPreview location', () => {
    render(<Contact360Page />);
    expect(screen.getByTestId('contact-map-preview')).toHaveAttribute(
      'data-location',
      '123 Market St, San Francisco, 94105'
    );
  });

  it('mounts the Add Deal action with the contact context in the deals tab', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=deals'));
    render(<Contact360Page />);
    expect(screen.getByTestId('contact-add-deal')).toHaveAttribute('data-contact-id', 'contact-1');
  });
});

// IFC-265 (T-01 / T-08): tab content rendering, loading + not-found states, and
// the addNote mutation — the page-level gaps the §19 audit flagged.
describe('Contact360Page - tab content, states & addNote (IFC-265)', () => {
  // mockContactQueryState.data is shared + mutable and is NOT reset by the other
  // describes' beforeEach blocks, so restore a pristine clone before each test.
  const PRISTINE_CONTACT = structuredClone(mockContactQueryState.data);

  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.data = structuredClone(PRISTINE_CONTACT);
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: false });
    mockUseSearchParams.mockReturnValue(new URLSearchParams());
  });

  it('renders the Activity tab content (timeline view + source toggle, ActivityFeed on All Sources)', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=activity'));
    render(<Contact360Page />);

    // Default 'timeline' view: the activity-tab-only search + source toggle.
    expect(screen.getByPlaceholderText('Search activities...')).toBeInTheDocument();
    expect(screen.getByText('All Sources')).toBeInTheDocument();

    // Switching to the unified view mounts the shared ActivityFeed component.
    fireEvent.click(screen.getByText('All Sources'));
    expect(screen.getByText('Activity Feed')).toBeInTheDocument();
  });

  it('does not render the Activity tab content on the overview tab', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=overview'));
    render(<Contact360Page />);
    expect(screen.queryByPlaceholderText('Search activities...')).not.toBeInTheDocument();
    expect(screen.queryByText('All Sources')).not.toBeInTheDocument();
  });

  it('renders the Notes tab with the contact notes', () => {
    mockContactQueryState.data = structuredClone(PRISTINE_CONTACT);
    mockContactQueryState.data.notes = [
      {
        id: 'note-1',
        content: 'Prefers afternoon meetings',
        author: 'rep@example.com',
        createdAt: '2026-03-05T10:00:00.000Z',
      },
    ];
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=notes'));
    render(<Contact360Page />);

    // The notes-tab header button has visible text "Add Note" (the sidebar uses
    // an icon button with title="Add note"), so it marks the tab is rendered.
    expect(screen.getByText('Add Note')).toBeInTheDocument();
    expect(screen.getAllByText('Prefers afternoon meetings').length).toBeGreaterThan(0);
  });

  it('renders the Tasks tab content (RelatedTasksCard with maxItems=20)', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=tasks'));
    render(<Contact360Page />);
    const tabCard = screen
      .getAllByTestId('related-tasks')
      .find((el) => el.getAttribute('data-max-items') === '20');
    expect(tabCard).toBeTruthy();
  });

  it('renders the Deals tab list with deal name, stage and value', () => {
    mockContactQueryState.data = structuredClone(PRISTINE_CONTACT);
    mockContactQueryState.data.opportunities = [
      {
        id: 'opp-1',
        name: 'Acme Expansion',
        value: 50000,
        stage: 'PROPOSAL',
        probability: 60,
        closeDate: '2026-04-01T00:00:00.000Z',
      },
    ];
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=deals'));
    render(<Contact360Page />);

    expect(screen.getByText('Acme Expansion')).toBeInTheDocument();
    expect(screen.getByText('PROPOSAL')).toBeInTheDocument();
    expect(screen.getByText('£50,000')).toBeInTheDocument();
    expect(screen.getByText('60% probability')).toBeInTheDocument();
  });

  it('renders the loading skeleton while the contact query is loading', () => {
    mockContactQueryState.isLoading = true;
    const { container } = render(<Contact360Page />);
    // The real contact header (name/title) is replaced by skeleton blocks.
    expect(screen.queryByText('VP Sales')).not.toBeInTheDocument();
    expect(container.querySelector('[class*="h-96"]')).toBeTruthy();
  });

  it('renders the "Contact Not Found" state on a NOT_FOUND query error', () => {
    mockContactQueryState.error = { data: { code: 'NOT_FOUND' } };
    render(<Contact360Page />);
    expect(screen.getByText('Contact Not Found')).toBeInTheDocument();
  });

  it('calls addNote.mutate when a note is written and saved from the Notes tab', () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams('tab=notes'));
    render(<Contact360Page />);

    // Reveal the note composer via the notes-tab "Add Note" button.
    fireEvent.click(screen.getByText('Add Note'));
    const textarea = screen.getByPlaceholderText('Write a note...');
    fireEvent.change(textarea, { target: { value: 'Followed up by email' } });
    fireEvent.click(screen.getByText('Save Note'));

    expect(mockAddNoteMutate).toHaveBeenCalledWith({
      contactId: 'contact-1',
      content: 'Followed up by email',
    });
  });
});

describe('Contact360Page - mutation onSuccess cache refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContactQueryState.error = null;
    mockContactQueryState.isLoading = false;
    mockUseSearchParams.mockReturnValue(new URLSearchParams());
    mockUseActivityFeed.mockReturnValue({ items: [], isLoading: false });
    mockRevalidateContactCaches.mockResolvedValue(undefined);
    mockGetByIdInvalidate.mockResolvedValue(undefined);
    mockUnifiedFeedInvalidate.mockResolvedValue(undefined);
    mockEntityFeedInvalidate.mockResolvedValue(undefined);
  });

  it('logActivity onSuccess toasts, then refreshes the contact, feeds and server caches', async () => {
    render(<Contact360Page />);
    await act(async () => {
      await capturedLogActivityOpts!.onSuccess!();
    });
    expect(mockRevalidateContactCaches).toHaveBeenCalledWith('user-1');
    expect(mockGetByIdInvalidate).toHaveBeenCalledWith({ id: 'contact-1' });
    expect(mockUnifiedFeedInvalidate).toHaveBeenCalled();
    expect(mockEntityFeedInvalidate).toHaveBeenCalled();
  });

  it('logActivity onSuccess waits for the invalidations to finish', async () => {
    let finish: () => void = () => undefined;
    mockGetByIdInvalidate.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    render(<Contact360Page />);
    let settled = false;
    const pending = capturedLogActivityOpts!.onSuccess!().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await act(async () => {
      await pending;
    });
    expect(settled).toBe(true);
  });

  it('logs, and does not fail the mutation, when server cache revalidation rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const boom = new Error('revalidate failed');
    mockRevalidateContactCaches.mockRejectedValueOnce(boom);
    render(<Contact360Page />);
    await act(async () => {
      await expect(capturedLogActivityOpts!.onSuccess!()).resolves.toBeDefined();
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[ContactDetail] Failed to revalidate contact caches:',
      boom
    );
    errorSpy.mockRestore();
  });

  it('addNote onSuccess refreshes the contact and both activity feeds', async () => {
    render(<Contact360Page />);
    await act(async () => {
      await capturedAddNoteOpts!.onSuccess!();
    });
    expect(mockGetByIdInvalidate).toHaveBeenCalledWith({ id: 'contact-1' });
    expect(mockUnifiedFeedInvalidate).toHaveBeenCalled();
    expect(mockEntityFeedInvalidate).toHaveBeenCalled();
    expect(mockRevalidateContactCaches).not.toHaveBeenCalled();
  });

  it('scoreWithAI onSuccess refreshes the contact and server caches', async () => {
    render(<Contact360Page />);
    await act(async () => {
      await capturedScoreWithAIOpts!.onSuccess!();
    });
    expect(mockRevalidateContactCaches).toHaveBeenCalledWith('user-1');
    expect(mockGetByIdInvalidate).toHaveBeenCalledWith({ id: 'contact-1' });
  });
});
