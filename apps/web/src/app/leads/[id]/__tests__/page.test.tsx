/**
 * @vitest-environment jsdom
 */

import * as React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { toast } from '@intelliflow/ui';

const lane = vi.hoisted(() => ({
  // onSuccess handlers captured per mutation so cache-refresh behaviour can be asserted
  mutationOpts: {} as Record<
    string,
    {
      onSuccess?: (data?: unknown) => unknown;
      onError?: (err: { message: string }) => unknown;
      onSettled?: () => unknown;
    }
  >,
  user: { id: 'user-1', email: 'user@example.com' } as { id: string; email: string } | null,
  revalidateLeadCaches: vi.fn(),
  revalidateLeadConversionCaches: vi.fn(),
  pushRecentLeadView: vi.fn(),
}));

vi.mock('@/app/leads/actions', () => ({
  revalidateLeadCaches: lane.revalidateLeadCaches,
  revalidateLeadConversionCaches: lane.revalidateLeadConversionCaches,
}));
vi.mock('@/lib/leads/use-lead-recent-views', () => ({
  pushRecentLeadView: lane.pushRecentLeadView,
}));

const mockPush = vi.fn();
const mockReplace = vi.fn();
const mockLogActivityMutate = vi.fn();
// Two members by default so the "Filter by" people box shows; set one to test it hiding.
let mockWorkspaceUsers: Array<{ id: string }> = [{ id: 'u1' }, { id: 'u2' }];
const mockAddNoteMutate = vi.fn();

// Mutable state refs so isPending tests can flip the flag without
// losing the implementation between Vitest's clearMocks resets.
const mockAddNoteState = { isPending: false };
const mockLogActivityState = { isPending: false };

// Captured mutation option callbacks — set by the useMutation mock factory so
// tests can invoke onSuccess/onError to exercise the component's callback paths.
const capturedCallbacks = {
  addNote: {
    onSuccess: null as (() => void) | null,
    onError: null as ((err: { message: string }) => void) | null,
  },
  logActivity: {
    onSuccess: null as (() => void) | null,
    onError: null as ((err: { message: string }) => void) | null,
  },
};

// Stable mock invalidators for asserting cache invalidation calls
const mockLeadGetByIdInvalidate = vi.fn();
const mockActivityFeedUnifiedInvalidate = vi.fn();
const mockActivityFeedEntityInvalidate = vi.fn();

const mockLeadQueryState = {
  data: {
    id: 'lead-1',
    firstName: 'John',
    lastName: 'Doe',
    email: 'john@example.com',
    phone: '+1 555-0101',
    company: 'Acme Corp',
    title: 'CTO',
    status: 'NEW',
    source: 'WEBSITE',
    score: 75,
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-02T00:00:00.000Z',
    avatarUrl: null,
    owner: {
      id: 'owner-1',
      name: 'Alex Owner',
      email: 'alex@example.com',
      avatarUrl: null,
    },
    activities: [] as Array<{
      id: string;
      type: string;
      title: string;
      description: string;
      timestamp: string;
      userName: string;
      metadata: Record<string, unknown>;
      sentiment: string | null;
    }>,
    notes: [],
    files: [],
    tasks: [],
    calendarEvents: [],
    opportunities: [],
    accountId: null as string | null,
    account: null as { id: string; name: string } | null,
    aiInsights: [] as unknown[],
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
  useParams: () => ({ id: 'lead-1' }),
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    back: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/lib/auth/AuthContext', () => ({
  useRequireAuth: () => ({
    isLoading: false,
    isAuthenticated: true,
    user: lane.user,
  }),
}));

// The Emails tab's count comes from the same email.listEmails the list reads (PG-084).
const mockEmailCount = vi.hoisted(() => ({
  current: undefined as { total: number } | undefined,
  input: undefined as unknown,
  options: undefined as unknown,
}));

const mockEmailEngagement = vi.hoisted(() => ({
  current: undefined as { sent: number; opened: number } | undefined,
}));

vi.mock('@/lib/api', () => ({
  api: {
    useUtils: () => ({
      lead: { getById: { invalidate: mockLeadGetByIdInvalidate } },
      activityFeed: {
        getUnifiedFeed: { invalidate: mockActivityFeedUnifiedInvalidate },
        getEntityFeed: { invalidate: mockActivityFeedEntityInvalidate },
      },
    }),
    // Workspace members: the people filter shows only with more than one (MVP-005).
    user: { list: { useQuery: () => ({ data: { users: mockWorkspaceUsers } }) } },
    lead: {
      getById: {
        useQuery: () => ({
          data: mockLeadQueryState.data,
          isLoading: mockLeadQueryState.isLoading,
          error: mockLeadQueryState.error,
        }),
      },
      delete: {
        useMutation: (opts?: { onSuccess?: (data?: unknown) => unknown }) => {
          lane.mutationOpts.delete = opts ?? {};
          return { mutate: vi.fn(), isPending: false };
        },
      },
      update: {
        useMutation: (opts?: { onSuccess?: (data?: unknown) => unknown }) => {
          lane.mutationOpts.archive = opts ?? {};
          return { mutate: vi.fn(), isPending: false };
        },
      },
      convert: {
        useMutation: (opts?: { onSuccess?: (data?: unknown) => unknown }) => {
          lane.mutationOpts.convert = opts ?? {};
          return { mutate: vi.fn(), isPending: false };
        },
      },
      qualify: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
      convertToDeal: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
      scoreWithAI: {
        useMutation: (opts?: (typeof lane.mutationOpts)[string]) => {
          lane.mutationOpts.score = opts ?? {};
          return { mutate: vi.fn(), isPending: false };
        },
      },
      addNote: {
        useMutation: (opts?: {
          onSuccess?: () => void;
          onError?: (err: { message: string }) => void;
        }) => {
          lane.mutationOpts.addNote = opts ?? {};
          // Capture the component's onSuccess/onError callbacks so tests can invoke them
          if (opts?.onSuccess) capturedCallbacks.addNote.onSuccess = opts.onSuccess;
          if (opts?.onError) capturedCallbacks.addNote.onError = opts.onError;
          return {
            mutate: mockAddNoteMutate,
            isPending: mockAddNoteState.isPending,
          };
        },
      },
      logActivity: {
        useMutation: (opts?: {
          onSuccess?: () => void;
          onError?: (err: { message: string }) => void;
        }) => {
          lane.mutationOpts.logActivity = opts ?? {};
          if (opts?.onSuccess) capturedCallbacks.logActivity.onSuccess = opts.onSuccess;
          if (opts?.onError) capturedCallbacks.logActivity.onError = opts.onError;
          return {
            mutate: mockLogActivityMutate,
            isPending: mockLogActivityState.isPending,
          };
        },
      },
    },
    email: {
      listEmails: {
        useQuery: (input: unknown, options: unknown) => {
          mockEmailCount.input = input;
          mockEmailCount.options = options;
          return { data: mockEmailCount.current };
        },
      },
    },
    // The profile card's open rate also reads the CRM's own email records for the lead.
    emailLog: {
      engagementForLead: {
        useQuery: () => ({ data: mockEmailEngagement.current }),
      },
    },
    // IFC-333: the enquiry details card reads the triaged email a lead was made from.
    emailTriage: {
      forLead: { useQuery: () => ({ data: null }) },
    },
    home: {
      getInsightById: {
        useQuery: () => ({ data: undefined }),
      },
      ensureInsightReview: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
      dismissInsight: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
    },
  },
}));

vi.mock('@intelliflow/ui', () => ({
  cn: (...a: unknown[]) => a.filter(Boolean).join(' '),
  Button: ({
    children,
    onClick,
    className,
    _variant,
    _size,
    disabled,
  }: Readonly<{
    children: React.ReactNode;
    onClick?: () => void;
    className?: string;
    _variant?: string;
    _size?: string;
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
  AlertDialog: ({ children }: Readonly<{ children: React.ReactNode }>) => <div>{children}</div>,
  AlertDialogAction: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <button type="button">{children}</button>
  ),
  AlertDialogCancel: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <button type="button">{children}</button>
  ),
  AlertDialogContent: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div>{children}</div>
  ),
  AlertDialogDescription: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <p>{children}</p>
  ),
  AlertDialogFooter: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div>{children}</div>
  ),
  AlertDialogHeader: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div>{children}</div>
  ),
  AlertDialogTitle: ({ children }: Readonly<{ children: React.ReactNode }>) => <h2>{children}</h2>,
  Dialog: ({ children, open }: Readonly<{ children: React.ReactNode; open?: boolean }>) =>
    open !== false ? <div>{children}</div> : null,
  DialogContent: ({ children }: Readonly<{ children: React.ReactNode }>) => <div>{children}</div>,
  DialogHeader: ({ children }: Readonly<{ children: React.ReactNode }>) => <div>{children}</div>,
  DialogFooter: ({ children }: Readonly<{ children: React.ReactNode }>) => <div>{children}</div>,
  DialogTitle: ({ children }: Readonly<{ children: React.ReactNode }>) => <h2>{children}</h2>,
  DialogDescription: ({ children }: Readonly<{ children: React.ReactNode }>) => <p>{children}</p>,
  toast: vi.fn(),
  Tooltip: ({ children }: Readonly<{ children: React.ReactNode }>) => <div>{children}</div>,
  TooltipTrigger: ({ children }: Readonly<{ children: React.ReactNode; asChild?: boolean }>) => (
    <>{children}</>
  ),
  TooltipContent: ({ children }: Readonly<{ children: React.ReactNode }>) => <div>{children}</div>,
  TooltipProvider: ({ children }: Readonly<{ children: React.ReactNode }>) => <>{children}</>,
  EmptyState: ({
    entity,
    _phase,
    className,
    children,
    ctaHref,
    ctaLabel,
    showCta,
  }: Readonly<{
    entity?: string;
    _phase?: string;
    className?: string;
    children?: React.ReactNode;
    ctaHref?: string;
    ctaLabel?: string;
    showCta?: boolean;
  }>) => (
    <div data-testid={`empty-state-${entity}`} className={className}>
      {children || `No ${entity} yet`}
      {showCta !== false && ctaHref ? <a href={ctaHref}>{ctaLabel}</a> : null}
    </div>
  ),
}));

