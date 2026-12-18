/**
 * @vitest-environment jsdom
 */

import * as React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

const mockPush = vi.fn();
const mockReplace = vi.fn();

// IFC-280 — mutation + toast spies for the wired action buttons.
const mockMoveStage = vi.fn();
const mockUpdate = vi.fn();
const mockDeleteAsync = vi.fn().mockResolvedValue({ success: true, id: 'deal-123' });
const mockInvalidate = vi.fn();
const mockListInvalidate = vi.fn();
const mockFeedInvalidate = vi.fn();
const mockUnifiedFeedInvalidate = vi.fn();
const mockToast = vi.fn();
type CapturedMutationConfig = {
  onSuccess?: (...args: unknown[]) => unknown;
  onError?: (...args: unknown[]) => void;
};
let capturedMoveStageConfig: CapturedMutationConfig = {};
let capturedUpdateConfig: CapturedMutationConfig = {};
let capturedDeleteConfig: CapturedMutationConfig = {};
// PG-074: clone, archive and unarchive replace the old "Coming soon" toasts.
const mockClone = vi.fn();
const mockArchive = vi.fn();
const mockUnarchive = vi.fn();
let capturedCloneConfig: CapturedMutationConfig = {};
let capturedArchiveConfig: CapturedMutationConfig = {};
let capturedUnarchiveConfig: CapturedMutationConfig = {};
const mutationPending = {
  moveStage: false,
  update: false,
  delete: false,
  clone: false,
  archive: false,
  unarchive: false,
};

const mockOpportunityQueryState = {
  data: {
    id: 'deal-123',
    name: 'Test Deal Wire',
    value: 98000,
    currency: 'GBP',
    stage: 'NEGOTIATION' as string,
    probability: 75,
    expectedCloseDate: '2026-04-15',
    description: 'A real wired deal',
    accountId: 'acc-1',
    contactId: 'contact-1',
    ownerId: 'owner-1',
    tenantId: 'tenant-1',
    weightedValue: 73500,
    isClosed: false,
    isWon: false,
    isLost: false,
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-10T00:00:00.000Z',
    owner: { id: 'owner-1', name: 'Alice Manager', email: 'alice@test.com' } as {
      id: string;
      name: string | null;
      email: string;
    } | null,
    account: { id: 'acc-1', name: 'Wire Corp', website: 'https://wire.test' } as {
      id: string;
      name: string;
      website: string | null;
    } | null,
    contact: {
      id: 'contact-1',
      firstName: 'Bob',
      lastName: 'Tester',
      title: 'CTO',
      email: 'bob@test.com',
    } as {
      id: string;
      firstName: string;
      lastName: string;
      title: string | null;
      email: string;
    } | null,
  } as Record<string, unknown> | null,
  isLoading: false,
  error: null as { message?: string } | null,
};

const mockProductsQueryState = {
  data: {
    products: [
      {
        id: 'prod-1',
        name: 'Enterprise License',
        description: '100 Seats',
        totalPrice: 80000,
        quantity: 100,
        unitPrice: 800,
      },
    ],
    totalValue: '80000.00',
  } as Record<string, unknown> | null,
  isLoading: false,
};

let mockIsAuthenticated = true;
let mockAuthLoading = false;

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: Record<string, unknown>) => (
    <a href={href as string} {...props}>
      {children as React.ReactNode}
    </a>
  ),
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'deal-123' }),
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    back: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
}));

// Finding 6: Use only AuthContext import (matching page import and codebase convention)
vi.mock('@/lib/auth/AuthContext', () => ({
  useRequireAuth: () => ({
    isLoading: mockAuthLoading,
    isAuthenticated: mockIsAuthenticated,
    user: mockIsAuthenticated ? { id: 'user-1', email: 'user@test.com' } : null,
  }),
}));

vi.mock('@/components/deals/UndoConversion', () => ({ useConversionUndo: () => ({}) }));
vi.mock('@/lib/api', () => ({
  api: {
    opportunity: {
      getById: {
        useQuery: () => ({
          data: mockOpportunityQueryState.data,
          isLoading: mockOpportunityQueryState.isLoading,
          error: mockOpportunityQueryState.error,
        }),
      },
      getProducts: {
        useQuery: () => ({
          data: mockProductsQueryState.data,
          isLoading: mockProductsQueryState.isLoading,
        }),
      },
      // IFC-280 — capture each mutation's config so onSuccess/onError can be
      // exercised directly (mirrors deals/(list)/__tests__/page.test.tsx).
      moveStage: {
        useMutation: (config: CapturedMutationConfig) => {
          capturedMoveStageConfig = config;
          return { mutate: mockMoveStage, isPending: mutationPending.moveStage };
        },
      },
      update: {
        useMutation: (config: CapturedMutationConfig) => {
          capturedUpdateConfig = config;
          return { mutate: mockUpdate, isPending: mutationPending.update };
        },
      },
      delete: {
        useMutation: (config: CapturedMutationConfig) => {
          capturedDeleteConfig = config;
          return { mutateAsync: mockDeleteAsync, isPending: mutationPending.delete };
        },
      },
      clone: {
        useMutation: (config: CapturedMutationConfig) => {
          capturedCloneConfig = config;
          return { mutate: mockClone, isPending: mutationPending.clone };
        },
      },
      archive: {
        useMutation: (config: CapturedMutationConfig) => {
          capturedArchiveConfig = config;
          return { mutate: mockArchive, isPending: mutationPending.archive };
        },
      },
      unarchive: {
        useMutation: (config: CapturedMutationConfig) => {
          capturedUnarchiveConfig = config;
          return { mutate: mockUnarchive, isPending: mutationPending.unarchive };
        },
      },
    },
    useUtils: () => ({
      opportunity: {
        getById: { invalidate: mockInvalidate },
        list: { invalidate: mockListInvalidate },
      },
      activityFeed: {
        getEntityFeed: { invalidate: mockFeedInvalidate },
        getUnifiedFeed: { invalidate: mockUnifiedFeedInvalidate },
      },
    }),
  },
}));

