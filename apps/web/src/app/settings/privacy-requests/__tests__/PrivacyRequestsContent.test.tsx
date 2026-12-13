/**
 * @vitest-environment jsdom
 *
 * PG-203 DSAR — the administrators' privacy requests page (spec Addendum A; D-AC-05/06/08).
 */
import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';

function mutation() {
  return { mutateAsync: vi.fn().mockResolvedValue({ ok: true }), isPending: false };
}

const h = vi.hoisted(() => ({
  list: { data: undefined as unknown, isLoading: false, isError: false, error: null as unknown },
  restrictions: { data: undefined as unknown },
  preview: { data: undefined as unknown },
  kept: { data: undefined as unknown, error: null as unknown },
  mutations: {} as Record<string, { mutateAsync: ReturnType<typeof vi.fn>; isPending: boolean }>,
  invalidate: vi.fn(),
  toast: vi.fn(),
}));

// The transfer dialog has its own test (TransferDialog.test.tsx); here only its entry point.
vi.mock('../components/TransferDialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../components/TransferDialog')>()),
  TransferDialog: ({ request, onClose }: { request: { id: string }; onClose: () => void }) => (
    <dialog open aria-label="Transfer dialog">
      <span>{`transfer for ${request.id}`}</span>
      <button type="button" onClick={onClose}>
        Close transfer
      </button>
    </dialog>
  ),
}));

// The workspace export card has its own test (WorkspaceExportCard.test.tsx).
vi.mock('../components/WorkspaceExportCard', () => ({ WorkspaceExportCard: () => null }));

vi.mock('@/lib/auth/AuthContext', () => ({
  useRequireAuth: () => ({ isAuthenticated: true, isLoading: false }),
}));

vi.mock('@intelliflow/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@intelliflow/ui')>()),
  toast: h.toast,
}));

vi.mock('@/lib/trpc', () => {
  const m = (name: string) => ({ useMutation: () => h.mutations[name] });
  return {
    trpc: {
      useUtils: () => ({ privacy: { admin: { invalidate: h.invalidate } } }),
      privacy: {
        admin: {
          list: { useQuery: () => h.list },
          restrictions: { useQuery: () => h.restrictions },
          previewErasure: { useQuery: () => h.preview },
          complete: m('complete'),
          completeAccess: m('completeAccess'),
          extend: m('extend'),
          reject: m('reject'),
          cancelErasure: m('cancelErasure'),
          revokeExport: m('revokeExport'),
          logRequest: m('logRequest'),
          liftRestriction: m('liftRestriction'),
          exportData: m('exportData'),
          retryFileCleanup: m('retryFileCleanup'),
          keptFiles: { useQuery: () => h.kept },
        },
      },
    },
  };
});

import PrivacyRequestsContent, { actionsFor, errorCode } from '../PrivacyRequestsContent';
import { logRequestProblem, toLogRequestInput } from '../components/LogRequestDialog';
import PrivacyRequestsPage from '../page';

function request(overrides: Record<string, unknown> = {}) {
  return {
    id: 'clhrequest000000000',
    type: 'ERASURE',
    status: 'VERIFIED',
    source: 'PUBLIC_FORM',
    subjectEmail: 'ada@example.invalid',
    details: null,
    objectionScope: null,
    identityMethod: null,
    receivedOn: '2026-10-01',
    verifiedAt: '2026-10-01T09:00:00.000Z',
    slaDeadline: '2026-11-01T09:00:00.000Z',
    extendedUntil: null,
    effectiveDeadline: '2026-11-01T09:00:00.000Z',
    overdue: false,
    exportIssuedAt: null,
    exportLinkActive: false,
    completedAt: null,
    resolutionNote: null,
    clockBreached: false,
    createdAt: '2026-10-01T09:00:00.000Z',
    ...overrides,
  };
}

async function axeClean(container: HTMLElement) {
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  expect(results.violations).toEqual([]);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.list = { data: [request()], isLoading: false, isError: false, error: null };
  h.restrictions = { data: [] };
  h.kept = { data: undefined, error: null };
  h.preview = { data: { counts: { leads: 1, contacts: 1 }, checklist: { tickets: 2 } } };
  h.mutations = Object.fromEntries(
    [
      'complete',
      'completeAccess',
      'extend',
      'reject',
      'cancelErasure',
      'revokeExport',
      'logRequest',
      'liftRestriction',
      'exportData',
      'retryFileCleanup',
    ].map((name) => [name, mutation()])
  );
});