// Records the More sheet's extra actions so tests can check what lives under More.
const mockActionSheetActions: { current: Array<{ label: string; onClick: () => void }> } = {
  current: [],
};
vi.mock('@/components/shared/entity-action-sheet', () => ({
  EntityActionSheet: (props: { extraActions?: Array<{ label: string; onClick: () => void }> }) => {
    mockActionSheetActions.current = props.extraActions ?? [];
    return null;
  },
}));

vi.mock('@/components/shared/entity-hover-card', () => ({
  EntityHoverCard: ({ children }: any) => <>{children}</>,
}));

vi.mock('@/components/shared/more-actions-button', () => ({
  MoreActionsButton: () => <button type="button">More Actions</button>,
}));
// PG-203 DSAR / MVP-012: these panels have their own tests and read routers not stubbed here.
vi.mock('@/components/privacy/RestrictionBanner', () => ({ RestrictionBanner: () => null }));
vi.mock('@/components/contacts/ReplyDraftsPanel', () => ({ ReplyDraftsPanel: () => null })); // MVP-012
// PG-084: the email list reads email.listEmails and has its own tests; the page only gives it the
// lead (id, name, address) and a way to open a mail's timeline entry.
vi.mock('@/components/email/EntityEmailsPanel', () => ({
  EntityEmailsPanel: ({
    entity,
    name,
    address,
    onOpenActivity,
  }: Readonly<{
    entity: { leadId?: string };
    name: string;
    address?: string | null;
    onOpenActivity?: (id: string) => void;
  }>) => (
    <div data-testid="lead-emails-panel">
      <span data-testid="panel-lead">{entity.leadId}</span>
      <span data-testid="panel-name">{name}</span>
      <span data-testid="panel-address">{address ?? ''}</span>
      <button
        type="button"
        aria-label='Open "Your proposal" in the activity timeline'
        onClick={() => onOpenActivity?.('act-email-1')}
      >
        open
      </button>
    </div>
  ),
}));

vi.mock('@/components/home/PinButton', () => ({
  PinButton: () => <button type="button">Pin</button>,
}));

vi.mock('@/components/shared/app-avatar', () => ({
  AppAvatar: ({ name, src }: Readonly<{ name?: string; src?: string | null }>) => (
    <div data-testid="app-avatar" data-src={src ?? ''}>
      {name ?? 'Avatar'}
    </div>
  ),
}));

vi.mock('@/components/tasks/RelatedTasksCard', () => ({
  RelatedTasksCard: () => <div>Related Tasks</div>,
}));

vi.mock('@/components/shared', () => ({
  UpcomingEventsCard: () => <div>Upcoming Events</div>,
}));

vi.mock('@/components/shared/activity-feed', () => ({
  ActivityFeed: () => <div>Activity Feed</div>,
  ActivityFeedItem: () => <div>Activity Feed Item</div>,
  ActivityFeedItemActions: () => <div>Activity Feed Item Actions</div>,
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

vi.mock('@/components/shared/quick-log-composer', () => ({
  QuickLogComposer: () => <div>Quick Log Composer</div>,
}));

vi.mock('@/lib/shared/avatar-utils', () => ({
  normalizeAvatarSource: (value: string | null | undefined) => value ?? null,
}));

import Lead360Page from '../page';

describe('LeadDetailPage - Null AI Insight UX (IFC-226)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    mockLeadQueryState.data.aiInsights = [];
  });

  it('does not render raw "Unknown" text anywhere on the page', () => {
    render(<Lead360Page />);
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument();
  });

  it('renders "Not analyzed" for engagement level in Lead IQ sidebar', () => {
    render(<Lead360Page />);
    const engagementBadge = screen.getByTestId('engagement-null-state');
    expect(engagementBadge).toHaveTextContent('Not analyzed');
  });

  it('renders engagement null-state with muted italic styling', () => {
    render(<Lead360Page />);
    const engagementBadge = screen.getByTestId('engagement-null-state');
    expect(engagementBadge.className).toContain('italic');
    expect(engagementBadge.className).toContain('text-slate-400');
  });

  it('renders "Not analyzed" for sentiment with muted styling (not green)', () => {
    render(<Lead360Page />);
    // Switch to AI Insights tab
    const aiTab = screen.getByRole('button', { name: /AI Insights/i });
    fireEvent.click(aiTab);
    const sentimentBadge = screen.getByTestId('sentiment-null-state');
    expect(sentimentBadge).toHaveTextContent('Not analyzed');
    expect(sentimentBadge.className).not.toContain('bg-green-100');
    expect(sentimentBadge.className).toContain('italic');
  });

  it('renders "--" for conversion probability when aiInsight is null', () => {
    render(<Lead360Page />);
    const aiTab = screen.getByRole('button', { name: /AI Insights/i });
    fireEvent.click(aiTab);
    const conversionEl = screen.getByTestId('conversion-null-state');
    expect(conversionEl).toHaveTextContent('--');
  });

  it('renders "--" for estimated deal value when aiInsight is null', () => {
    render(<Lead360Page />);
    const aiTab = screen.getByRole('button', { name: /AI Insights/i });
    fireEvent.click(aiTab);
    const dealValueEl = screen.getByTestId('deal-value-null-state');
    expect(dealValueEl).toHaveTextContent('--');
  });

  it('renders "Not scored" for lead score when the lead was never scored', () => {
    render(<Lead360Page />);
    const aiTab = screen.getByRole('button', { name: /AI Insights/i });
    fireEvent.click(aiTab);
    const leadScoreEl = screen.getByTestId('lead-score-null-state');
    expect(leadScoreEl).toHaveTextContent('Not scored');
  });

  it('renders "Run AI Analysis" CTA in AI Insights tab', () => {
    render(<Lead360Page />);
    const aiTab = screen.getByRole('button', { name: /AI Insights/i });
    fireEvent.click(aiTab);
    expect(screen.getByRole('button', { name: /Run AI Analysis/i })).toBeInTheDocument();
  });

  it('renders sidebar warning when aiInsight is null', () => {
    render(<Lead360Page />);
    expect(screen.getByText(/AI analysis not run yet/i)).toBeInTheDocument();
  });

  it('engagement bar uses null-state visual when aiInsight is null', () => {
    render(<Lead360Page />);
    const engagementBar = screen.getByTestId('engagement-bar-null-state');
    expect(engagementBar).toBeInTheDocument();
  });

  it('all null-state elements have data-testid attributes', () => {
    render(<Lead360Page />);
    const aiTab = screen.getByRole('button', { name: /AI Insights/i });
    fireEvent.click(aiTab);
    expect(screen.getByTestId('engagement-null-state')).toBeInTheDocument();
    expect(screen.getByTestId('sentiment-null-state')).toBeInTheDocument();
    expect(screen.getByTestId('conversion-null-state')).toBeInTheDocument();
    expect(screen.getByTestId('deal-value-null-state')).toBeInTheDocument();
    expect(screen.getByTestId('lead-score-null-state')).toBeInTheDocument();
    expect(screen.getByTestId('engagement-bar-null-state')).toBeInTheDocument();
  });
});

describe('LeadDetailPage - Real AI Insight Rendering (IFC-226)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    (mockLeadQueryState.data as { scoringStatus?: string }).scoringStatus = 'SCORED';
    mockLeadQueryState.data.aiInsights = [
      {
        engagementScore: 85,
        conversionProbability: 72,
        estimatedValue: 50000,
        churnRisk: 'LOW',
        sentiment: 'Positive',
        sentimentTrend: 'up',
        lastEngagementDays: 3,
        nextBestAction: 'Schedule follow-up',
        recommendations: ['Send proposal'],
        icpMatch: 'Strong',
      },
    ] as any;
  });

  afterEach(() => {
    mockLeadQueryState.data.aiInsights = [];
    delete (mockLeadQueryState.data as { scoringStatus?: string }).scoringStatus;
  });

  it('renders actual engagement level when aiInsight is populated', () => {
    render(<Lead360Page />);
    expect(screen.getByTestId('engagement-value')).toHaveTextContent('High');
  });

  it('passes the stored score confidence to the score in the sidebar (register #49)', () => {
    const data = mockLeadQueryState.data as { scoringStatus?: string; scoreConfidence?: number };
    data.scoringStatus = 'NEEDS_REVIEW';
    data.scoreConfidence = 0.4;
    try {
      const { unmount } = render(<Lead360Page />);
      expect(screen.getByTestId('sidebar-lead-score')).toHaveTextContent('Low confidence');
      unmount();

      data.scoreConfidence = 0.7;
      render(<Lead360Page />);
      expect(screen.getByTestId('sidebar-lead-score')).toHaveTextContent('Few signals yet');
      expect(screen.getByTestId('sidebar-lead-score')).not.toHaveTextContent('Low confidence');
    } finally {
      delete data.scoreConfidence;
    }
  });

  it('renders sentiment with green styling when real data exists', () => {
    render(<Lead360Page />);
    const aiTab = screen.getByRole('button', { name: /AI Insights/i });
    fireEvent.click(aiTab);
    const sentimentBadge = screen.getByTestId('sentiment-value');
    expect(sentimentBadge).toHaveTextContent('Positive');
    expect(sentimentBadge.className).toContain('bg-green-100');
  });

  it('renders real conversion probability when aiInsight is populated', () => {
    render(<Lead360Page />);
    const aiTab = screen.getByRole('button', { name: /AI Insights/i });
    fireEvent.click(aiTab);
    const conversionEl = screen.getByTestId('conversion-value');
    expect(conversionEl).toHaveTextContent('72%');
  });
});