vi.mock('@/providers/TimezoneProvider', () => ({
  useTimezoneContext: () => ({ timezone: 'UTC', setTimezone: vi.fn() }),
}));

vi.mock('@intelliflow/ui', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  Card: ({ children, className }: Record<string, unknown>) => (
    <div data-testid="card" className={className as string}>
      {children as React.ReactNode}
    </div>
  ),
  Button: ({ children, ...props }: Record<string, unknown>) => (
    <button {...(props as Record<string, string>)}>{children as React.ReactNode}</button>
  ),
  Skeleton: ({ className }: Record<string, unknown>) => (
    <div data-testid="skeleton" className={className as string} />
  ),
  EmptyState: ({ entity }: Record<string, unknown>) => (
    <p data-testid="empty-state">No {entity as string} yet</p>
  ),
  toast: (args: unknown) => mockToast(args),
  // ConfirmationDialog stub: Cancel rendered BEFORE Confirm to mirror the real
  // component's AlertDialogCancel-first DOM order (AC-A11Y-03).
  ConfirmationDialog: ({
    open,
    title,
    onConfirm,
    onOpenChange,
    isLoading,
  }: Record<string, unknown>) =>
    (open as boolean) ? (
      <div data-testid="confirm-dialog" role="alertdialog">
        <span data-testid="confirm-title">{title as string}</span>
        <button
          data-testid="confirm-cancel"
          onClick={() => (onOpenChange as (o: boolean) => void)(false)}
        >
          Cancel
        </button>
        <button
          data-testid="confirm-delete"
          disabled={isLoading as boolean}
          onClick={() => (onConfirm as () => void)()}
        >
          Delete
        </button>
      </div>
    ) : null,
  Dialog: ({ open, children }: Record<string, unknown>) =>
    (open as boolean) ? <div data-testid="edit-dialog">{children as React.ReactNode}</div> : null,
  DialogContent: ({ children }: Record<string, unknown>) => (
    <div>{children as React.ReactNode}</div>
  ),
  DialogHeader: ({ children }: Record<string, unknown>) => <div>{children as React.ReactNode}</div>,
  DialogTitle: ({ children }: Record<string, unknown>) => <h2>{children as React.ReactNode}</h2>,
}));

vi.mock('@/components/deals/LossReasonModal', () => ({
  LossReasonModal: ({ open, onConfirm, onCancel }: Record<string, unknown>) =>
    (open as boolean) ? (
      <div data-testid="loss-reason-modal">
        <button
          data-testid="confirm-loss"
          onClick={() => (onConfirm as (r: string) => void)('Lost on price after a long review')}
        >
          Confirm Loss
        </button>
        <button data-testid="cancel-loss" onClick={() => (onCancel as () => void)()}>
          Cancel
        </button>
      </div>
    ) : null,
}));

vi.mock('@/components/deals/DealForm', () => ({
  DealForm: ({ initialData, onSubmit, onCancel }: Record<string, unknown>) => (
    <div data-testid="deal-form">
      <span data-testid="deal-form-name">{(initialData as { name?: string })?.name}</span>
      <button
        data-testid="deal-form-submit"
        onClick={() =>
          (onSubmit as (d: unknown) => void)({
            ...(initialData as Record<string, unknown>),
            name: 'Edited Deal Name',
          })
        }
      >
        Save Changes
      </button>
      <button data-testid="deal-form-cancel" onClick={() => (onCancel as () => void)()}>
        Cancel
      </button>
    </div>
  ),
}));

// The page awaits `revalidateDealCaches(...)` in onSuccess. The default behaviour is
// supplied as the vi.fn implementation (not mockResolvedValue) so vi.clearAllMocks()
// cannot strip it; tests swap `revalidateControl.impl`, or use mockRejectedValueOnce,
// to simulate a rejecting server action.
const revalidateControl = { impl: (): Promise<void> => Promise.resolve() };
vi.mock('@/app/deals/actions', () => ({
  revalidateDealCaches: vi.fn(() => revalidateControl.impl()),
}));

type StubAction = {
  label: string;
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  loading?: boolean;
};

// Owner 23/11: the deal page uses the shared page hero.
vi.mock('@/components/shared/page-header', () => ({
  PageHeader: ({ title, description, actions, controls }: Record<string, unknown>) => (
    <div data-testid="entity-header">
      <span data-testid="entity-title">{title as string}</span>
      <span data-testid="page-description">{description as string}</span>
      {controls as React.ReactNode}
      {(actions as StubAction[])?.map((a) =>
        a.href ? (
          <a key={a.label} href={a.href} data-testid={`action-${a.label}`}>
            {a.label}
          </a>
        ) : (
          <button
            key={a.label}
            data-testid={`action-${a.label}`}
            disabled={a.disabled}
            data-loading={a.loading ? 'true' : 'false'}
            onClick={a.onClick}
          >
            {a.label}
          </button>
        )
      )}
    </div>
  ),
}));

