/**
 * TaskForm Component Tests (PG-136)
 *
 * Tests for create/edit task form Sheet with validation and entity search.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { TaskForm } from '../TaskForm';

// Mock Sheet components to render inline (no portal)
vi.mock('@intelliflow/ui', () => ({
  toast: vi.fn(),
  Sheet: ({ children, open }: any) =>
    open ? <div data-testid="sheet-root">{children}</div> : null,
  SheetContent: ({ children, ...props }: any) => (
    <dialog open aria-modal="true" aria-label={props['aria-label']} data-testid="sheet-content">
      {children}
    </dialog>
  ),
  SheetTitle: ({ children }: any) => <h2>{children}</h2>,
  SheetDescription: ({ children }: any) => <p>{children}</p>,
}));

vi.mock('@intelliflow/domain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@intelliflow/domain')>()),
  TASK_STATUSES: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'] as const,
  TASK_PRIORITIES: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const,
}));

vi.mock('@/hooks/useCalendarVisibility', () => {
  const mockValue = {
    calendars: [],
    toggle: vi.fn(),
    isVisible: () => true,
    addCalendar: vi.fn(),
    removeCalendar: vi.fn(),
    dbCalendars: [],
  };
  return {
    useCalendarVisibility: () => mockValue,
    useCalendarVisibilityOptional: () => mockValue,
  };
});

// Mock EntitySearchField
vi.mock('../EntitySearchField', () => ({
  EntitySearchField: ({ entityType, value, valueName }: any) => (
    <div data-testid={`entity-search-${entityType}`}>
      {value ? valueName : `Search ${entityType}`}
    </div>
  ),
}));

describe('TaskForm', () => {
  const onClose = vi.fn();
  const onSubmit = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders nothing when open is false', () => {
    const { container } = render(
      <TaskForm open={false} onClose={onClose} onSubmit={onSubmit} mode="create" />
    );

    expect(container.innerHTML).toBe('');
  });

  it('renders create form when open', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    expect(screen.getByText('New Task')).toBeInTheDocument();
    expect(screen.getByLabelText(/title/i)).toBeInTheDocument();
  });

  it('renders edit form title', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="edit" />);

    expect(screen.getByText('Edit Task')).toBeInTheDocument();
  });

  it('renders all form fields', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    expect(screen.getByLabelText(/title/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/description/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/due date/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/priority/i)).toBeInTheDocument();
  });

  it('shows status field only in edit mode', () => {
    const { rerender } = render(
      <TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />
    );

    expect(screen.queryByLabelText(/status/i)).not.toBeInTheDocument();

    rerender(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="edit" />);

    expect(screen.getByLabelText(/status/i)).toBeInTheDocument();
  });

  it('renders entity type radio buttons', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    expect(screen.getByText('None')).toBeInTheDocument();
    expect(screen.getByText('Lead')).toBeInTheDocument();
    expect(screen.getByText('Contact')).toBeInTheDocument();
    expect(screen.getByText('Opportunity')).toBeInTheDocument();
  });

  it('validates required title field', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    const submitBtn = screen.getByText('Create Task');
    fireEvent.click(submitBtn);

    expect(screen.getByText('Title is required')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('validates title max length', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    const titleInput = screen.getByLabelText(/title/i);
    fireEvent.change(titleInput, { target: { value: 'a'.repeat(201) } });

    const submitBtn = screen.getByText('Create Task');
    fireEvent.click(submitBtn);

    expect(screen.getByText('Title must be 200 characters or less')).toBeInTheDocument();
  });

  it('calls onSubmit with valid form data', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    const titleInput = screen.getByLabelText(/title/i);
    fireEvent.change(titleInput, { target: { value: 'New Task' } });

    const submitBtn = screen.getByText('Create Task');
    fireEvent.click(submitBtn);

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'New Task',
        priority: 'MEDIUM',
        status: 'PENDING',
      })
    );
  });

  it('calls onClose when Cancel is clicked', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    fireEvent.click(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalled();
  });

  it('populates form with initialData in edit mode', () => {
    render(
      <TaskForm
        open={true}
        onClose={onClose}
        onSubmit={onSubmit}
        mode="edit"
        initialData={{
          title: 'Existing Task',
          description: 'Existing description',
          priority: 'HIGH' as any,
        }}
      />
    );

    expect(screen.getByDisplayValue('Existing Task')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Existing description')).toBeInTheDocument();
  });

  it('renders Save Changes button in edit mode', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="edit" />);

    expect(screen.getByText('Save Changes')).toBeInTheDocument();
  });

  it('has accessible dialog role', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
  });

  it('shows EntitySearchField when entity type is not none', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    // Initially "none" is selected, no search field
    expect(screen.queryByTestId('entity-search-lead')).not.toBeInTheDocument();

    // Select "Lead"
    fireEvent.click(screen.getByDisplayValue('lead'));
    expect(screen.getByTestId('entity-search-lead')).toBeInTheDocument();
  });

  it('updates description field via onChange', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);
    const desc = screen.getByLabelText(/description/i);
    fireEvent.change(desc, { target: { value: 'Updated description' } });
    expect(desc).toHaveValue('Updated description');
  });

  it('updates due date field via onChange', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);
    const dueDate = screen.getByLabelText(/due date/i);
    fireEvent.change(dueDate, { target: { value: '2026-06-15' } });
    expect(dueDate).toHaveValue('2026-06-15');
  });

  it('updates priority field via onChange', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);
    const priority = screen.getByLabelText(/priority/i);
    fireEvent.change(priority, { target: { value: 'URGENT' } });
    expect(priority).toHaveValue('URGENT');
  });

  it('updates status field in edit mode', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="edit" />);
    const status = screen.getByLabelText(/status/i);
    fireEvent.change(status, { target: { value: 'IN_PROGRESS' } });
    expect(status).toHaveValue('IN_PROGRESS');
  });

  it('switches entity type from none to contact and back', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    // Select Contact
    fireEvent.click(screen.getByDisplayValue('contact'));
    expect(screen.getByTestId('entity-search-contact')).toBeInTheDocument();

    // Switch back to None
    fireEvent.click(screen.getByDisplayValue('none'));
    expect(screen.queryByTestId('entity-search-contact')).not.toBeInTheDocument();
  });

  it('submits form with all fields filled', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

    fireEvent.change(screen.getByLabelText(/title/i), { target: { value: 'Complete Task' } });
    fireEvent.change(screen.getByLabelText(/description/i), { target: { value: 'Full desc' } });
    fireEvent.change(screen.getByLabelText(/due date/i), { target: { value: '2026-07-01' } });
    fireEvent.change(screen.getByLabelText(/priority/i), { target: { value: 'HIGH' } });

    fireEvent.click(screen.getByText('Create Task'));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Complete Task',
        description: 'Full desc',
        dueDate: '2026-07-01',
        priority: 'HIGH',
      })
    );
  });

  it('shows EntitySearchField for opportunity', () => {
    render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);
    fireEvent.click(screen.getByDisplayValue('opportunity'));
    expect(screen.getByTestId('entity-search-opportunity')).toBeInTheDocument();
  });

  describe('Remind me (PG-081)', () => {
    it('offers default, off, 15 minutes, 1 hour and 1 day, defaulting to the tenant default', () => {
      render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

      const select = screen.getByLabelText('Remind me') as HTMLSelectElement;
      expect(select.tagName).toBe('SELECT');
      expect(Array.from(select.options).map((o) => o.text)).toEqual([
        'Use my default',
        'Off',
        '15 minutes before',
        '1 hour before',
        '1 day before',
      ]);
      expect(select.value).toBe('');
    });

    it('is described by a hint that says it needs a due date', () => {
      render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

      const select = screen.getByLabelText('Remind me');
      const hint = document.getElementById(select.getAttribute('aria-describedby') ?? '');
      expect(hint).not.toBeNull();
      expect(hint?.textContent).toMatch(/needs a due date/i);
    });

    it('submits the chosen reminder', () => {
      render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

      fireEvent.change(screen.getByLabelText(/title/i), { target: { value: 'Call Acme' } });
      fireEvent.change(screen.getByLabelText('Remind me'), { target: { value: '15' } });
      fireEvent.click(screen.getByText('Create Task'));

      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ reminder: '15' }));
    });

    it('submits "default" as an empty value when nothing was chosen', () => {
      render(<TaskForm open={true} onClose={onClose} onSubmit={onSubmit} mode="create" />);

      fireEvent.change(screen.getByLabelText(/title/i), { target: { value: 'Call Acme' } });
      fireEvent.click(screen.getByText('Create Task'));

      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ reminder: '' }));
    });

    it('shows a task that turned reminders off as Off', () => {
      render(
        <TaskForm
          open={true}
          onClose={onClose}
          onSubmit={onSubmit}
          mode="edit"
          initialData={{ title: 'Quiet task', reminder: '0' }}
        />
      );

      expect((screen.getByLabelText('Remind me') as HTMLSelectElement).value).toBe('0');
    });

    it('keeps an offset the presets do not cover, so editing never silently changes it', () => {
      render(
        <TaskForm
          open={true}
          onClose={onClose}
          onSubmit={onSubmit}
          mode="edit"
          initialData={{ title: 'Odd task', reminder: '120' }}
        />
      );

      const select = screen.getByLabelText('Remind me') as HTMLSelectElement;
      expect(select.value).toBe('120');
      expect(Array.from(select.options).map((o) => o.text)).toContain('2 hours before');
    });
  });
});