describe('LeadDetailPage - Empty State CTA', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
  });

  it('renders empty state when activities array is empty (AC-001)', () => {
    // page.tsx:1278 renders `<EmptyState entity="activity" />`. This test
    // file locally stubs EmptyState (line 200-214) as a <div> rendering
    // `No {entity} yet` with `data-testid="empty-state-{entity}"`, so assert
    // on the stub contract rather than the canonical packages/ui copy.
    render(<Lead360Page />);
    expect(screen.getByTestId('empty-state-activity')).toBeInTheDocument();
  });

  // The "Log your first activity" CTA button was removed in the passive-phase
  // EmptyState migration: packages/ui/src/components/empty-state.tsx gates the
  // CTA behind `phase === 'soft-cta'` (empty-state.tsx:387), so a passive
  // EmptyState never renders the button. Its AC-001/AC-002 coverage moved
  // into AC-003's "activity-visible" path — see below — which is sufficient.

  it('CTA button is NOT rendered when activities array has items (AC-003)', () => {
    mockLeadQueryState.data.activities = [
      {
        id: 'act-1',
        type: 'NOTE',
        title: 'Test Activity',
        description: 'A test activity',
        timestamp: '2026-03-10T00:00:00.000Z',
        userName: 'Test User',
        metadata: {},
        sentiment: null,
      },
    ];
    render(<Lead360Page />);
    expect(
      screen.queryByRole('button', { name: /Log your first activity/i })
    ).not.toBeInTheDocument();
  });

  it('renders LeadStatusBadge with "Negotiating" label for NEGOTIATING status (AC-005, AC-006)', () => {
    mockLeadQueryState.data.status = 'NEGOTIATING';
    render(<Lead360Page />);
    const negotiatingElements = screen.getAllByText('Negotiating');
    expect(negotiatingElements.length).toBeGreaterThan(0);
    // Reset for other tests
    mockLeadQueryState.data.status = 'NEW';
  });
});

describe('LeadDetailPage - Company-to-Account Link (IFC-227)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    mockLeadQueryState.data.aiInsights = [];
  });

  afterEach(() => {
    mockLeadQueryState.data.accountId = null;
    mockLeadQueryState.data.account = null;
  });

  it('AC-001: lead with accountId renders profile card company as clickable Link to /accounts/acc-1', () => {
    mockLeadQueryState.data.accountId = 'acc-1';
    mockLeadQueryState.data.account = { id: 'acc-1', name: 'Acme Corp' };
    render(<Lead360Page />);
    const links = screen.getAllByRole('link', { name: /Acme Corp/i });
    const accountLink = links.find((l) => l.getAttribute('href') === '/accounts/acc-1');
    expect(accountLink).toBeDefined();
  });

  it('AC-002: lead with accountId renders info panel company as clickable Link to /accounts/acc-1', () => {
    mockLeadQueryState.data.accountId = 'acc-1';
    mockLeadQueryState.data.account = { id: 'acc-1', name: 'Acme Corp' };
    render(<Lead360Page />);
    const links = screen.getAllByRole('link', { name: /Acme Corp/i });
    expect(links.length).toBeGreaterThanOrEqual(2);
    const accountLinks = links.filter((l) => l.getAttribute('href') === '/accounts/acc-1');
    expect(accountLinks.length).toBeGreaterThanOrEqual(2);
  });

  it('AC-003: lead with no accountId renders profile card company as plain span (no link)', () => {
    mockLeadQueryState.data.accountId = null;
    mockLeadQueryState.data.account = null;
    render(<Lead360Page />);
    const companyLinks = screen
      .queryAllByRole('link', { name: /Acme Corp/i })
      .filter((l) => l.getAttribute('href')?.startsWith('/accounts/'));
    expect(companyLinks).toHaveLength(0);
  });
});

// ─── IFC-247: Tab Navigation ───────────────────────────────────────────────

describe('LeadDetailPage - Tab Navigation (IFC-247)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    mockLeadQueryState.data.aiInsights = [];
  });
  afterEach(() => {
    mockAddNoteState.isPending = false;
    mockLogActivityState.isPending = false;
  });

  it('AC-01: renders all 7 tab labels', () => {
    render(<Lead360Page />);
    // Tab labels use /^Label/i to match both badge-less ("Overview") and badge-present ("Activity 0")
    expect(screen.getByRole('button', { name: /^Overview/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Activity/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Tasks/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Notes/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Emails/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Files/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^AI Insights/i })).toBeInTheDocument();
  });

  it('AC-01: Overview tab is active by default (shows overview content)', () => {
    render(<Lead360Page />);
    // Overview tab is the default — quick activity overview section is present
    // when no activities exist it shows an empty-state-activity element
    expect(screen.getByTestId('empty-state-activity')).toBeInTheDocument();
  });

  it('AC-02: clicking Activity tab switches to activity view (timeline + filter bar)', () => {
    render(<Lead360Page />);
    // Tab button accessible name includes count badge text; use /Activity/ to match both "Activity" and "Activity0"
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    // Activity tab renders the toggle bar with "Timeline" and "All Sources" buttons
    expect(screen.getByRole('button', { name: /Timeline/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /All Sources/i })).toBeInTheDocument();
  });

  it('AC-14: clicking Tasks tab renders RelatedTasksCard stub', () => {
    render(<Lead360Page />);
    // Tab button accessible name may include count; use /^Tasks/ to match "Tasks" or "Tasks0"
    fireEvent.click(screen.getByRole('button', { name: /^Tasks/i }));
    // "Related Tasks" appears in both Overview quick-preview and Tasks tab content.
    // After switching to Tasks, Overview panel is gone so only Tasks panel renders it.
    // Use getAllByText and verify at least one element is present.
    expect(screen.getAllByText('Related Tasks').length).toBeGreaterThanOrEqual(1);
  });

  it("AC-12: clicking Emails tab shows the lead's email list (PG-084: the email records)", () => {
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Emails/i }));
    expect(screen.getByTestId('lead-emails-panel')).toBeInTheDocument();
    expect(screen.getByTestId('panel-lead')).toHaveTextContent('lead-1');
  });

  describe("the Emails tab's count", () => {
    afterEach(() => {
      mockEmailCount.current = undefined;
    });

    it("is the list's own total, read with the list's filters, not the email activities", () => {
      mockEmailCount.current = { total: 7 };
      render(<Lead360Page />);
      expect(screen.getByRole('button', { name: /^Emails\s*7$/ })).toBeInTheDocument();
      // One row is enough to read the total; drafts, trash and spam are left out as in the list.
      expect(mockEmailCount.input).toEqual({
        leadId: 'lead-1',
        excludeFolders: ['drafts', 'trash', 'spam'],
        limit: 1,
        offset: 0,
      });
    });

    it('shows no number while the count is unknown, and none when there is no mail', () => {
      render(<Lead360Page />);
      expect(screen.getByRole('button', { name: /^Emails$/ })).toBeInTheDocument();
      mockEmailCount.current = { total: 0 };
      render(<Lead360Page />);
      expect(screen.getAllByRole('button', { name: /^Emails$/ })).toHaveLength(2);
    });
  });

  it('the Emails tab composes to the lead, never to a blank recipient', () => {
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Emails/i }));
    expect(screen.getByTestId('panel-address')).toHaveTextContent('john@example.com');
    expect(screen.getByTestId('panel-name')).toHaveTextContent('John Doe');
  });
});

// ─── IFC-247: Notes Tab + addNote mutation ────────────────────────────────

describe('LeadDetailPage - Notes Tab + addNote mutation (IFC-247)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    mockLeadQueryState.data.aiInsights = [];
  });
  afterEach(() => {
    mockAddNoteState.isPending = false;
    mockLogActivityState.isPending = false;
  });

  it('AC-03: clicking Notes tab renders "Write a note..." textarea', () => {
    render(<Lead360Page />);
    // Notes tab count is 0 so its accessible name may be "Notes" (count=0 → no badge).
    // Use /^Notes/i to match either "Notes" or "Notes 0"
    fireEvent.click(screen.getByRole('button', { name: /^Notes/i }));
    expect(screen.getByPlaceholderText('Write a note...')).toBeInTheDocument();
  });

  it('AC-04: typing content and clicking Add Note calls addNote.mutate with {leadId, content}', () => {
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Notes/i }));
    const textarea = screen.getByPlaceholderText('Write a note...');
    fireEvent.change(textarea, { target: { value: 'Test note content' } });
    // "Add Note" button accessible name includes icon text "add" + " Add Note"
    // Use getByText to target the text portion and click the button
    fireEvent.click(screen.getByRole('button', { name: /Add Note/i }));
    expect(mockAddNoteMutate).toHaveBeenCalledWith({
      leadId: 'lead-1',
      content: 'Test note content',
    });
  });

  it('AC-05: Add Note button is disabled when addNote isPending', () => {
    mockAddNoteState.isPending = true;
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Notes/i }));
    const textarea = screen.getByPlaceholderText('Write a note...');
    fireEvent.change(textarea, { target: { value: 'Test note' } });
    // When isPending=true the button text shows "Adding..." (page.tsx:1486)
    // The button has a material-icon span before the text so use getByText to find the text node
    const addingText = screen.getByText('Adding...');
    expect(addingText.closest('button')).toBeDisabled();
  });

  it('AC-15: addNote onSuccess invokes activityFeed invalidators without throwing', () => {
    // This test exercises the actual onSuccess callback captured from the component's
    // useMutation config (page.tsx:2359-2365). If activityFeed invalidators were missing
    // from useUtils, calling capturedCallbacks.addNote.onSuccess() would throw.
    render(<Lead360Page />);
    // Render triggers useMutation which captures onSuccess in capturedCallbacks
    expect(capturedCallbacks.addNote.onSuccess).not.toBeNull();
    // Invoke the onSuccess callback — this is what runs after a successful addNote mutation
    capturedCallbacks.addNote.onSuccess!();
    // Verify activityFeed invalidators were called (page.tsx:2363-2364)
    expect(mockActivityFeedUnifiedInvalidate).toHaveBeenCalledTimes(1);
    expect(mockActivityFeedEntityInvalidate).toHaveBeenCalledTimes(1);
  });

  it('addNote onError: destructive toast fires when mutation fails', () => {
    // This test exercises the actual onError callback from the component's
    // useMutation config (page.tsx:2366-2368), which fires a destructive toast.
    render(<Lead360Page />);
    expect(capturedCallbacks.addNote.onError).not.toBeNull();
    // Invoke the onError callback with a simulated error
    capturedCallbacks.addNote.onError!({ message: 'Failed to add note' });
    // Assert the destructive toast was called with the expected args (page.tsx:2367)
    expect(toast).toHaveBeenCalledWith({
      title: 'Failed to add note',
      description: 'Failed to add note',
      variant: 'destructive',
    });
  });

  it('addNote onError path: mutate calls are tracked', () => {
    // We verify the Notes tab renders and mutate was called with correct args.
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Notes/i }));
    const textarea = screen.getByPlaceholderText('Write a note...');
    expect(textarea).toBeInTheDocument();
    fireEvent.change(textarea, { target: { value: 'Note that will fail' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Note/i }));
    // Confirm mutate was called with correct args
    expect(mockAddNoteMutate).toHaveBeenCalledWith({
      leadId: 'lead-1',
      content: 'Note that will fail',
    });
  });
});

