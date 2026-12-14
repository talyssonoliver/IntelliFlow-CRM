/**
 * INT-02: the user's calendar connection (ADR-090). A calendar is connected on its own, with its own
 * consent (identity and calendar events only), whatever the user's mail provider is. tenantId and
 * userId are never client-supplied (strict objects).
 */
import { z } from 'zod';

/** Phase 1 connects Google only; the provider list grows with the later phases. */
export const CALENDAR_PROVIDERS = ['GOOGLE'] as const;
export const calendarProviderSchema = z.enum(CALENDAR_PROVIDERS);

export const calendarOauthStartInputSchema = z
  .object({ provider: calendarProviderSchema })
  .strict();
export type CalendarOauthStartInput = z.infer<typeof calendarOauthStartInputSchema>;

export const calendarOauthCompleteInputSchema = z
  .object({
    provider: calendarProviderSchema,
    code: z.string().min(1).max(4096),
    state: z.string().min(16).max(256),
  })
  .strict();
export type CalendarOauthCompleteInput = z.infer<typeof calendarOauthCompleteInputSchema>;

/**
 * The prefix the calendar flow puts on its OAuth state, so the shared callback page can tell it from
 * mail. The dot is outside the base64url alphabet of the random part, so no mail state can start with it.
 */
export const CALENDAR_STATE_PREFIX = 'cal.';
/** States issued before the dot: `cal_` plus 43 base64url characters. Still accepted while they are in flight. */
export const LEGACY_CALENDAR_STATE_PREFIX = 'cal_';
export const LEGACY_CALENDAR_STATE_LENGTH = 47;

/**
 * What the settings page shows: ON (syncing), NEEDS_RECONNECT (Google refused the access, or the
 * connection lacks what the sync needs), or NOT_CONNECTED.
 */
export type CalendarConnectionState = 'ON' | 'NEEDS_RECONNECT' | 'NOT_CONNECTED';

export interface CalendarConnectionDto {
  state: CalendarConnectionState;
  provider: (typeof CALENDAR_PROVIDERS)[number] | null;
  /** The connected Google account's address; null when not connected. */
  accountAddress: string | null;
  /** When the sync last finished a round (ISO); null before the first. */
  syncedAt: string | null;
}

export interface CalendarConnectionOverviewDto {
  connection: CalendarConnectionDto;
  /** True when the Google client is configured on this server, so Connect can be offered. */
  googleAvailable: boolean;
}
