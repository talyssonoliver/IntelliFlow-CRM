/**
 * INT-02 (round 9, google-write-retry-after-disconnect): a write asks its guard before EVERY HTTP attempt,
 * the retry after a rate limit included. A disconnect that lands during the retry delay stops the write:
 * nothing is sent with the old access token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OAuthTokens } from '@intelliflow/application';
import { GoogleCalendarAdapter } from '../google/client';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const appointment = (): any => ({
  id: { value: '550e8400-e29b-41d4-a716-446655440000' },
  title: 'Site visit',
  description: null,
  location: null,
  startTime: new Date('2025-01-15T10:00:00Z'),
  endTime: new Date('2025-01-15T11:00:00Z'),
  isCancelled: false,
  status: 'SCHEDULED',
  attendeeIds: [],
  organizerId: 'user-123',
  timeSlot: {
    startTime: new Date('2025-01-15T10:00:00Z'),
    endTime: new Date('2025-01-15T11:00:00Z'),
  },
});

const rateLimited = () => ({
  ok: false,
  status: 429,
  json: async () => ({ error: { details: [{ metadata: { retryAfterSeconds: '1' } }] } }),
});

describe('the attempt guard of a Google write', () => {
  let adapter: GoogleCalendarAdapter;
  const tokens = {
    accessToken: 'access-token-placeholder',
    refreshToken: '',
    expiresAt: new Date('2025-01-15T12:00:00Z'),
    scope: [],
    tokenType: 'Bearer',
  } as OAuthTokens;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-15T10:00:00Z'));
    adapter = new GoogleCalendarAdapter({
      oauthConfig: { clientId: 'id', clientSecret: 'secret', redirectUri: 'http://x', scopes: [] },
      calendarId: 'primary',
      apiBaseUrl: 'https://calendar.example.invalid/v3',
    });
  });
  afterEach(() => vi.useRealTimers());

  /** Lets the first attempt through; the guard says no before the retry. */
  const guardThatClosesAfterOne = () => {
    let asked = 0;
    return { guard: vi.fn(async () => ++asked <= 1), asked: () => asked };
  };

  it('createEvent: the retry after a 429 is not sent once the guard says no', async () => {
    mockFetch.mockResolvedValue(rateLimited());
    const { guard } = guardThatClosesAfterOne();

    const pending = adapter.createEvent(tokens, appointment(), 'key-1', { eventId: 'evt1', guard });
    await vi.advanceTimersByTimeAsync(300_000);
    const result = await pending;

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(result.isFailure).toBe(true);
    expect((result as any).error.code).toBe('CALENDAR_WRITE_ABANDONED');
  });

  it('patchEvent: the retry after a 429 is not sent once the guard says no', async () => {
    mockFetch.mockResolvedValue(rateLimited());
    const { guard } = guardThatClosesAfterOne();

    const pending = adapter.patchEvent(tokens, 'evt1', appointment(), undefined, guard);
    await vi.advanceTimersByTimeAsync(300_000);
    const result = await pending;

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect((result as any).error.code).toBe('CALENDAR_WRITE_ABANDONED');
  });

  it('deleteEvent: nothing is sent at all when the guard says no at the first attempt', async () => {
    const guard = vi.fn(async () => false);

    const result = await adapter.deleteEvent(tokens, 'evt1', guard);

    expect(mockFetch).not.toHaveBeenCalled();
    expect((result as any).error.code).toBe('CALENDAR_WRITE_ABANDONED');
  });

  it('without a guard a write behaves as before (retries after a 429)', async () => {
    mockFetch
      .mockResolvedValueOnce(rateLimited())
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 'evt1' }) });

    const pending = adapter.patchEvent(tokens, 'evt1', appointment());
    await vi.advanceTimersByTimeAsync(300_000);
    await pending;

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