// ─── IFC-247: logActivity mutation ───────────────────────────────────────

describe('LeadDetailPage - logActivity mutation (IFC-247)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    mockLeadQueryState.data.aiInsights = [];
  });
  afterEach(() => {
    mockAddNoteState.isPending = false;
    mockLogActivityState.isPending = false;
  });

  // Helper to open the Log Call dialog: finds the header button by its visible text content
  // The header button (page.tsx:2101-2106) has an icon span "call" + text " Log Call",
  // making its accessible name "call Log Call". Use getByText to find the text node and
  // then click the parent button.
  function openLogCallDialog() {
    // Find all elements with "Log Call" text — the header button contains this text
    const logCallTextNodes = screen.getAllByText(/Log Call/i);
    // The header button's text node is inside a <button> (not disabled, in the page header)
    const headerBtn = logCallTextNodes
      .map((el) => el.closest('button'))
      .find((btn) => btn !== null && !btn.disabled) as HTMLElement;
    fireEvent.click(headerBtn);
  }

  it('AC-06: Log Call dialog submit calls logActivity.mutate with title and type CALL', () => {
    render(<Lead360Page />);
    openLogCallDialog();
    // Dialog input is now accessible
    const titleInput = screen.getByLabelText(/Call Title/i);
    fireEvent.change(titleInput, { target: { value: 'Discovery call' } });
    // Dialog submit button: contains "Log Call" text. Both header and dialog buttons contain
    // "Log Call" — pick by class (dialog button has no icon, header button has icon span).
    // Use getByLabelText to find the input first, then find the submit button near it.
    // The dialog's "Log Call" submit button has className containing "bg-[#2a78f6]" and
    // does NOT have class "shadow-sm shadow-blue-200" (that's the header button).
    // Simplest: get all buttons with "Log Call" text and pick the last one (dialog renders after header).
    const logCallBtns = screen.getAllByText(/Log Call/i, { selector: 'button' });
    // The dialog submit button is last in DOM order
    fireEvent.click(logCallBtns[logCallBtns.length - 1]);
    expect(mockLogActivityMutate).toHaveBeenCalledWith({
      leadId: 'lead-1',
      type: 'CALL',
      title: 'Discovery call',
      description: undefined,
    });
  });

  it('Log Call submit button is disabled when logActivity isPending', () => {
    mockLogActivityState.isPending = true;
    render(<Lead360Page />);
    openLogCallDialog();
    const titleInput = screen.getByLabelText(/Call Title/i);
    fireEvent.change(titleInput, { target: { value: 'Test call' } });
    // When isPending=true the submit button shows "Saving..." (page.tsx:862) and is disabled
    const savingBtn = screen.getByText('Saving...');
    expect(savingBtn.closest('button')).toBeDisabled();
  });

  it('logActivity onError: destructive toast fires when logActivity mutation fails', () => {
    // This test exercises the actual onError callback captured from the component's
    // useMutation config (page.tsx:2381-2383), which fires a destructive toast.
    render(<Lead360Page />);
    expect(capturedCallbacks.logActivity.onError).not.toBeNull();
    // Invoke the onError callback — this is what runs when logActivity mutation fails
    capturedCallbacks.logActivity.onError!({ message: 'Log activity failed' });
    // Assert the destructive toast was called with the expected args (page.tsx:2382)
    expect(toast).toHaveBeenCalledWith({
      title: 'Failed to log activity',
      description: 'Log activity failed',
      variant: 'destructive',
    });
  });

  it('logActivity mutate call args tracked via dialog', () => {
    render(<Lead360Page />);
    openLogCallDialog();
    const titleInput = screen.getByLabelText(/Call Title/i);
    fireEvent.change(titleInput, { target: { value: 'Call that fails' } });
    const logCallBtns = screen.getAllByText(/Log Call/i, { selector: 'button' });
    fireEvent.click(logCallBtns[logCallBtns.length - 1]);
    // Confirm mutate was called with correct args
    expect(mockLogActivityMutate).toHaveBeenCalledWith({
      leadId: 'lead-1',
      type: 'CALL',
      title: 'Call that fails',
      description: undefined,
    });
  });
});

// ─── IFC-247: Error States ────────────────────────────────────────────────

describe('LeadDetailPage - Error States (IFC-247)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.data = {
      id: 'lead-1',
      firstName: 'John',
      lastName: 'Doe',
      email: 'john@example.com',
      phone: '+1 555-0101',
      company: 'Acme Corp',
      title: 'CTO',
      status: 'NEW',
      source: 'WEBSITE',
      score: 75,
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-02T00:00:00.000Z',
      avatarUrl: null,
      owner: { id: 'owner-1', name: 'Alex Owner', email: 'alex@example.com', avatarUrl: null },
      activities: [],
      notes: [],
      files: [],
      tasks: [],
      calendarEvents: [],
      opportunities: [],
      accountId: null,
      account: null,
      aiInsights: [] as unknown[],
    } as typeof mockLeadQueryState.data;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.error = null;
  });
  afterEach(() => {
    mockAddNoteState.isPending = false;
    mockLogActivityState.isPending = false;
    mockLeadQueryState.data = {
      id: 'lead-1',
      firstName: 'John',
      lastName: 'Doe',
      email: 'john@example.com',
      phone: '+1 555-0101',
      company: 'Acme Corp',
      title: 'CTO',
      status: 'NEW',
      source: 'WEBSITE',
      score: 75,
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-02T00:00:00.000Z',
      avatarUrl: null,
      owner: { id: 'owner-1', name: 'Alex Owner', email: 'alex@example.com', avatarUrl: null },
      activities: [],
      notes: [],
      files: [],
      tasks: [],
      calendarEvents: [],
      opportunities: [],
      accountId: null,
      account: null,
      aiInsights: [] as unknown[],
    } as typeof mockLeadQueryState.data;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.error = null;
  });

  it('AC-07: 404 error renders "Lead Not Found" heading', () => {
    mockLeadQueryState.error = { message: 'Not found', data: { code: 'NOT_FOUND' } };
    mockLeadQueryState.data = null as unknown as typeof mockLeadQueryState.data;
    render(<Lead360Page />);
    expect(screen.getByRole('heading', { name: /Lead Not Found/i })).toBeInTheDocument();
  });

  it('AC-07: 404 error shows "Back to Leads" link', () => {
    mockLeadQueryState.error = { message: 'Not found', data: { code: 'NOT_FOUND' } };
    mockLeadQueryState.data = null as unknown as typeof mockLeadQueryState.data;
    render(<Lead360Page />);
    const backLink = screen.getByRole('link', { name: /Back to Leads/i });
    expect(backLink).toBeInTheDocument();
    expect(backLink).toHaveAttribute('href', '/leads');
  });

  it('AC-07: 404 error does not show retry button', () => {
    mockLeadQueryState.error = { message: 'Not found', data: { code: 'NOT_FOUND' } };
    mockLeadQueryState.data = null as unknown as typeof mockLeadQueryState.data;
    render(<Lead360Page />);
    expect(screen.queryByRole('button', { name: /Retry/i })).not.toBeInTheDocument();
  });

  it('AC-08: 500 error renders "Something Went Wrong" heading', () => {
    mockLeadQueryState.error = { message: 'Server error', data: { code: 'INTERNAL_SERVER_ERROR' } };
    mockLeadQueryState.data = null as unknown as typeof mockLeadQueryState.data;
    render(<Lead360Page />);
    expect(screen.getByRole('heading', { name: /Something Went Wrong/i })).toBeInTheDocument();
  });

  it('AC-08: 500 error shows retry button', () => {
    mockLeadQueryState.error = { message: 'Server error', data: { code: 'INTERNAL_SERVER_ERROR' } };
    mockLeadQueryState.data = null as unknown as typeof mockLeadQueryState.data;
    render(<Lead360Page />);
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument();
  });

  it('AC-09: isLoading=true renders loading skeleton, not error', () => {
    mockLeadQueryState.isLoading = true;
    mockLeadQueryState.data = null as unknown as typeof mockLeadQueryState.data;
    render(<Lead360Page />);
    // Loading skeleton renders — no error heading should appear
    expect(screen.queryByRole('heading', { name: /Lead Not Found/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: /Something Went Wrong/i })
    ).not.toBeInTheDocument();
  });
});