vi.mock('@/components/shared', () => ({
  EntityHeader: ({ title, badges, actions }: Record<string, unknown>) => (
    <div data-testid="entity-header">
      <span data-testid="entity-title">{title as string}</span>
      {(badges as Array<{ label: string }>)?.map((b, i) => (
        <span key={i} data-testid="entity-badge">
          {b.label}
        </span>
      ))}
      {(actions as StubAction[])?.map((a) =>
        a.href ? (
          <a key={a.label} href={a.href} data-testid={`action-${a.label}`}>
            {a.label}
          </a>
        ) : (
          <button
            key={a.label}
            data-testid={`action-${a.label}`}
            disabled={a.disabled}
            data-loading={a.loading ? 'true' : 'false'}
            onClick={a.onClick}
          >
            {a.label}
          </button>
        )
      )}
    </div>
  ),
  AppAvatar: ({ name }: Record<string, unknown>) => (
    <div data-testid="app-avatar">{name as string}</div>
  ),
}));

vi.mock('@/components/shared/activity-feed', () => ({
  ActivityFeed: () => <div data-testid="activity-feed">Activity Feed</div>,
}));

vi.mock('@/components/shared/entity-action-sheet', () => ({
  EntityActionSheet: ({ extraActions }: Record<string, unknown>) => (
    <div data-testid="entity-action-sheet">
      {(extraActions as Array<{ label: string; onClick: () => void; disabled?: boolean }>)?.map(
        (a) => (
          <button
            key={a.label}
            data-testid={`extra-${a.label}`}
            disabled={a.disabled}
            onClick={() => a.onClick()}
          >
            {a.label}
          </button>
        )
      )}
    </div>
  ),
}));

vi.mock('@/components/shared/more-actions-button', () => ({
  MoreActionsButton: () => <button data-testid="more-actions">More</button>,
}));

vi.mock('@/components/home/PinButton', () => ({
  PinButton: () => <button data-testid="pin-button">Pin</button>,
}));

vi.mock('@/components/tasks/RelatedTasksCard', () => ({
  RelatedTasksCard: () => <div data-testid="related-tasks">Tasks</div>,
}));

// PG-074: the add-product dialog and the files card are their own components with their own tests.
vi.mock('@/components/deals/AddDealProductDialog', () => ({
  AddDealProductDialog: ({ open, dealId }: Record<string, unknown>) =>
    (open as boolean) ? <div data-testid="add-product-dialog">{dealId as string}</div> : null,
}));
vi.mock('@/components/deals/DealFilesCard', () => ({
  DealFilesCard: ({ dealId }: Record<string, unknown>) => (
    <div data-testid="deal-files-card">{dealId as string}</div>
  ),
}));

function resetMockData() {
  mockIsAuthenticated = true;
  mockAuthLoading = false;
  mockOpportunityQueryState.data = {
    id: 'deal-123',
    name: 'Test Deal Wire',
    value: 98000,
    currency: 'GBP',
    stage: 'NEGOTIATION',
    probability: 75,
    expectedCloseDate: '2026-04-15',
    description: 'A real wired deal',
    accountId: 'acc-1',
    contactId: 'contact-1',
    ownerId: 'owner-1',
    tenantId: 'tenant-1',
    weightedValue: 73500,
    isClosed: false,
    isWon: false,
    isLost: false,
    archivedAt: null,
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-10T00:00:00.000Z',
    owner: { id: 'owner-1', name: 'Alice Manager', email: 'alice@test.com' },
    account: { id: 'acc-1', name: 'Wire Corp', website: 'https://wire.test' },
    contact: {
      id: 'contact-1',
      firstName: 'Bob',
      lastName: 'Tester',
      title: 'CTO',
      email: 'bob@test.com',
    },
  };
  mockOpportunityQueryState.isLoading = false;
  mockOpportunityQueryState.error = null;
  mockProductsQueryState.data = {
    products: [
      {
        id: 'prod-1',
        name: 'Enterprise License',
        description: '100 Seats',
        totalPrice: 80000,
        quantity: 100,
        unitPrice: 800,
      },
    ],
    totalValue: '80000.00',
  };
  mockProductsQueryState.isLoading = false;
  mutationPending.moveStage = false;
  mutationPending.update = false;
  mutationPending.delete = false;
  mutationPending.clone = false;
  mutationPending.archive = false;
  mutationPending.unarchive = false;
  capturedMoveStageConfig = {};
  capturedUpdateConfig = {};
  capturedDeleteConfig = {};
  capturedCloneConfig = {};
  capturedArchiveConfig = {};
  capturedUnarchiveConfig = {};
}

