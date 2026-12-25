/**
 * The request limit of calls from our own services and of public calls, as production applies it.
 */
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTRPCRouter, publicProcedure, serviceProcedure } from '../trpc';
import { RATE_LIMIT_TIERS } from '../middleware/rate-limit';
import { getRequestScope } from '../security/request-scope';
import { createTestContext } from '../test/setup';

const router = createTRPCRouter({
  service: serviceProcedure((ctx) => {
    if (ctx.req?.headers.get('authorization') !== 'Bearer right') {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid bearer token' });
    }
  }).query(() => 'ok'),
  serviceScope: serviceProcedure(() => undefined).query(() => getRequestScope()),
  openScope: publicProcedure.query(() => getRequestScope()),
  open: publicProcedure.query(() => 'ok'),
});

const callerFrom = (ip: string, bearer?: string) => {
  const headers = new Headers({ 'x-real-ip': ip });
  if (bearer) headers.set('authorization', `Bearer ${bearer}`);
  return router.createCaller(
    createTestContext({ user: null, req: { headers } as unknown as Request }) as never
  );
};

describe('request limits in production without a shared store', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('RATE_LIMIT_REDIS_URL', '');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('lets a service with the right secret send more than the public limit', async () => {
    const caller = callerFrom('192.0.2.10', 'right');
    for (let i = 0; i < RATE_LIMIT_TIERS.PUBLIC.limit * 3; i++) {
      await expect(caller.service()).resolves.toBe('ok');
    }
  });

  it('runs both kinds of call as system work, which passes the workspace itself', async () => {
    const caller = callerFrom('192.0.2.14');
    await expect(caller.serviceScope()).resolves.toMatchObject({ kind: 'system' });
    await expect(caller.openScope()).resolves.toMatchObject({ kind: 'system' });
  });

  it('counts wrong secrets towards the public limit', async () => {
    const caller = callerFrom('192.0.2.11', 'wrong');
    for (let i = 0; i < RATE_LIMIT_TIERS.PUBLIC.limit; i++) {
      await expect(caller.service()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
    await expect(caller.service()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('limits public calls per address', async () => {
    const caller = callerFrom('192.0.2.12');
    for (let i = 0; i < RATE_LIMIT_TIERS.PUBLIC.limit; i++) await caller.open();
    await expect(caller.open()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await expect(callerFrom('192.0.2.13').open()).resolves.toBe('ok');
  });
});