// ─── IFC-247: Activity Feed Toggle ────────────────────────────────────────

describe('LeadDetailPage - Activity Feed Toggle (IFC-247)', () => {
  const makeActivities = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `act-${i + 1}`,
      type: 'NOTE' as const,
      title: `Activity ${i + 1}`,
      description: `Description ${i + 1}`,
      timestamp: '2026-03-10T00:00:00.000Z',
      userName: 'Test User',
      metadata: {} as Record<string, unknown>,
      sentiment: null,
    }));

  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.aiInsights = [];
  });
  afterEach(() => {
    mockAddNoteState.isPending = false;
    mockLogActivityState.isPending = false;
    mockLeadQueryState.data.activities = [];
  });

  it('AC-10: renders Load more button when activities exceed visibleCount of 5', () => {
    mockLeadQueryState.data.activities = makeActivities(6);
    render(<Lead360Page />);
    // REQUIRED: switch to Activity tab before asserting on Load more button.
    // Tab accessible name includes count badge: "Activity 6" — use /^Activity/i
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    expect(screen.getByRole('button', { name: /Load more activities/i })).toBeInTheDocument();
  });

  it('AC-11: does not render Load more button when activities count is 4', () => {
    mockLeadQueryState.data.activities = makeActivities(4);
    render(<Lead360Page />);
    // Tab accessible name: "Activity 4" — use /^Activity/i
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    expect(screen.queryByRole('button', { name: /Load more activities/i })).not.toBeInTheDocument();
  });

  it('Load more button text shows remaining activity count', () => {
    mockLeadQueryState.data.activities = makeActivities(8);
    render(<Lead360Page />);
    // Tab accessible name: "Activity 8" — use /^Activity/i
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    // visibleCount starts at 5; 8 - 5 = 3 remaining
    expect(screen.getByRole('button', { name: /3 remaining/i })).toBeInTheDocument();
  });

  it('clicking Load more button renders additional activities', () => {
    mockLeadQueryState.data.activities = makeActivities(7);
    render(<Lead360Page />);
    // Tab accessible name: "Activity 7" — use /^Activity/i
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    const loadMoreBtn = screen.getByRole('button', { name: /Load more activities/i });
    fireEvent.click(loadMoreBtn);
    // After clicking load more (visibleCount goes from 5 → 10), all 7 are visible
    // so the load more button should disappear
    expect(screen.queryByRole('button', { name: /Load more activities/i })).not.toBeInTheDocument();
  });
});

// ─── MVP-006: the activity cards fit a phone screen ──────────────────────────

describe('LeadDetailPage - activity card on a phone (MVP-006)', () => {
  // The first card of the Greenleaf lead carries an email address and a ledger id in its
  // description. Without min-w-0 the text column kept that width and pushed the expand button
  // 9 px past a 390 px screen, so the whole page scrolled sideways.
  // Long and unbroken, like a pasted address with no spaces (not a record id: those are stripped, #42).
  const LONG =
    'hello@greenleafgardens.example.invalid-and-a-very-long-unbroken-tail-of-text-without-spaces';

  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.aiInsights = [];
    mockLeadQueryState.data.activities = [
      {
        id: 'act-long',
        type: 'EMAIL' as const,
        title: 'Price follow-up sent',
        description: LONG,
        timestamp: '2026-11-06T00:00:00.000Z',
        userName: 'Test User',
        metadata: {} as Record<string, unknown>,
        sentiment: null,
      },
    ];
  });
  afterEach(() => {
    mockLeadQueryState.data.activities = [];
  });

  it('lets the text column shrink and wrap a long unbroken string', () => {
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));

    const column = screen.getByText(LONG).parentElement as HTMLElement;
    expect(column.className).toContain('min-w-0');
    expect(column.className).toContain('break-words');
  });

  it('keeps the expand button its own size instead of squeezing it', () => {
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));

    const column = screen.getByText(LONG).parentElement as HTMLElement;
    const expand = column.nextElementSibling as HTMLElement;
    expect(expand.tagName).toBe('BUTTON');
    expect(expand.className).toContain('shrink-0');
  });
});

// ---------------------------------------------------------------------------
// Floating-promise handling: cache refreshes are returned from onSuccess and
// failures are reported rather than left unhandled.
// ---------------------------------------------------------------------------
describe('Lead360Page — cache refresh promises', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    lane.user = { id: 'user-1', email: 'user@example.com' };
    lane.revalidateLeadCaches.mockReset().mockResolvedValue(undefined);
    lane.revalidateLeadConversionCaches.mockReset().mockResolvedValue(undefined);
    lane.pushRecentLeadView.mockReset();
    mockLeadGetByIdInvalidate.mockReset();
    mockActivityFeedUnifiedInvalidate.mockReset();
    mockActivityFeedEntityInvalidate.mockReset();
  });

  const deferred = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };

  it.each(['addNote', 'logActivity'])(
    '%s onSuccess returns the invalidations so the mutation waits for the refetch',
    async (key) => {
      render(<Lead360Page />);
      const gate = deferred();
      mockLeadGetByIdInvalidate.mockReturnValueOnce(gate.promise);
      const returned = lane.mutationOpts[key].onSuccess!();
      let settled = false;
      Promise.resolve(returned).then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      gate.release();
      await returned;
      expect(settled).toBe(true);
      expect(mockActivityFeedUnifiedInvalidate).toHaveBeenCalled();
      expect(mockActivityFeedEntityInvalidate).toHaveBeenCalled();
    }
  );

  it('archive onSuccess toasts first, then returns revalidation + invalidation', async () => {
    render(<Lead360Page />);
    const returned = lane.mutationOpts.archive.onSuccess!();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Lead archived' }));
    await returned;
    expect(lane.revalidateLeadCaches).toHaveBeenCalledWith('user-1');
    expect(mockLeadGetByIdInvalidate).toHaveBeenCalledWith({ id: 'lead-1' });
  });

  it('archive onSuccess skips revalidation without a user', async () => {
    lane.user = null;
    render(<Lead360Page />);
    await lane.mutationOpts.archive.onSuccess!();
    expect(lane.revalidateLeadCaches).not.toHaveBeenCalled();
    expect(mockLeadGetByIdInvalidate).toHaveBeenCalled();
  });

  it('score onSuccess toasts, and onSettled returns revalidation + invalidation', async () => {
    render(<Lead360Page />);
    lane.mutationOpts.score.onSuccess!();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'AI analysis complete' }));
    await lane.mutationOpts.score.onSettled!();
    expect(lane.revalidateLeadCaches).toHaveBeenCalledWith('user-1');
    expect(mockLeadGetByIdInvalidate).toHaveBeenCalledWith({ id: 'lead-1' });
  });

  it('a failed scoring also refetches the lead, which is now marked FAILED (#1218)', async () => {
    render(<Lead360Page />);
    lane.mutationOpts.score.onError!({ message: 'AI scoring gave no usable score' });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'AI analysis failed' }));
    await lane.mutationOpts.score.onSettled!();
    expect(lane.revalidateLeadCaches).toHaveBeenCalledWith('user-1');
    expect(mockLeadGetByIdInvalidate).toHaveBeenCalledWith({ id: 'lead-1' });
  });

  it('score onSettled skips revalidation without a user', async () => {
    lane.user = null;
    render(<Lead360Page />);
    await lane.mutationOpts.score.onSettled!();
    expect(lane.revalidateLeadCaches).not.toHaveBeenCalled();
    expect(mockLeadGetByIdInvalidate).toHaveBeenCalled();
  });

  it('logs a failed cache revalidation without failing the mutation', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('revalidate down');
    lane.revalidateLeadCaches.mockRejectedValue(failure);
    lane.revalidateLeadConversionCaches.mockRejectedValue(failure);
    render(<Lead360Page />);
    await lane.mutationOpts.archive.onSuccess!();
    await lane.mutationOpts.score.onSettled!();
    lane.mutationOpts.delete.onSuccess!();
    lane.mutationOpts.convert.onSuccess!({ contactId: 'c-1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(consoleError).toHaveBeenCalledTimes(4);
    expect(consoleError).toHaveBeenCalledWith('Failed to revalidate lead caches:', failure);
    expect(mockPush).toHaveBeenCalledWith('/leads');
    expect(mockPush).toHaveBeenCalledWith('/contacts/c-1');
    consoleError.mockRestore();
  });

  it('records the recently viewed lead', async () => {
    render(<Lead360Page />);
    await vi.waitFor(() => expect(lane.pushRecentLeadView).toHaveBeenCalledWith('lead-1'));
  });

  it('logs when recording the recently viewed lead fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('storage full');
    lane.pushRecentLeadView.mockImplementation(() => {
      throw failure;
    });
    render(<Lead360Page />);
    await vi.waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith('Failed to record recently viewed lead:', failure)
    );
    consoleError.mockRestore();
  });
});