describe('DealDetailPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMockData();
  });

  // IFC-280 — render helper (page is a 'use client' module with module state).
  async function renderDealPage() {
    const { default: DealDetailPage } = await import('../page');
    render(<DealDetailPage />);
  }
  function patchDeal(patch: Record<string, unknown>) {
    mockOpportunityQueryState.data = {
      ...(mockOpportunityQueryState.data as Record<string, unknown>),
      ...patch,
    };
  }

  describe('Auth guard (AC-002)', () => {
    it('does not render deal data when unauthenticated and shows not-found state', async () => {
      mockIsAuthenticated = false;
      mockOpportunityQueryState.data = null;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      // When not authenticated, query disabled, data null → not-found state
      expect(screen.queryByText('Test Deal Wire')).toBeNull();
      expect(screen.getByText(/deal not found|don't have access/i)).toBeTruthy();
    });
  });

  describe('Loading state (AC-008)', () => {
    it('shows skeleton elements when query is loading', async () => {
      mockOpportunityQueryState.isLoading = true;
      mockOpportunityQueryState.data = null;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      const skeletons = screen.getAllByTestId('skeleton');
      expect(skeletons.length).toBeGreaterThan(0);
    });

    it('shows skeleton when auth is loading', async () => {
      mockAuthLoading = true;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      const skeletons = screen.getAllByTestId('skeleton');
      expect(skeletons.length).toBeGreaterThan(0);
    });
  });

  describe('Error state (AC-009)', () => {
    it('shows error message when API fails', async () => {
      mockOpportunityQueryState.error = { message: 'Not found' };
      mockOpportunityQueryState.data = null;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByText(/deal not found|don't have access/i)).toBeTruthy();
    });

    it('shows back to deals link in error state', async () => {
      mockOpportunityQueryState.error = { message: 'Server error' };
      mockOpportunityQueryState.data = null;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      const backLink = screen.getByText('Back to Deals').closest('a');
      expect(backLink?.getAttribute('href')).toBe('/deals');
    });
  });

  describe('Core data display (AC-001, AC-007)', () => {
    it('displays deal name from API data', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByTestId('entity-title').textContent).toBe('Test Deal Wire');
    });

    it('displays deal value formatted as currency', async () => {
      // formatCurrency (page.tsx:86) uses en-GB Intl with currency=GBP —
      // values render as £N (not $N) post-Timezone-Refactor locale migration.
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByText('£98,000')).toBeTruthy();
    });

    it('displays probability from API data', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      const probElements = screen.getAllByText(/75%/);
      expect(probElements.length).toBeGreaterThan(0);
    });

    it('displays owner name from API owner relation data (AC-007)', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      const ownerElements = screen.getAllByText('Alice Manager');
      expect(ownerElements.length).toBeGreaterThan(0);
    });
  });

  describe('Stage progress (AC-003, AC-004)', () => {
    it('renders correct stage label for API-provided stage', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      const stageElements = screen.getAllByText('Negotiation');
      expect(stageElements.length).toBeGreaterThan(0);
    });

    it('offers "Add value" for a deal without a value and opens the edit form (MVP-003)', async () => {
      (mockOpportunityQueryState.data as Record<string, unknown>).value = 0;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      fireEvent.click(screen.getByRole('button', { name: 'Add value' }));
      expect(screen.getByTestId('deal-form')).toBeInTheDocument();
    });
  });

  describe('Stakeholder display (AC-006, AC-010)', () => {
    it('account name rendered with link to /accounts/acc-1', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      const accountLink = screen.getByText('Wire Corp').closest('a');
      expect(accountLink).toBeTruthy();
      expect(accountLink?.getAttribute('href')).toBe('/accounts/acc-1');
    });

    it('contact name rendered with link to /contacts/contact-1', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      const contactLinks = screen.getAllByText('Bob Tester');
      const linkElement = contactLinks.find((el) => el.closest('a'));
      expect(linkElement).toBeTruthy();
      expect(linkElement?.closest('a')?.getAttribute('href')).toBe('/contacts/contact-1');
    });

    it('hides website icon when account website is null', async () => {
      (mockOpportunityQueryState.data as Record<string, unknown>).account = {
        id: 'acc-1',
        name: 'Wire Corp',
        website: null,
      };
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      // Account name still rendered, but no website link
      expect(screen.getByText('Wire Corp')).toBeTruthy();
    });

    it('shows "No contact linked" when contact is null (AC-010)', async () => {
      (mockOpportunityQueryState.data as Record<string, unknown>).contact = null;
      (mockOpportunityQueryState.data as Record<string, unknown>).contactId = null;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByText('No contact linked')).toBeTruthy();
    });
  });

  describe('About deal card details', () => {
    it('shows "Not set" when expectedCloseDate is null', async () => {
      (mockOpportunityQueryState.data as Record<string, unknown>).expectedCloseDate = null;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByText('Not set')).toBeTruthy();
    });
  });

  describe('Owner null guard', () => {
    it('shows "Unassigned" when owner is null', async () => {
      (mockOpportunityQueryState.data as Record<string, unknown>).owner = null;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByText('Unassigned')).toBeTruthy();
    });
  });

  describe('Products display (AC-011)', () => {
    it('renders products from getProducts API', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByText('Enterprise License')).toBeTruthy();
      const priceElements = screen.getAllByText('£80,000.00');
      expect(priceElements.length).toBeGreaterThan(0);
    });

    it('shows the pence on each line and on the total (3 x 19.99 is 59.97, not 60)', async () => {
      mockProductsQueryState.data = {
        products: [
          {
            id: 'p1',
            name: 'Napkin set',
            description: null,
            totalPrice: '59.97',
            quantity: 3,
            unitPrice: '19.99',
          },
          {
            id: 'p2',
            name: 'Tablecloth',
            description: null,
            totalPrice: '249.50',
            quantity: 1,
            unitPrice: '249.50',
          },
        ],
        totalValue: '309.47',
      };
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByText('£59.97')).toBeTruthy();
      expect(screen.getByText('£249.50')).toBeTruthy();
      expect(screen.getByText('£309.47')).toBeTruthy();
    });

    it('shows the exact total the server sends, without rounding it through a number', async () => {
      mockProductsQueryState.data = {
        products: [
          {
            id: 'p1',
            name: 'Big line',
            description: null,
            totalPrice: '9999999999909.99',
            quantity: 1,
            unitPrice: '9999999999909.99',
          },
        ],
        totalValue: '90000000000000.01',
      };
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByText('£90,000,000,000,000.01')).toBeTruthy();
    });

    it('shows the exact total on an engine whose Intl turns a string into a Number', async () => {
      const original = Object.getOwnPropertyDescriptor(Intl.NumberFormat.prototype, 'format')!;
      Object.defineProperty(Intl.NumberFormat.prototype, 'format', {
        configurable: true,
        get(this: Intl.NumberFormat) {
          const bound = original.get!.call(this) as (value: unknown) => string;
          return (value: unknown) => bound(typeof value === 'string' ? Number(value) : value);
        },
      });
      try {
        mockProductsQueryState.data = {
          products: [
            {
              id: 'p1',
              name: 'Six lines',
              description: null,
              totalPrice: '9999999999909.99',
              quantity: 1,
              unitPrice: '9999999999909.99',
            },
          ],
          totalValue: '59999999999459.94',
        };
        const { default: DealDetailPage } = await import('../page');
        render(<DealDetailPage />);
        expect(screen.getByText('£59,999,999,999,459.94')).toBeTruthy();
      } finally {
        Object.defineProperty(Intl.NumberFormat.prototype, 'format', original);
      }
    });

    it('shows empty state when no products', async () => {
      mockProductsQueryState.data = { products: [], totalValue: '0.00' };
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      // The local `@intelliflow/ui` mock (line 148-149) stubs EmptyState to
      // `<p data-testid="empty-state">No {entity} yet</p>`, so for
      // entity="products" the DOM text is 'No products yet' — not the
      // canonical config title.
      expect(screen.getByText('No products yet')).toBeTruthy();
    });

    it('shows skeleton when products loading', async () => {
      mockProductsQueryState.isLoading = true;
      mockProductsQueryState.data = null;
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      // Products skeleton has skeleton elements
      const skeletons = screen.getAllByTestId('skeleton');
      expect(skeletons.length).toBeGreaterThan(0);
    });
  });

  describe('No fake data (AC-005)', () => {
    it('SAMPLE_DEAL sentinel values are absent from rendered output', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.queryByText('$125,000')).toBeNull();
      expect(screen.queryByText('Acme Corp Software License')).toBeNull();
      expect(screen.queryByText('Jane Doe')).toBeNull();
      expect(screen.queryByText('Web Referral')).toBeNull();
    });
  });

  describe('Files card', () => {
    it('renders the deal files card for this deal', async () => {
      const { default: DealDetailPage } = await import('../page');
      render(<DealDetailPage />);
      expect(screen.getByTestId('deal-files-card')).toHaveTextContent('deal-123');
    });
  });

  // ── IFC-280 — Action button wiring ─────────────────────────────────────────

  describe('IFC-280 — Won button (AC-001, AC-002, AC-004)', () => {
    it('Won click calls moveStage with CLOSED_WON', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('action-Won'));
      expect(mockMoveStage).toHaveBeenCalledWith({ id: 'deal-123', targetStage: 'CLOSED_WON' });
    });

    it('Won onSuccess invalidates getById and shows a Won toast', async () => {
      await renderDealPage();
      await act(async () => {
        await capturedMoveStageConfig.onSuccess?.({}, { targetStage: 'CLOSED_WON' });
      });
      expect(mockInvalidate).toHaveBeenCalledWith({ id: 'deal-123' });
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringMatching(/won/i) })
      );
    });

    it('a move refreshes the activity feed so its new entry shows at once (#31)', async () => {
      await renderDealPage();
      await act(async () => {
        await capturedMoveStageConfig.onSuccess?.({}, { targetStage: 'PROPOSAL' });
      });
      // The deal's feed reads getUnifiedFeed, so that is the one that must refetch.
      expect(mockUnifiedFeedInvalidate).toHaveBeenCalled();
      expect(mockFeedInvalidate).toHaveBeenCalled();
    });

    it('moveStage onError surfaces the already-closed message', async () => {
      await renderDealPage();
      capturedMoveStageConfig.onError?.({ message: 'Opportunity has already been closed' });
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'destructive',
          title: expect.stringMatching(/already been closed/i),
        })
      );
    });

    it('Won is disabled when stage is not NEGOTIATION', async () => {
      patchDeal({ stage: 'PROPOSAL' });
      await renderDealPage();
      expect((screen.getByTestId('action-Won') as HTMLButtonElement).disabled).toBe(true);
    });
  });

  describe('MVP-012 #32 — the stage bar moves the deal, after asking', () => {
    const stageButton = (name: string) =>
      screen
        .getByRole('group', { name: /move this deal/i })
        .querySelector(`button[type="button"]`) && screen.getByRole('button', { name });

    it('tapping an allowed stage asks first and does not move the deal yet', async () => {
      await renderDealPage();
      fireEvent.click(stageButton('Proposal') as HTMLElement);
      expect(screen.getByTestId('confirm-title')).toHaveTextContent('Move to Proposal?');
      expect(mockMoveStage).not.toHaveBeenCalled();
    });

    it('offers only the stages the rules allow from this stage (a NEGOTIATION deal: Proposal)', async () => {
      await renderDealPage();
      expect(screen.getByRole('button', { name: 'Proposal' })).toBeEnabled();
      for (const name of ['Prospecting', 'Qualification', 'Needs Analysis']) {
        expect(screen.getByRole('button', { name })).toBeDisabled();
      }
    });

    it('confirming moves the deal to that stage', async () => {
      await renderDealPage();
      fireEvent.click(stageButton('Proposal') as HTMLElement);
      fireEvent.click(screen.getByTestId('confirm-delete'));
      expect(mockMoveStage).toHaveBeenCalledWith(
        { id: 'deal-123', targetStage: 'PROPOSAL' },
        expect.objectContaining({ onSettled: expect.any(Function) })
      );
    });

    it('cancelling leaves the deal where it is', async () => {
      await renderDealPage();
      fireEvent.click(stageButton('Proposal') as HTMLElement);
      fireEvent.click(screen.getByTestId('confirm-cancel'));
      expect(mockMoveStage).not.toHaveBeenCalled();
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    });

    it("the deal's own stage is not a move: it is marked current and disabled", async () => {
      await renderDealPage();
      const current = screen.getByRole('button', { name: 'Negotiation' });
      expect(current).toBeDisabled();
      expect(current).toHaveAttribute('aria-current', 'step');
    });

    it('a closed deal has no stage buttons', async () => {
      patchDeal({ stage: 'CLOSED_WON', isClosed: true });
      await renderDealPage();
      expect(screen.queryByRole('group', { name: /move this deal/i })).toBeNull();
    });

    it('names the new stage in the success toast', async () => {
      await renderDealPage();
      await act(async () => {
        await capturedMoveStageConfig.onSuccess?.({}, { targetStage: 'QUALIFICATION' });
      });
      expect(mockToast).toHaveBeenCalledWith({ title: 'Moved to Qualification' });
    });
  });

  describe('IFC-280 — Lost button (AC-003)', () => {
    it('Lost click opens the LossReasonModal', async () => {
      await renderDealPage();
      expect(screen.queryByTestId('loss-reason-modal')).toBeNull();
      fireEvent.click(screen.getByTestId('action-Lost'));
      expect(screen.getByTestId('loss-reason-modal')).toBeTruthy();
    });

    it('cancelling the modal does not call moveStage', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('action-Lost'));
      fireEvent.click(screen.getByTestId('cancel-loss'));
      expect(mockMoveStage).not.toHaveBeenCalled();
    });

    it('confirming with a reason calls moveStage with CLOSED_LOST + reason', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('action-Lost'));
      fireEvent.click(screen.getByTestId('confirm-loss'));
      expect(mockMoveStage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'deal-123',
          targetStage: 'CLOSED_LOST',
          reason: expect.any(String),
        })
      );
    });

    it('Lost is disabled when the deal is closed', async () => {
      patchDeal({ isClosed: true });
      await renderDealPage();
      expect((screen.getByTestId('action-Lost') as HTMLButtonElement).disabled).toBe(true);
    });
  });

  describe('IFC-280 — Delete (AC-005, AC-A11Y-03)', () => {
    it('Delete extraAction opens the confirmation dialog', async () => {
      await renderDealPage();
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      fireEvent.click(screen.getByTestId('extra-Delete'));
      expect(screen.getByTestId('confirm-dialog')).toBeTruthy();
    });

    it('Cancel control precedes the destructive Confirm in DOM order (AC-A11Y-03)', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('extra-Delete'));
      const buttons = screen.getByTestId('confirm-dialog').querySelectorAll('button');
      expect(buttons[0].getAttribute('data-testid')).toBe('confirm-cancel');
      expect(buttons[1].getAttribute('data-testid')).toBe('confirm-delete');
    });

    it('confirming Delete calls delete mutateAsync', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('extra-Delete'));
      fireEvent.click(screen.getByTestId('confirm-delete'));
      expect(mockDeleteAsync).toHaveBeenCalledWith({ id: 'deal-123' });
    });

    it('delete onSuccess toasts and navigates to /deals', async () => {
      await renderDealPage();
      await act(async () => {
        await capturedDeleteConfig.onSuccess?.();
      });
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringMatching(/trash|deleted/i) })
      );
      expect(mockPush).toHaveBeenCalledWith('/deals');
      // The list it lands on must not still show the trashed deal.
      expect(mockListInvalidate).toHaveBeenCalled();
    });

    it('delete onSuccess logs a failed server-cache refresh instead of swallowing it', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { revalidateDealCaches } = await import('@/app/deals/actions');
      vi.mocked(revalidateDealCaches).mockRejectedValueOnce(new Error('cache down'));
      await renderDealPage();
      capturedDeleteConfig.onSuccess?.();
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          '[DealPage] Deal cache revalidation failed:',
          expect.objectContaining({ message: 'cache down' })
        )
      );
      warn.mockRestore();
    });

    it('delete onError shows a destructive toast', async () => {
      await renderDealPage();
      capturedDeleteConfig.onError?.();
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
    });
  });

  describe('IFC-280 — Edit dialog (AC-006)', () => {
    it('Edit click opens the DealForm dialog pre-populated', async () => {
      await renderDealPage();
      expect(screen.queryByTestId('edit-dialog')).toBeNull();
      fireEvent.click(screen.getByTestId('action-Edit'));
      expect(screen.getByTestId('edit-dialog')).toBeTruthy();
      expect(screen.getByTestId('deal-form-name').textContent).toBe('Test Deal Wire');
    });

    it('submitting the form calls update with the id and only the changed field (dirty diff)', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('action-Edit'));
      fireEvent.click(screen.getByTestId('deal-form-submit'));
      // The stub changes only `name`; the dirty diff must send id + name and omit
      // the unchanged closed-guardable fields (value/stage/probability/date).
      expect(mockUpdate).toHaveBeenCalledWith({ id: 'deal-123', name: 'Edited Deal Name' });
    });

    it('update onSuccess invalidates getById and toasts', async () => {
      await renderDealPage();
      await act(async () => {
        await capturedUpdateConfig.onSuccess?.();
      });
      expect(mockInvalidate).toHaveBeenCalledWith({ id: 'deal-123' });
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringMatching(/updated/i) })
      );
    });

    it('update onError shows a destructive toast', async () => {
      await renderDealPage();
      capturedUpdateConfig.onError?.();
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
    });
  });

  describe('IFC-280 — Stakeholders Edit (AC-007)', () => {
    it('Stakeholders Edit button opens the edit dialog', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByLabelText('Edit stakeholders'));
      expect(screen.getByTestId('edit-dialog')).toBeTruthy();
    });
  });

  describe('PG-074 — Clone deal', () => {
    it('Clone Deal calls the clone mutation for this deal', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('extra-Clone Deal'));
      expect(mockClone).toHaveBeenCalledWith({ id: 'deal-123' });
    });

    it('disables Clone Deal while a clone is pending, so a second tap cannot make a second deal', async () => {
      mutationPending.clone = true;
      await renderDealPage();
      const clone = screen.getByTestId('extra-Clone Deal') as HTMLButtonElement;
      expect(clone.disabled).toBe(true);
      fireEvent.click(clone);
      expect(mockClone).not.toHaveBeenCalled();
    });

    it('keeps Clone Deal enabled when no clone is pending', async () => {
      await renderDealPage();
      expect((screen.getByTestId('extra-Clone Deal') as HTMLButtonElement).disabled).toBe(false);
    });

    it('clone onSuccess confirms, refreshes the list and opens the new deal', async () => {
      await renderDealPage();
      await act(async () => {
        await capturedCloneConfig.onSuccess?.({ id: 'deal-new', name: 'Test Deal Wire (copy)' });
      });
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Deal cloned' }));
      expect(mockListInvalidate).toHaveBeenCalled();
      expect(mockPush).toHaveBeenCalledWith('/deals/deal-new');
    });

    it('clone onSuccess says so when the contact was left off the copy', async () => {
      await renderDealPage();
      await act(async () => {
        await capturedCloneConfig.onSuccess?.({
          id: 'deal-new',
          name: 'Test Deal Wire (copy)',
          contactDropped: true,
        });
      });
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Deal cloned',
          description: expect.stringContaining('without its contact'),
        })
      );
    });

    it('clone onSuccess says nothing about the contact when it was kept', async () => {
      await renderDealPage();
      await act(async () => {
        await capturedCloneConfig.onSuccess?.({
          id: 'deal-new',
          name: 'Test Deal Wire (copy)',
          contactDropped: false,
        });
      });
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'Opened "Test Deal Wire (copy)".' })
      );
    });

    it('clone onError shows a destructive toast with the server message', async () => {
      await renderDealPage();
      capturedCloneConfig.onError?.({ message: 'Contact must belong to the specified account' });
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'destructive',
          description: 'Contact must belong to the specified account',
        })
      );
      expect(mockPush).not.toHaveBeenCalled();
    });
  });

  describe('PG-074 — Archive deal', () => {
    it('Archive asks first and does not archive until confirmed', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('extra-Archive'));
      expect(screen.getByTestId('confirm-title')).toHaveTextContent('Archive Deal');
      expect(mockArchive).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('confirm-delete'));
      expect(mockArchive).toHaveBeenCalledWith({ id: 'deal-123' });
    });

    it('Cancel leaves the deal alone', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('extra-Archive'));
      fireEvent.click(screen.getByTestId('confirm-cancel'));
      expect(mockArchive).not.toHaveBeenCalled();
    });

    it('archive onSuccess closes the dialog, refreshes the deal and the list', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('extra-Archive'));
      await act(async () => {
        await capturedArchiveConfig.onSuccess?.();
      });
      expect(screen.queryByTestId('confirm-dialog')).toBeNull();
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Deal archived' }));
      expect(mockInvalidate).toHaveBeenCalledWith({ id: 'deal-123' });
      expect(mockListInvalidate).toHaveBeenCalled();
    });

    it('archive onError shows a destructive toast', async () => {
      await renderDealPage();
      capturedArchiveConfig.onError?.({ message: 'nope' });
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
    });

    it('an archived deal offers Unarchive instead of Archive, and says it is archived', async () => {
      patchDeal({ archivedAt: '2026-12-01T10:00:00.000Z' });
      await renderDealPage();
      expect(screen.queryByTestId('extra-Archive')).toBeNull();
      expect(screen.getByTestId('page-description').textContent).toContain('Archived');
      fireEvent.click(screen.getByTestId('extra-Unarchive'));
      expect(mockUnarchive).toHaveBeenCalledWith({ id: 'deal-123' });
    });

    it('unarchive onSuccess refreshes the deal and the list', async () => {
      patchDeal({ archivedAt: '2026-12-01T10:00:00.000Z' });
      await renderDealPage();
      await act(async () => {
        await capturedUnarchiveConfig.onSuccess?.();
      });
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Deal unarchived' }));
      expect(mockInvalidate).toHaveBeenCalledWith({ id: 'deal-123' });
      expect(mockListInvalidate).toHaveBeenCalled();
    });

    it('unarchive onError shows a destructive toast', async () => {
      patchDeal({ archivedAt: '2026-12-01T10:00:00.000Z' });
      await renderDealPage();
      capturedUnarchiveConfig.onError?.({ message: 'nope' });
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));
    });
  });

  describe('PG-074 — Add product', () => {
    it('the add button opens the add-product dialog for this deal', async () => {
      await renderDealPage();
      expect(screen.queryByTestId('add-product-dialog')).toBeNull();
      fireEvent.click(screen.getByLabelText('Add product'));
      expect(screen.getByTestId('add-product-dialog')).toHaveTextContent('deal-123');
    });
  });

  describe('PG-074 — no "Coming soon" toast is left on the page', () => {
    it('none of the four actions shows one', async () => {
      await renderDealPage();
      fireEvent.click(screen.getByTestId('extra-Clone Deal'));
      fireEvent.click(screen.getByTestId('extra-Archive'));
      fireEvent.click(screen.getByLabelText('Add product'));
      expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Coming soon' }));
    });
  });

  describe('IFC-280 — a11y attributes (AC-A11Y-01)', () => {
    it('Stakeholders Edit button has type=button + aria-label', async () => {
      await renderDealPage();
      expect((screen.getByLabelText('Edit stakeholders') as HTMLButtonElement).type).toBe('button');
    });

    it('Add Product button has type=button + aria-label', async () => {
      await renderDealPage();
      expect((screen.getByLabelText('Add product') as HTMLButtonElement).type).toBe('button');
    });
  });

  describe('IFC-280 — loading states (AC-010)', () => {
    it('Won shows loading only on the active button after click', async () => {
      mutationPending.moveStage = true;
      await renderDealPage();
      fireEvent.click(screen.getByTestId('action-Won'));
      expect(screen.getByTestId('action-Won').getAttribute('data-loading')).toBe('true');
      expect(screen.getByTestId('action-Lost').getAttribute('data-loading')).toBe('false');
    });

    it('Edit shows loading while update is pending', async () => {
      mutationPending.update = true;
      await renderDealPage();
      expect(screen.getByTestId('action-Edit').getAttribute('data-loading')).toBe('true');
    });

    it('Delete confirm is disabled while delete is pending', async () => {
      mutationPending.delete = true;
      await renderDealPage();
      fireEvent.click(screen.getByTestId('extra-Delete'));
      expect((screen.getByTestId('confirm-delete') as HTMLButtonElement).disabled).toBe(true);
    });
  });
});