describe('PrivacyRequestsContent', () => {
  it('offers "Send to another controller" on a confirmed portability request only (IFC-317)', () => {
    h.list.data = [
      request({ id: 'clhportability00000', type: 'PORTABILITY' }),
      request({ id: 'clhaccess0000000000', type: 'ACCESS' }),
      request({ id: 'clhpending000000000', type: 'PORTABILITY', status: 'PENDING_VERIFICATION' }),
      request({ id: 'clhdoneport00000000', type: 'PORTABILITY', status: 'COMPLETED' }),
    ];
    render(<PrivacyRequestsContent />);
    // The confirmed one, in the open list, and the completed one, in the closed list.
    expect(screen.getAllByRole('button', { name: /^Send to another controller:/ })).toHaveLength(2);
  });

  it('shows the transfer history, not the send button, on a refused portability request', () => {
    h.list.data = [request({ id: 'clhrefused0000000', type: 'PORTABILITY', status: 'REJECTED' })];
    render(<PrivacyRequestsContent />);
    expect(screen.getByRole('button', { name: /^Transfer history:/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Send to another controller:/ })).toBeNull();
  });

  it('opens the transfer dialog for that request and closes it again', async () => {
    h.list.data = [request({ id: 'clhportability00000', type: 'PORTABILITY' })];
    render(<PrivacyRequestsContent />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Send to another controller:/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('transfer for clhportability00000')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close transfer' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('lists open requests with their deadline and no accessibility violations', async () => {
    h.list.data = [
      request({ overdue: true }),
      request({ id: 'clhdone00000000000', status: 'COMPLETED' }),
    ];
    const { container } = render(<PrivacyRequestsContent />);
    expect(screen.getByRole('heading', { level: 1, name: 'Privacy requests' })).toBeTruthy();
    expect(screen.getAllByText('ada@example.invalid').length).toBeGreaterThan(0);
    expect(screen.getByText(/Overdue since 1 Nov 2026/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Closed requests' })).toBeTruthy();
    await axeClean(container);
  });

  it('erases only after the no-hold confirmation, showing the counts first', async () => {
    h.mutations.complete!.mutateAsync.mockResolvedValue({
      erasure: { counts: { leads: 1 }, checklist: {} },
    });
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Erasure/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('leads: 1')).toBeTruthy();
    expect(within(dialog).getByText('Support tickets: 2')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Note for the record'), {
      target: { value: 'Checked with the partner' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete request' }));
    expect(
      await within(dialog).findByText('Confirm that no legal hold or retention duty applies.')
    ).toBeTruthy();
    expect(h.mutations.complete!.mutateAsync).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete request' }));
    await waitFor(() =>
      expect(h.mutations.complete!.mutateAsync).toHaveBeenCalledWith({
        id: 'clhrequest000000000',
        note: 'Checked with the partner',
        noHoldConfirmed: true,
      })
    );
    expect(h.toast).toHaveBeenCalledWith({ title: 'Data erased and the person told' });
  });

  it('says how many stored files are not deleted yet after an erasure (IFC-316)', async () => {
    h.mutations.complete!.mutateAsync.mockResolvedValue({
      erasure: {
        counts: { leads: 1 },
        checklist: { deals: 1, storedLeadFiles: 2, storedEmailAttachments: 1 },
      },
    });
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Erasure/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Note for the record'), {
      target: { value: 'Checked with the partner' },
    });
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete request' }));
    await waitFor(() =>
      expect(h.toast).toHaveBeenCalledWith({
        title:
          'Data erased and the person told. 3 stored files are not deleted yet; retry from the request.',
      })
    );
  });

  it('shows what a completed erasure still has in storage and retries the deletion', async () => {
    h.list.data = [
      request({
        id: 'clhleft0000000000',
        status: 'COMPLETED',
        storedFilesLeft: 2,
      }),
      request({
        id: 'clhclean000000000',
        status: 'COMPLETED',
        storedFilesLeft: 0,
        storedFilesDeleted: 3,
      }),
      // An erasure from before the queue: nothing is claimed either way.
      request({ id: 'clhlegacy00000000', status: 'COMPLETED' }),
    ];
    h.mutations.retryFileCleanup!.mutateAsync.mockResolvedValue({
      deleted: 2,
      checklist: { storedLeadFiles: 0 },
    });
    render(<PrivacyRequestsContent />);
    expect(screen.getByText('2 stored files not deleted yet')).toBeTruthy();
    expect(screen.getAllByText('Stored files deleted')).toHaveLength(1);
    // Only the request with files the CRM can still delete offers the retry.
    const retry = screen.getAllByRole('button', { name: /^Retry deleting stored files/ });
    expect(retry).toHaveLength(1);
    fireEvent.click(retry[0]!);
    await waitFor(() =>
      expect(h.mutations.retryFileCleanup!.mutateAsync).toHaveBeenCalledWith({
        id: 'clhleft0000000000',
      })
    );
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith({ title: 'Stored files deleted' }));
  });

  it('says what was kept and why, read-only: no delete, confirm or retry action on kept files', () => {
    h.list.data = [
      request({
        id: 'clhkept000000000',
        status: 'COMPLETED',
        storedFilesLeft: 0,
        storedFilesDeleted: 0,
        storedFilesKeptShared: 2,
        storedFilesKeptUnmanaged: 1,
      }),
    ];
    render(<PrivacyRequestsContent />);
    expect(screen.getByText('2 files kept because another record still uses them')).toBeTruthy();
    expect(
      screen.getByText("1 file kept: outside the CRM's storage, delete where stored")
    ).toBeTruthy();
    // Nothing was deleted, so it is never said to be: neutral text, and no action on kept files.
    expect(screen.queryByText('Stored files deleted')).toBeNull();
    expect(screen.getByText('No stored files to delete')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Retry deleting stored files/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /by hand|Mark as deleted/ })).toBeNull();
  });

  it('shows where the files kept outside the CRM are, read-only, with no action', async () => {
    h.list.data = [
      request({
        id: 'clhkept000000000',
        status: 'COMPLETED',
        storedFilesLeft: 0,
        storedFilesDeleted: 0,
        storedFilesKeptUnmanaged: 1,
      }),
    ];
    h.kept = {
      data: [{ id: 'k1', source: 'LEAD_FILE', locator: 'https://files.example.invalid/a.pdf' }],
      error: null,
    };
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Show where the kept files are/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Lead file')).toBeTruthy();
    expect(within(dialog).getByText('https://files.example.invalid/a.pdf')).toBeTruthy();
    // Reference only: the one button closes the dialog; nothing deletes, confirms or marks.
    expect(
      within(dialog)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).not.toContain('Mark as deleted');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(within(dialog).getByText(/removed 30 days after the erasure/)).toBeTruthy();
  });

  it('says honestly when it lists fewer files than were kept', async () => {
    h.list.data = [
      request({
        id: 'clhkept000000000',
        status: 'COMPLETED',
        storedFilesLeft: 0,
        storedFilesKeptUnmanaged: 503,
      }),
    ];
    h.kept = {
      data: Array.from({ length: 500 }, (_, i) => ({
        id: `k${i}`,
        source: 'LEAD_FILE',
        locator: `https://files.example.invalid/${i}.pdf`,
      })),
      error: null,
    };
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Show where the kept files are/ }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(/Showing 500 of 503 files. The other 3 are not shown here/)
    ).toBeTruthy();
    expect(
      within(dialog).getByText(/removed 30 days after the erasure like the rest/)
    ).toBeTruthy();
  });

  it('says there is nothing to show once the locations have expired', async () => {
    h.list.data = [
      request({
        id: 'clhkept000000000',
        status: 'COMPLETED',
        storedFilesLeft: 0,
        storedFilesKeptUnmanaged: 1,
      }),
    ];
    h.kept = { data: [], error: null };
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Show where the kept files are/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/cleared 30 days after the erasure/)).toBeTruthy();
  });

  it('puts the files an erasure keeps under "Left to handle by hand", not under "This erases"', async () => {
    h.preview = {
      data: {
        counts: {
          leads: 1,
          storedFilesDeleted: 1,
          storedFilesKeptShared: 2,
          storedFilesKeptUnmanaged: 3,
        },
        checklist: { deals: 1 },
      },
    };
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Erasure/ }));
    const dialog = await screen.findByRole('dialog');
    const erases = within(dialog).getByText('This erases, in one step:').nextElementSibling!;
    expect(
      within(erases as HTMLElement).getByText('Stored files deleted from storage: 1')
    ).toBeTruthy();
    expect(within(erases as HTMLElement).queryByText(/kept/i)).toBeNull();
    const byHand = within(dialog).getByText('Left to handle by hand:').nextElementSibling!;
    expect(
      within(byHand as HTMLElement).getByText(
        'Files kept because another record still uses them: 2'
      )
    ).toBeTruthy();
    expect(
      within(byHand as HTMLElement).getByText(
        "Files kept: outside the CRM's storage, delete them where they are stored: 3"
      )
    ).toBeTruthy();
  });

  it('keeps a server refusal inside the dialog', async () => {
    h.mutations.reject!.mutateAsync.mockRejectedValue(new Error('This request has changed.'));
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Refuse: Erasure/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: 'Retention duty under SRA rules' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refuse request' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByText('This request has changed.')).toBeTruthy();
  });

  it('completes a marketing objection with no manual stop: the CRM stops its marketing (IFC-315)', async () => {
    h.list.data = [request({ type: 'OBJECTION', objectionScope: 'MARKETING' })];
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Objection/ }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText('Completing this stops marketing email from the CRM to this person.')
    ).toBeTruthy();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Note for the record'), {
      target: { value: 'Done' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete request' }));
    await waitFor(() => expect(h.mutations.complete!.mutateAsync).toHaveBeenCalled());
    const sent = h.mutations.complete!.mutateAsync.mock.calls[0][0];
    expect(sent).not.toHaveProperty('marketingStoppedConfirmed');
    expect(sent).not.toHaveProperty('marketingStopMethod');
  });

  it('sends how marketing outside the CRM was stopped when the admin gives it', async () => {
    h.list.data = [request({ type: 'OBJECTION', objectionScope: 'MARKETING' })];
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Objection/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Note for the record'), {
      target: { value: 'Done' },
    });
    fireEvent.change(within(dialog).getByLabelText('Marketing outside the CRM (optional)'), {
      target: { value: 'Removed from the newsletter list' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete request' }));
    await waitFor(() =>
      expect(h.mutations.complete!.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          marketingStoppedConfirmed: true,
          marketingStopMethod: 'Removed from the newsletter list',
        })
      )
    );
  });

  it('holds an extension reason to the 500 characters the server accepts (codex)', async () => {
    h.list.data = [request({ type: 'ACCESS' })];
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Extend: Access/ }));
    const dialog = await screen.findByRole('dialog');
    const reason = within(dialog).getByLabelText('Reason');
    expect(reason.getAttribute('maxlength')).toBe('500');
    fireEvent.change(reason, { target: { value: 'x'.repeat(501) } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Extend the deadline' }));
    expect(
      await within(dialog).findByText('Keep the reason to 500 characters or fewer.')
    ).toBeTruthy();
    expect(h.mutations.extend!.mutateAsync).not.toHaveBeenCalled();
  });

  it('extends and records withheld categories on an access request', async () => {
    h.list.data = [
      request({
        type: 'ACCESS',
        exportIssuedAt: '2026-10-02T09:00:00.000Z',
        exportLinkActive: true,
      }),
    ];
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Extend: Access/ }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText('Two months'));
    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: 'Many records to review' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Extend the deadline' }));
    await waitFor(() =>
      expect(h.mutations.extend!.mutateAsync).toHaveBeenCalledWith({
        id: 'clhrequest000000000',
        months: 2,
        reason: 'Many records to review',
      })
    );
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Access/ }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Staff notes withheld'), {
      target: { value: '2' },
    });
    fireEvent.change(within(dialog).getByLabelText('Why staff notes are withheld'), {
      target: { value: 'Legal professional privilege' },
    });
    fireEvent.change(within(dialog).getByLabelText('Note for the record'), {
      target: { value: 'Sent separately' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete access request' }));
    await waitFor(() =>
      expect(h.mutations.completeAccess!.mutateAsync).toHaveBeenCalledWith({
        id: 'clhrequest000000000',
        note: 'Sent separately',
        withheld: [{ category: 'NOTES', count: 2, reason: 'Legal professional privilege' }],
      })
    );
  });

  it('never invents a reason: a withheld count without one is refused in the dialog (codex)', async () => {
    h.list.data = [
      request({
        type: 'ACCESS',
        exportIssuedAt: '2026-10-02T09:00:00.000Z',
        exportLinkActive: true,
      }),
    ];
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Access/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Staff notes withheld'), {
      target: { value: '2' },
    });
    fireEvent.change(within(dialog).getByLabelText('Note for the record'), {
      target: { value: 'Sent separately' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete access request' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toMatch(/reason for each/i)
    );
    expect(h.mutations.completeAccess!.mutateAsync).not.toHaveBeenCalled();
    const reason = within(dialog).getByLabelText('Why staff notes are withheld');
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(reason);
  });

  it('offers the new withheld categories and shows the server refusal when one is missing (Q23, Q26)', async () => {
    h.list.data = [
      request({
        type: 'ACCESS',
        exportIssuedAt: '2026-10-02T09:00:00.000Z',
        exportLinkActive: true,
      }),
    ];
    h.mutations.completeAccess!.mutateAsync.mockRejectedValue(
      new Error('Give a count and a reason for everything the export withholds.')
    );
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Access/ }));
    const dialog = await screen.findByRole('dialog');
    for (const label of [
      'Deal and task descriptions withheld',
      'AI-written text withheld',
      'Staff tags, qualification notes, booking answers and request notes withheld',
      'Calendar events, notifications and experiment records withheld',
    ]) {
      expect(within(dialog).getByLabelText(label)).toBeTruthy();
    }
    expect(within(dialog).getByText(/every category the export withholds/i)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Note for the record'), {
      target: { value: 'Sent separately' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete access request' }));
    expect(
      await within(dialog).findByText(
        'Give a count and a reason for everything the export withholds.'
      )
    ).toBeTruthy();
  });

  it('lists deals and tasks on the erasure checklist (Q23)', async () => {
    h.preview = {
      data: { counts: { leads: 1 }, checklist: { deals: 3, tasks: 2, tickets: 0 } },
    };
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Erasure/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Deals: 3')).toBeTruthy();
    expect(within(dialog).getByText('Tasks: 2')).toBeTruthy();
  });

  it('lifts a restriction only with a reason', async () => {
    h.restrictions = {
      data: [
        {
          id: 'clhrestrict0000000',
          subjectEmail: 'bob@example.invalid',
          blocksMarketing: true,
          requestCount: 1,
          since: '2026-10-01T00:00:00.000Z',
        },
      ],
    };
    render(<PrivacyRequestsContent />);
    expect(screen.getByText(/Do not send marketing/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'Lift the restriction for bob@example.invalid' })
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lift restriction' }));
    expect(
      await within(dialog).findByText('Give a reason of at least 10 characters.')
    ).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: 'Accuracy confirmed with the client' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lift restriction' }));
    await waitFor(() =>
      expect(h.mutations.liftRestriction!.mutateAsync).toHaveBeenCalledWith({
        restrictionId: 'clhrestrict0000000',
        note: 'Accuracy confirmed with the client',
      })
    );
  });

  it('tells a non-administrator the page is for administrators', () => {
    h.list = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: { data: { code: 'FORBIDDEN' } },
    };
    render(<PrivacyRequestsContent />);
    expect(screen.getByText('Only administrators can see and handle data requests.')).toBeTruthy();
  });

  it('shows the shared empty state for no open requests and no restrictions', async () => {
    h.list.data = [request({ status: 'COMPLETED' })];
    const { container } = render(<PrivacyRequestsContent />);
    const requests = screen.getByRole('region', { name: 'No open requests' });
    expect(
      within(requests).getByRole('heading', { level: 3, name: 'No open requests' })
    ).toBeTruthy();
    const restrictions = screen.getByRole('region', { name: 'No restrictions in force' });
    expect(
      within(restrictions).getByRole('heading', { level: 3, name: 'No restrictions in force' })
    ).toBeTruthy();
    await axeClean(container);
  });

  it('shows no empty state while the requests load or when they fail to load', () => {
    h.list = { data: undefined, isLoading: true, isError: false, error: null };
    const { unmount } = render(<PrivacyRequestsContent />);
    expect(screen.queryByRole('region', { name: 'No open requests' })).toBeNull();
    unmount();
    h.list = { data: undefined, isLoading: false, isError: true, error: { data: {} } };
    render(<PrivacyRequestsContent />);
    expect(screen.getByRole('alert').textContent).toContain('The requests could not be loaded.');
    expect(screen.queryByRole('region', { name: 'No open requests' })).toBeNull();
  });
});