describe('LeadDetailPage - display name fallback (UI-016)', () => {
  const original = {
    firstName: mockLeadQueryState.data.firstName,
    lastName: mockLeadQueryState.data.lastName,
    company: mockLeadQueryState.data.company,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    mockLeadQueryState.data.aiInsights = [];
  });

  afterEach(() => {
    Object.assign(mockLeadQueryState.data, original);
  });

  function setName(parts: {
    firstName: string | null;
    lastName: string | null;
    company: string | null;
  }) {
    Object.assign(mockLeadQueryState.data, parts);
  }

  it('titles a lead without a person name by its company, in the heading and every prompt', () => {
    setName({ firstName: null, lastName: null, company: 'Acme Corp' });
    render(<Lead360Page />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Acme Corp');
    expect(screen.getByText(/permanently delete Acme Corp\?/)).toBeInTheDocument();
    expect(screen.getByText(/archive Acme Corp\?/)).toBeInTheDocument();
    // The header's "Convert to deal" opens the dialog on the deal form (MVP-003).
    expect(screen.getByText(/Convert Acme Corp to a contact and open a deal/)).toBeInTheDocument();
  });

  it('falls back to the email when the lead has no name and no company', () => {
    setName({ firstName: null, lastName: null, company: null });
    render(<Lead360Page />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('john@example.com');
    expect(screen.getByText(/permanently delete john@example\.com\?/)).toBeInTheDocument();
    expect(screen.queryByText(/permanently delete\s+\?/)).not.toBeInTheDocument();
  });

  it('keeps the person name when there is one', () => {
    render(<Lead360Page />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('John Doe');
  });

  describe('phone header (MVP-003)', () => {
    it('shows the lead name as the visible page title on a phone, on one line', () => {
      render(<Lead360Page />);
      const title = screen.getByRole('heading', { level: 1 });
      expect(title).toHaveTextContent('John Doe');
      // Not screen-reader only: a phone shows the name (it was blank there, MVP-012).
      expect(title).not.toHaveClass('sr-only');
      expect(title).toHaveClass('truncate');
    });

    it('labels the actions "Convert to deal" and "Log call"', () => {
      render(<Lead360Page />);
      expect(screen.getByRole('button', { name: 'Convert to deal' })).toHaveTextContent(
        'Convert to deal'
      );
      expect(
        screen.getAllByRole('button', { name: /^call Log call$|^Log call$/ }).length
      ).toBeGreaterThan(0);
    });

    it('keeps only Log call and the three dots in the header on a phone', () => {
      render(<Lead360Page />);
      // Log call and More actions are not inside anything hidden below sm...
      for (const name of [/log call/i, /more actions/i]) {
        expect(screen.getByRole('button', { name }).closest('.hidden')).toBeNull();
      }
      // ...while Qualify, Convert to deal and Edit sit in a wrapper that is hidden below sm.
      for (const name of [/qualify lead/i, 'Convert to deal', 'Edit lead']) {
        const wrapper = screen.getByRole('button', { name }).closest('.hidden');
        expect(wrapper).not.toBeNull();
        expect(wrapper).toHaveClass('sm:contents');
      }
    });

    it('moves Qualify, Convert to deal, Edit and the rest into the three-dots sheet', () => {
      render(<Lead360Page />);
      const labels = mockActionSheetActions.current.map((a) => a.label);
      expect(labels).toEqual(
        expect.arrayContaining(['Qualify', 'Convert to deal', 'Edit', 'Archive', 'Delete'])
      );
      // A NEW lead is not qualified yet: Convert is listed but disabled, with its reason.
      const convert = mockActionSheetActions.current.find((a) => a.label === 'Convert to deal') as
        | { disabled?: boolean; hint?: string }
        | undefined;
      expect(convert?.disabled).toBe(true);
      expect(convert?.hint).toBe('Lead must be qualified before conversion.');
      // The sheet entries do what the header buttons do.
      mockActionSheetActions.current.find((a) => a.label === 'Edit')?.onClick();
      expect(mockPush).toHaveBeenCalledWith(expect.stringMatching(/^\/leads\/.+\/edit$/));
    });
  });

  it('gives the icon-only header actions accessible names', () => {
    render(<Lead360Page />);
    expect(screen.getByRole('button', { name: 'Edit lead' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Convert to deal' })).toBeInTheDocument();
  });
});

describe('LeadDetailPage - no stock photos (UI-018)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    mockLeadQueryState.data.aiInsights = [];
  });

  it('passes no image to the avatars of a lead and owner without photos', () => {
    render(<Lead360Page />);
    const avatars = screen.getAllByTestId('app-avatar');
    expect(avatars.length).toBeGreaterThan(0);
    for (const avatar of avatars) {
      expect(avatar.getAttribute('data-src')).toBe('');
    }
  });
});

describe('LeadDetailPage - honest score and analysis (UI-022/023/024)', () => {
  const analysis = {
    engagementScore: 85,
    conversionProbability: 72,
    estimatedValue: 50000,
    churnRisk: 'LOW',
    sentiment: 'Positive',
    sentimentTrend: 'up',
    lastEngagementDays: 3,
    nextBestAction: 'Schedule follow-up',
    recommendations: ['Send proposal'],
    icpMatch: 'Strong',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    mockLeadQueryState.data.activities = [];
    mockLeadQueryState.data.aiInsights = [];
  });

  afterEach(() => {
    mockLeadQueryState.data.aiInsights = [];
    delete (mockLeadQueryState.data as { scoringStatus?: string }).scoringStatus;
  });

  function setScored() {
    (mockLeadQueryState.data as { scoringStatus?: string }).scoringStatus = 'SCORED';
  }

  it('shows no invented next steps or recommendations when the analysis has not run', () => {
    render(<Lead360Page />);
    expect(screen.queryByText('Schedule Discovery Call')).not.toBeInTheDocument();
    expect(screen.queryByText('Send Follow-up Email')).not.toBeInTheDocument();
    expect(screen.queryByText('Recommended Next Steps')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));
    expect(screen.queryByText('AI Recommendations')).not.toBeInTheDocument();
    expect(screen.queryByText('No AI recommendations available yet')).not.toBeInTheDocument();
  });

  it('does not render the empty Similar Leads card', () => {
    render(<Lead360Page />);
    expect(screen.queryByText('Similar Leads')).not.toBeInTheDocument();
  });

  it('shows a real score in the sidebar and the AI tab even before the analysis runs', () => {
    setScored();
    render(<Lead360Page />);
    expect(screen.getByTestId('sidebar-lead-score')).toHaveTextContent('75/100');
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));
    expect(screen.getByTestId('lead-score-value')).toHaveTextContent('75/100');
  });

  it('says "Not scored" in the sidebar for a lead that was never scored', () => {
    render(<Lead360Page />);
    expect(screen.getByTestId('sidebar-lead-score')).toHaveTextContent('Not scored');
  });

  it('lists the analysis next steps as text, not as buttons without a handler', () => {
    setScored();
    mockLeadQueryState.data.aiInsights = [analysis] as never;
    render(<Lead360Page />);
    const steps = screen.getByTestId('sidebar-next-steps');
    expect(steps).toHaveTextContent('Schedule follow-up');
    expect(steps).toHaveTextContent('Send proposal');
    expect(steps.querySelector('button')).toBeNull();
  });

  it('keeps the icon of a next step at full size beside a sentence that wraps', () => {
    setScored();
    mockLeadQueryState.data.aiInsights = [analysis] as never;
    render(<Lead360Page />);
    const icons = screen
      .getByTestId('sidebar-next-steps')
      .querySelectorAll('li .material-symbols-outlined');
    expect(icons.length).toBeGreaterThan(0);
    icons.forEach((icon) => expect(icon).toHaveClass('shrink-0'));
  });

  it('takes the type of the next step from the code, not from its words', () => {
    setScored();
    const nextBestAction = 'Send a follow-up email: Recap the discovery call';
    mockLeadQueryState.data.aiInsights = [
      { ...analysis, nextBestAction, nextStepCode: 'RE_ENGAGE' },
    ] as never;
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));
    const card = screen.getByTestId('next-step-card');
    expect(card).toHaveAttribute('data-type', 'EMAIL');
    expect(card).toHaveAttribute('title', nextBestAction);
  });

  it('keeps the lead score rather than substituting the engagement score', () => {
    mockLeadQueryState.data.aiInsights = [analysis] as never;
    render(<Lead360Page />);
    expect(screen.getByTestId('sidebar-lead-score')).toHaveTextContent('Not scored');
    expect(screen.getByTestId('sidebar-lead-score')).not.toHaveTextContent('85');
  });

  it('says so when an analysis made no recommendations', () => {
    setScored();
    mockLeadQueryState.data.aiInsights = [
      {
        ...analysis,
        nextBestAction: null,
        recommendations: [],
      },
    ] as never;
    render(<Lead360Page />);
    expect(screen.queryByTestId('sidebar-next-steps')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));
    expect(screen.getByText('This analysis made no recommendations.')).toBeInTheDocument();
  });

  it('shows no stored row as analysis for a lead the scoring job never ran on (#1286 review)', () => {
    // Opening a lead used to save a heuristic row; a never-scored lead's row is not shown.
    mockLeadQueryState.data.aiInsights = [analysis] as never;
    render(<Lead360Page />);
    expect(screen.queryByTestId('sidebar-next-steps')).not.toBeInTheDocument();
    expect(screen.getByText(/AI analysis not run yet/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));
    expect(screen.getByTestId('conversion-null-state')).toHaveTextContent('--');
    expect(screen.queryByText('Send proposal')).not.toBeInTheDocument();
  });
});

// ─── #1277 visual check: Lead IQ reads the stored insight ────────────────────