describe('DealDetailPage - mutation onSuccess waits for fresh data and logs revalidation failures', () => {
  async function renderDealPage() {
    const { default: DealDetailPage } = await import('../page');
    render(<DealDetailPage />);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    revalidateControl.impl = () => Promise.resolve();
  });

  it('moveStage onSuccess stays pending until the getById invalidation finishes', async () => {
    let finish: () => void = () => undefined;
    mockInvalidate.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    await renderDealPage();
    let settled = false;
    const pending = Promise.resolve(
      capturedMoveStageConfig.onSuccess?.({}, { targetStage: 'CLOSED_LOST' })
    ).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Deal marked as Lost' })
    );
    finish();
    await act(async () => {
      await pending;
    });
    expect(settled).toBe(true);
  });

  it.each([
    ['moveStage', () => capturedMoveStageConfig, [{}, { targetStage: 'CLOSED_WON' }]],
    ['delete', () => capturedDeleteConfig, []],
    ['update', () => capturedUpdateConfig, []],
  ] as const)(
    '%s onSuccess logs, and still resolves, when server cache revalidation rejects',
    async (_name, getConfig, args) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const boom = new Error('revalidate failed');
      revalidateControl.impl = () => Promise.reject(boom);
      await renderDealPage();
      await act(async () => {
        await expect(
          Promise.resolve(getConfig().onSuccess?.(...(args as unknown as unknown[])))
        ).resolves.not.toThrow();
      });
      expect(warnSpy).toHaveBeenCalledWith('[DealPage] Deal cache revalidation failed:', boom);
      warnSpy.mockRestore();
    }
  );
});