describe('accessibility of validation and focus', () => {
  const describedBy = (el: HTMLElement) => (el.getAttribute('aria-describedby') ?? '').split(' ');
  const describedText = (el: HTMLElement) =>
    describedBy(el)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');

  function expectFieldError(field: HTMLElement, alert: HTMLElement) {
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(alert.id).not.toBe('');
    expect(describedBy(field)).toContain(alert.id);
    expect(document.activeElement).toBe(field);
  }

  const restriction = (blocksMarketing: boolean) => ({
    data: [
      {
        id: 'clhrestrict0000000',
        subjectEmail: 'bob@example.invalid',
        blocksMarketing,
        requestCount: 1,
        since: '2026-10-01T00:00:00.000Z',
      },
    ],
  });

  async function openLog() {
    fireEvent.click(screen.getByRole('button', { name: 'Log a request' }));
    return screen.findByRole('dialog');
  }

  function fillLog(dialog: HTMLElement) {
    fireEvent.change(within(dialog).getByLabelText('Their email address'), {
      target: { value: 'ada@example.invalid' },
    });
    fireEvent.change(within(dialog).getByLabelText('Identity check details'), {
      target: { value: 'Passport checked at the front desk' },
    });
  }

  it('names the offending field in the log dialog, focuses it and keeps the summary alert', async () => {
    render(<PrivacyRequestsContent />);
    const dialog = await openLog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Log request' }));
    const email = within(dialog).getByLabelText('Their email address');
    await waitFor(() => expect(document.activeElement).toBe(email));
    expectFieldError(email, within(dialog).getByRole('alert'));
    expect(within(dialog).getByRole('alert').textContent).toBe('Enter a valid email address.');

    fireEvent.change(email, { target: { value: 'ada@example.invalid' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Log request' }));
    const note = within(dialog).getByLabelText('Identity check details');
    await waitFor(() => expect(document.activeElement).toBe(note));
    expectFieldError(note, within(dialog).getByRole('alert'));
    expect(email.getAttribute('aria-invalid')).toBeNull();
  });

  it('gives the identity note a minimum-length hint of 20 characters', async () => {
    render(<PrivacyRequestsContent />);
    const dialog = await openLog();
    expect(describedText(within(dialog).getByLabelText('Identity check details'))).toContain(
      'At least 20 characters'
    );
  });

  it('shows a 10 character hint on reasons and points the field at its error', async () => {
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Refuse: Erasure/ }));
    const dialog = await screen.findByRole('dialog');
    const reason = within(dialog).getByLabelText('Reason');
    expect(describedText(reason)).toContain('At least 10 characters');
    expect(reason.getAttribute('aria-invalid')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refuse request' }));
    await waitFor(() => expect(document.activeElement).toBe(reason));
    expectFieldError(reason, within(dialog).getByRole('alert'));
    expect(h.mutations.reject!.mutateAsync).not.toHaveBeenCalled();
  });

  it('flags a stop method that is too short, but not an empty one', async () => {
    h.list.data = [request({ type: 'OBJECTION', objectionScope: 'MARKETING' })];
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Complete: Objection/ }));
    const dialog = await screen.findByRole('dialog');
    const stop = within(dialog).getByLabelText('Marketing outside the CRM (optional)');
    expect(describedText(stop)).toContain('At least 10 characters');
    fireEvent.change(within(dialog).getByLabelText('Note for the record'), {
      target: { value: 'Done' },
    });
    fireEvent.change(stop, { target: { value: 'Removed' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete request' }));
    await waitFor(() => expect(document.activeElement).toBe(stop));
    expectFieldError(stop, within(dialog).getByRole('alert'));
    expect(h.mutations.complete!.mutateAsync).not.toHaveBeenCalled();

    fireEvent.change(stop, { target: { value: '' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Complete request' }));
    await waitFor(() => expect(h.mutations.complete!.mutateAsync).toHaveBeenCalled());
  });

  it('flags the reason field in the lift dialog', async () => {
    h.restrictions = restriction(false);
    render(<PrivacyRequestsContent />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Lift the restriction for bob@example.invalid' })
    );
    const dialog = await screen.findByRole('dialog');
    const reason = within(dialog).getByLabelText('Reason');
    expect(describedText(reason)).toContain('At least 10 characters');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lift restriction' }));
    await waitFor(() => expect(document.activeElement).toBe(reason));
    expectFieldError(reason, within(dialog).getByRole('alert'));
  });

  it('moves focus to the Open requests heading after a successful action', async () => {
    h.mutations.reject!.mutateAsync.mockResolvedValue({ restrictionKept: false });
    render(<PrivacyRequestsContent />);
    fireEvent.click(screen.getByRole('button', { name: /^Refuse: Erasure/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: 'Retention duty under SRA rules' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refuse request' }));
    const heading = screen.getByRole('heading', { name: 'Open requests', hidden: true });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(heading.getAttribute('tabindex')).toBe('-1');
  });

  it('moves focus to the Open requests heading after lifting a restriction', async () => {
    h.restrictions = restriction(false);
    render(<PrivacyRequestsContent />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Lift the restriction for bob@example.invalid' })
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: 'Accuracy confirmed with the client' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lift restriction' }));
    const heading = screen.getByRole('heading', { name: 'Open requests', hidden: true });
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it('moves focus to the Open requests heading after logging a request', async () => {
    render(<PrivacyRequestsContent />);
    const dialog = await openLog();
    fillLog(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Log request' }));
    const heading = screen.getByRole('heading', { name: 'Open requests', hidden: true });
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it('keeps the pending log button focusable and ignores presses', async () => {
    h.mutations.logRequest!.isPending = true;
    render(<PrivacyRequestsContent />);
    const dialog = await openLog();
    fillLog(dialog);
    const button = within(dialog).getByRole('button', { name: 'Saving…' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);
    expect(h.mutations.logRequest!.mutateAsync).not.toHaveBeenCalled();
  });

  it('names each Download data button after its request', () => {
    h.list.data = [
      request({ type: 'ACCESS', subjectEmail: 'ada@example.invalid' }),
      request({ id: 'clhsecond0000000000', type: 'ACCESS', subjectEmail: 'bob@example.invalid' }),
    ];
    render(<PrivacyRequestsContent />);
    const buttons = screen.getAllByRole('button', { name: /^Download data: / });
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Download data: Access (a copy of their data) for ada@example.invalid',
      'Download data: Access (a copy of their data) for bob@example.invalid',
    ]);
  });
});

describe('helpers', () => {
  it('offers only the actions that apply', () => {
    expect(actionsFor(request({ status: 'COMPLETED' }) as never)).toEqual([]);
    // A completed access request whose link is still live can still be revoked (codex).
    expect(
      actionsFor(request({ type: 'ACCESS', status: 'COMPLETED', exportLinkActive: true }) as never)
    ).toEqual(['revokeExport']);
    expect(actionsFor(request() as never)).toEqual([
      'complete',
      'extend',
      'cancelErasure',
      'reject',
    ]);
    expect(
      actionsFor(
        request({
          type: 'ACCESS',
          extendedUntil: '2026-12-01',
          exportIssuedAt: '2026-10-02',
          exportLinkActive: true,
        }) as never
      )
    ).toEqual(['completeAccess', 'revokeExport', 'reject']);
    expect(errorCode({ data: { code: 'FORBIDDEN' } })).toBe('FORBIDDEN');
  });

  it('checks a logged request and builds its input', () => {
    const today = new Date().toISOString().slice(0, 10);
    const draft = {
      type: 'OBJECTION' as const,
      email: ' ada@example.invalid ',
      receivedOn: today,
      receivedOnReason: '',
      identityMethod: 'IN_PERSON_ID' as const,
      identityNote: 'Passport checked at the front desk',
      objectionScope: 'MARKETING' as const,
      details: '',
    };
    expect(logRequestProblem(draft)).toBeNull();
    expect(logRequestProblem({ ...draft, email: 'nope' })).toMatchObject({ field: 'email' });
    expect(logRequestProblem({ ...draft, identityNote: 'short' })).toMatchObject({
      field: 'identityNote',
      message: expect.stringMatching(/at least 20/),
    });
    expect(logRequestProblem({ ...draft, receivedOn: '2026-01-01' })).toMatchObject({
      field: 'receivedOnReason',
      message: expect.stringMatching(/logged after/),
    });
    expect(logRequestProblem({ ...draft, receivedOn: '2999-01-01' })).toMatchObject({
      field: 'receivedOn',
    });
    expect(toLogRequestInput(draft)).toEqual({
      type: 'OBJECTION',
      email: 'ada@example.invalid',
      receivedOn: today,
      identityMethod: 'IN_PERSON_ID',
      identityNote: 'Passport checked at the front desk',
      objectionScope: 'MARKETING',
    });
  });

  it('renders the page shell', () => {
    expect(PrivacyRequestsPage().type).toBeDefined();
  });
});