describe('LeadDetailPage - Lead IQ source (#1277 visual check)', () => {
  const data = () =>
    mockLeadQueryState.data as unknown as {
      score: number;
      scoringStatus?: string;
      aiInsights: unknown[];
    };

  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
  });

  afterEach(() => {
    data().aiInsights = [];
    data().score = 75;
    delete data().scoringStatus;
  });

  it('shows the stored analysis, not "not run", for an analyzed lead', () => {
    data().score = 28;
    data().scoringStatus = 'SCORED';
    data().aiInsights = [
      {
        id: 'insight-1',
        engagementScore: 28,
        conversionProbability: 22,
        estimatedValue: 0,
        churnRisk: 'MEDIUM',
        sentiment: 'NEUTRAL',
        sentimentTrend: 'stable',
        lastEngagementDays: 0,
        nextBestAction: 'Review lead',
        recommendations: ['Review lead'],
        icpMatch: 'Weak Match',
      },
    ];
    render(<Lead360Page />);

    expect(screen.queryByText(/AI analysis not run yet/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Not analyzed yet')).not.toBeInTheDocument();
    expect(screen.getByText('Weak Match')).toBeInTheDocument();
  });

  it('shows no placeholder values from the scoring job as findings (#1286 review)', () => {
    data().score = 28;
    data().scoringStatus = 'SCORED';
    data().aiInsights = [
      {
        id: 'insight-1',
        engagementScore: 28,
        conversionProbability: 22,
        estimatedValue: 0,
        churnRisk: 'MEDIUM',
        sentiment: 'NEUTRAL',
        sentimentTrend: 'stable',
        lastEngagementDays: 0,
        nextBestAction: 'Review lead',
        recommendations: ['Review lead'],
        icpMatch: 'Weak Match',
      },
    ];
    render(<Lead360Page />);

    // Activity tab: no "Sentiment is stable / Last engagement: 0 days ago" from constants.
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    expect(screen.queryByText(/Last engagement:/)).not.toBeInTheDocument();

    // AI tab: a 0 estimate is not shown as "£0".
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));
    expect(screen.getByTestId('deal-value-null-state')).toHaveTextContent('--');
    expect(screen.queryByText('£0')).not.toBeInTheDocument();
  });

  it("shows the lead's own value as the deal value, not the insight's derived one (#1286 review)", () => {
    data().scoringStatus = 'SCORED';
    (mockLeadQueryState.data as { estimatedValue?: number }).estimatedValue = 2_500_000;
    data().aiInsights = [
      {
        id: 'insight-2',
        engagementScore: 60,
        conversionProbability: 48,
        // What the scoring job writes for a £25k lead: pence multiplied by 100 again.
        estimatedValue: 250_000_000,
        churnRisk: 'LOW',
        sentiment: 'POSITIVE',
        sentimentTrend: null,
        lastEngagementDays: 0,
        nextBestAction: null,
        recommendations: [],
        icpMatch: 'Good Match',
      },
    ];
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));
    expect(screen.getByTestId('deal-value')).toHaveTextContent('£25k');
    delete (mockLeadQueryState.data as { estimatedValue?: number }).estimatedValue;
  });

  it('shows "--", not a score-derived estimate, when the lead has no value', () => {
    data().scoringStatus = 'SCORED';
    data().aiInsights = [
      {
        id: 'insight-3',
        engagementScore: 28,
        conversionProbability: 22,
        // score 28 x 100_000: invented by the scoring job when the lead has no value.
        estimatedValue: 2_800_000,
        churnRisk: 'MEDIUM',
        sentiment: 'NEUTRAL',
        sentimentTrend: null,
        lastEngagementDays: 0,
        nextBestAction: null,
        recommendations: [],
        icpMatch: 'Weak Match',
      },
    ];
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));
    expect(screen.getByTestId('deal-value-null-state')).toHaveTextContent('--');
    expect(screen.queryByText('£28k')).not.toBeInTheDocument();
  });

  it('says the analysis has not run only when there is no insight', () => {
    data().score = 28;
    data().scoringStatus = 'SCORED';
    data().aiInsights = [];
    render(<Lead360Page />);

    expect(screen.getByText(/AI analysis not run yet/i)).toBeInTheDocument();
  });
});

describe('LeadDetailPage - Lead IQ card (#1277)', () => {
  it('has no BETA badge', () => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    render(<Lead360Page />);
    expect(screen.getByText('Lead IQ')).toBeInTheDocument();
    expect(screen.queryByText('BETA')).not.toBeInTheDocument();
  });
});

describe('LeadDetailPage - object-shaped recommendations (#1277 review)', () => {
  afterEach(() => {
    (mockLeadQueryState.data as unknown as { aiInsights: unknown[] }).aiInsights = [];
    delete (mockLeadQueryState.data as { scoringStatus?: string }).scoringStatus;
  });

  it('renders the AI tab, with the texts, when recommendations are stored as an object', () => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    (mockLeadQueryState.data as { scoringStatus?: string }).scoringStatus = 'SCORED';
    (mockLeadQueryState.data as unknown as { aiInsights: unknown[] }).aiInsights = [
      {
        id: 'insight-1',
        engagementScore: 60,
        conversionProbability: 48,
        estimatedValue: 0,
        churnRisk: 'LOW',
        sentiment: 'POSITIVE',
        sentimentTrend: 'stable',
        lastEngagementDays: 2,
        nextBestAction: null,
        recommendations: {
          texts: ['Follow up this week'],
          emotions: ['joy'],
          keyPhrases: ['pricing'],
          primaryEmotion: 'joy',
        },
        icpMatch: 'Good Match',
      },
    ];
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /AI Insights/i }));

    expect(screen.getAllByText('Follow up this week').length).toBeGreaterThan(0);
  });
});

// ─── #1277 dead controls: every control does something real, or is not shown ──

