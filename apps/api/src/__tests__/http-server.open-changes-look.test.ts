/**
 * startApiServer starts the look at open plan changes itself: the background jobs run in the worker,
 * which has no Stripe key (#1697). createApiServer never does.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const look = vi.hoisted(() => ({
  stop: vi.fn(),
  startOpenChangesLook: vi.fn(),
  openChangesIntervalFromEnv: vi.fn(() => 3_600_000),
  lookAtOpenChanges: vi.fn(async () => undefined),
  lookAtPurchases: vi.fn(async () => undefined),
}));
vi.mock('../modules/billing/open-changes-look', () => look);
vi.mock('../container', () => ({ container: {}, containerReady: Promise.resolve() }));

import { createApiServer, startApiServer } from '../http-server';
import { getRequestScope } from '../security/request-scope';

describe('the look at open plan changes', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('is not started by createApiServer', () => {
    createApiServer();
    expect(look.startOpenChangesLook).not.toHaveBeenCalled();
  });

  it('is started by the api although the background jobs are off, and ends with it', async () => {
    vi.stubEnv('API_BACKGROUND_JOBS', 'off');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    look.startOpenChangesLook.mockReturnValue(look.stop);
    const server = startApiServer({ port: 0 });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    expect(look.openChangesIntervalFromEnv).toHaveBeenCalledWith(process.env);
    const { intervalMs, run } = look.startOpenChangesLook.mock.calls[0]![0];
    expect(intervalMs).toBe(3_600_000);

    // It is about every workspace, so it says that the system asks.
    let scope: unknown;
    look.lookAtOpenChanges.mockImplementationOnce(async () => {
      scope = getRequestScope();
    });
    await run();
    expect(look.lookAtPurchases).toHaveBeenCalledOnce();
    expect(scope).toEqual({ kind: 'system', reason: 'open plan changes' });

    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(look.stop).toHaveBeenCalledOnce();
  });
});