describe('LeadDetailPage - dead controls (#1277)', () => {
  // Read fresh each time: earlier suites replace mockLeadQueryState.data.
  const data = () =>
    mockLeadQueryState.data as unknown as {
      email: string | null;
      activities: unknown[];
      files: unknown[];
      location?: string;
    };

  const emailActivity = {
    id: 'act-email-1',
    type: 'EMAIL',
    title: 'Proposal sent',
    description: '',
    timestamp: '2026-03-02T10:00:00.000Z',
    userName: 'Alex Owner',
    metadata: { subject: 'Your proposal', opened: true, openCount: 2 },
    sentiment: null,
  };

  const callActivity = (recordingUrl: string) => ({
    id: 'act-call-1',
    type: 'CALL',
    title: 'Discovery call',
    description: '',
    timestamp: '2026-03-02T11:00:00.000Z',
    userName: 'Alex Owner',
    metadata: { outcome: 'connected', duration: '12m', recordingUrl },
    sentiment: null,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockLeadQueryState.error = null;
    mockLeadQueryState.isLoading = false;
    data().email = 'john@example.com';
    data().activities = [];
    data().files = [];
    delete data().location;
  });

  afterEach(() => {
    data().email = 'john@example.com';
    data().activities = [];
    data().files = [];
    delete data().location;
  });

  it('Open Rate reads "—" without tracked sends, and Touchpoints leaves out score changes (#1288)', () => {
    data().activities = [
      // A synced outreach email: no open tracking.
      { ...emailActivity, id: 'act-sync-1', metadata: { subject: 'Outreach email sent' } },
      {
        id: 'act-score-1',
        type: 'SCORE_UPDATE',
        title: 'Lead Scored by AI',
        description: '',
        timestamp: '2026-03-02T12:00:00.000Z',
        userName: 'AI Scoring Agent',
        metadata: { previousScore: 32, newScore: 28 },
        sentiment: null,
      },
      callActivity('https://calls.example.invalid/rec-1.mp3'),
    ];
    render(<Lead360Page />);
    expect(screen.getByTestId('lead-open-rate')).toHaveTextContent('—');
    expect(screen.getByText('Touchpoints').previousElementSibling).toHaveTextContent('2');
  });

  it('Open Rate reads 0% when tracked emails went unopened (#1288)', () => {
    data().activities = [
      { ...emailActivity, metadata: { subject: 'Your proposal', opened: false, openCount: 0 } },
    ];
    render(<Lead360Page />);
    expect(screen.getByTestId('lead-open-rate')).toHaveTextContent('0%');
  });

  it('Open Rate reads the CRM email records for the lead, not only the activity metadata', () => {
    // No activity carries open data, but the lead has 4 tracked sends to its address, 3 opened.
    data().activities = [
      { ...emailActivity, id: 'act-sync-2', metadata: { subject: 'Outreach email sent' } },
    ];
    mockEmailEngagement.current = { sent: 4, opened: 3 };
    try {
      render(<Lead360Page />);
      expect(screen.getByTestId('lead-open-rate')).toHaveTextContent('75%');
    } finally {
      mockEmailEngagement.current = undefined;
    }
  });

  it('Open Rate never counts the same mail twice when the activity and the record both have it', () => {
    data().activities = [
      { ...emailActivity, metadata: { subject: 'Your proposal', opened: true, openCount: 1 } },
    ];
    mockEmailEngagement.current = { sent: 1, opened: 1 };
    try {
      render(<Lead360Page />);
      expect(screen.getByTestId('lead-open-rate')).toHaveTextContent('100%');
    } finally {
      mockEmailEngagement.current = undefined;
    }
  });

  it('the tab strip wraps on a phone instead of scrolling sideways (#16)', () => {
    render(<Lead360Page />);
    const strip = screen.getByRole('button', { name: /^Overview/i }).parentElement!;
    expect(strip).toHaveClass('flex-wrap', 'sm:flex-nowrap', 'sm:overflow-x-auto');
    // Below sm the strip is not a scroll container.
    expect(strip.className.split(/\s+/)).not.toContain('overflow-x-auto');
    // Every tab is still there and keeps its name.
    for (const name of [/^Overview/i, /^Activity/i, /^Tasks/i, /^Notes/i, /^Emails/i, /^Files/i]) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
  });

  it('does not show the sync machine id in an activity entry (#42)', () => {
    data().activities = [
      {
        id: 'act-coa-1',
        type: 'NOTE',
        title: 'Reply logged',
        description: 'Offer sent by email. COA ledger row cmw5j72u40001p5ug01kf3vot.',
        timestamp: '2026-03-02T12:00:00.000Z',
        userName: 'Owner',
        metadata: {},
        sentiment: null,
      },
    ];
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    expect(screen.getByText('Offer sent by email.')).toBeInTheDocument();
    expect(screen.queryByText(/cmw5j72u40001p5ug01kf3vot/)).toBeNull();
    expect(screen.queryByText(/COA ledger row/)).toBeNull();
  });

  it('searches the text a person reads, not the sync id that is hidden (#42)', () => {
    data().activities = [
      {
        id: 'act-coa-2',
        type: 'NOTE',
        title: 'Reply logged',
        description: 'Offer sent by email. COA ledger row cmw5j72u40001p5ug01kf3vot.',
        timestamp: '2026-03-02T12:00:00.000Z',
        userName: 'Owner',
        metadata: {},
        sentiment: null,
      },
    ];
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    fireEvent.change(screen.getByPlaceholderText(/search activities/i), {
      target: { value: 'cmw5j72u' },
    });
    expect(screen.queryByText('Offer sent by email.')).toBeNull();
  });

  describe('activity feed (MVP-005)', () => {
    const syncNote = {
      id: 'act-sync-note',
      type: 'NOTE',
      title: 'COA stage moved to Proposal',
      description: '',
      timestamp: '2026-03-03T09:00:00.000Z',
      userName: 'System (COA sync)',
      metadata: { source: 'coa-pipeline-sync' },
      sentiment: null,
    };
    const scored = {
      id: 'act-score-2',
      type: 'SCORE_UPDATE',
      title: 'Lead Scored by AI',
      description: '',
      timestamp: '2026-03-03T10:00:00.000Z',
      userName: 'AI Scoring Agent',
      metadata: { previousScore: 30, newScore: 40 },
      sentiment: null,
    };
    const openActivity = () =>
      fireEvent.click(screen.getAllByRole('button', { name: /^Activity/i })[0]);

    afterEach(() => {
      mockWorkspaceUsers = [{ id: 'u1' }, { id: 'u2' }];
    });

    it('offers only All, Emails, Calls, Notes and Meetings filters', () => {
      render(<Lead360Page />);
      openActivity();
      for (const label of ['All', 'Emails', 'Calls', 'Notes', 'Meetings']) {
        expect(
          screen.getAllByRole('button', { name: new RegExp(`${label}$`) }).length
        ).toBeGreaterThan(0);
      }
      expect(screen.queryByRole('button', { name: /Web Forms$/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Scores$/ })).not.toBeInTheDocument();
    });

    it('folds sync and score entries into one System updates line', () => {
      data().activities = [emailActivity, syncNote, scored];
      render(<Lead360Page />);
      openActivity();

      expect(screen.getByText('Proposal sent')).toBeInTheDocument();
      const group = screen.getByRole('button', { name: /System updates \(2\)/ });
      expect(group).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByText('COA stage moved to Proposal')).not.toBeInTheDocument();

      fireEvent.click(group);
      expect(screen.getByText('COA stage moved to Proposal')).toBeInTheDocument();
    });

    describe('score rows and actions (UI-021)', () => {
      const expandSystemRow = () => {
        render(<Lead360Page />);
        openActivity();
        fireEvent.click(screen.getByRole('button', { name: /System updates \(1\)/ }));
        fireEvent.click(screen.getByRole('button', { name: 'expand_more' }));
      };

      it('reads the previous score the scoring API writes, not an empty "from"', () => {
        data().activities = [scored];
        expandSystemRow();

        const row = screen.getByTestId('score-change');
        expect(row).toHaveTextContent('Score changed from');
        expect(row).toHaveTextContent('30');
        expect(row).toHaveTextContent('40');
      });

      it('says "First score" for a lead\'s first real score', () => {
        data().activities = [
          { ...scored, metadata: { previousScore: 0, newScore: 38, firstScore: true } },
        ];
        expandSystemRow();

        const row = screen.getByTestId('score-change');
        expect(row).toHaveTextContent('First score');
        expect(row).not.toHaveTextContent('Score changed from');
        expect(row).toHaveTextContent('38');
      });

      it('reads the score the events-worker writes as `score`', () => {
        data().activities = [{ ...scored, metadata: { score: 52, previousScore: 38 } }];
        expandSystemRow();

        const row = screen.getByTestId('score-change');
        expect(row).toHaveTextContent('Score changed from');
        expect(row).toHaveTextContent('38');
        expect(row).toHaveTextContent('52');
      });

      it('shows no score row for a failed scoring, which has no new score', () => {
        data().activities = [
          {
            ...scored,
            title: 'AI scoring failed',
            metadata: { scoringStatus: 'FAILED', errorClass: 'PersistenceError' },
          },
        ];
        expandSystemRow();

        expect(screen.queryByTestId('score-change')).not.toBeInTheDocument();
      });

      it('offers no reply, react, note or share on a system record', () => {
        data().activities = [scored];
        expandSystemRow();

        expect(screen.queryByText('Activity Feed Item Actions')).not.toBeInTheDocument();
      });

      it("still offers them on a person's own activity", () => {
        data().activities = [emailActivity];
        render(<Lead360Page />);
        openActivity();
        fireEvent.click(screen.getByRole('button', { name: 'expand_more' }));

        expect(screen.getByText('Activity Feed Item Actions')).toBeInTheDocument();
      });
    });

    it('shows the people filter only when the workspace has more than one person', () => {
      render(<Lead360Page />);
      openActivity();
      expect(screen.getByRole('combobox', { name: 'Filter by person' })).toBeInTheDocument();
    });

    it('hides the people filter for a one-person workspace', () => {
      mockWorkspaceUsers = [{ id: 'u1' }];
      render(<Lead360Page />);
      openActivity();
      expect(screen.queryByRole('combobox', { name: 'Filter by person' })).not.toBeInTheDocument();
    });
  });

  it('offers no Compose when the lead has no email address', () => {
    data().email = null;
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Emails/i }));
    expect(screen.queryByRole('link', { name: 'Compose' })).not.toBeInTheDocument();
  });

  it('Open shows the email in the timeline, expanded, without changing the URL', () => {
    data().activities = [emailActivity];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Emails/i }));

    fireEvent.click(
      screen.getByRole('button', { name: 'Open "Your proposal" in the activity timeline' })
    );

    // The Activity tab is showing the email with its rich preview expanded.
    expect(screen.getByText('Proposal sent')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'expand_more' }).querySelector('span')).toHaveClass(
      'rotate-180'
    );
    expect(scrollIntoView).toHaveBeenCalled();
    // No navigation: the deep-link param never enters the URL.
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
    raf.mockRestore();
  });

  it('a second Open scrolls again and the user can still change tab', () => {
    data().activities = [emailActivity];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<Lead360Page />);
    const openEmail = () => {
      fireEvent.click(screen.getByRole('button', { name: /^Emails/i }));
      fireEvent.click(
        screen.getByRole('button', { name: 'Open "Your proposal" in the activity timeline' })
      );
    };

    openEmail();
    openEmail();
    expect(scrollIntoView).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: /^Files/i }));
    expect(screen.queryByText('Proposal sent')).not.toBeInTheDocument();
    raf.mockRestore();
  });

  it('Files has no Upload, and offers Download only for files with a stored address', () => {
    data().files = [
      {
        id: 'f1',
        name: 'brief.pdf',
        size: '1 MB',
        uploadedAt: '2026-03-01T00:00:00.000Z',
        url: 'https://files.example.invalid/brief.pdf',
      },
      {
        id: 'f2',
        name: 'notes.txt',
        size: '2 KB',
        uploadedAt: '2026-03-01T00:00:00.000Z',
        url: null,
      },
      {
        id: 'f3',
        name: 'bad.html',
        size: '2 KB',
        uploadedAt: '2026-03-01T00:00:00.000Z',
        url: 'javascript:alert(1)',
      },
    ];
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Files/i }));

    expect(screen.queryByText('Upload')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download brief.pdf' })).toHaveAttribute(
      'href',
      'https://files.example.invalid/brief.pdf'
    );
    expect(screen.queryByRole('link', { name: 'Download notes.txt' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download bad.html' })).not.toBeInTheDocument();
  });

  it('Play Recording opens the stored recording', () => {
    data().activities = [callActivity('https://calls.example.invalid/rec-1.mp3')];
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    fireEvent.click(screen.getByRole('button', { name: 'expand_more' }));
    const link = screen.getByRole('link', { name: /Play Recording/i });
    expect(link).toHaveAttribute('href', 'https://calls.example.invalid/rec-1.mp3');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('shows no Play Recording for an unsafe recording address', () => {
    data().activities = [callActivity('javascript:alert(1)')];
    render(<Lead360Page />);
    fireEvent.click(screen.getByRole('button', { name: /^Activity/i }));
    fireEvent.click(screen.getByRole('button', { name: 'expand_more' }));
    expect(screen.getByText('Discovery call')).toBeInTheDocument();
    expect(screen.queryByText(/Play Recording/i)).not.toBeInTheDocument();
  });

  it('View Map is disabled without a location and opens Google Maps with one (UI-026)', () => {
    const withLocation = data();
    const { unmount } = render(<Lead360Page />);
    expect(screen.getByRole('button', { name: 'View Map' })).toBeDisabled();
    unmount();

    withLocation.location = '10 Downing Street, London';
    render(<Lead360Page />);
    // A real link (an anchor works on every phone browser), to Google Maps for that address.
    const link = screen.getByRole('link', { name: 'View Map' });
    expect(link).toHaveAttribute(
      'href',
      'https://www.google.com/maps/search/?api=1&query=10%20Downing%20Street%2C%20London'
    );
    expect(link).toHaveAttribute('target', '_blank');
    delete withLocation.location;
  });
});

vi.mock('@/lib/format/useTenantCurrency', () => ({ useTenantCurrency: () => 'GBP' }));
