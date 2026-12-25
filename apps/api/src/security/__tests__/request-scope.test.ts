/**
 * Request scope: whose rows the container's services may touch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyRequestScope,
  createRequestScopedPrisma,
  getRequestScope,
  MissingRequestScopeError,
  runAsSystem,
  runInRequestScope,
} from '../request-scope';

const byId = { where: { id: 'lead-1' } };
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

describe('request scope', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('adds the tenant to an operation on a tenant-owned model', () => {
    const args = runInRequestScope('tenant-a', () => applyRequestScope('Lead', 'findUnique', byId));
    expect(args).toEqual({ where: { id: 'lead-1', AND: [{ tenantId: 'tenant-a' }] } });
  });

  it('leaves marked system work as it is', () => {
    expect(runAsSystem('timer', () => applyRequestScope('Lead', 'findUnique', byId))).toBe(byId);
  });

  it('refuses and logs tenant data when nobody said on whose behalf', () => {
    expect(() => applyRequestScope('Lead', 'findUnique', byId)).toThrow(MissingRequestScopeError);
    expect(console.error).toHaveBeenCalledWith(
      '[request-scope] refused:',
      expect.stringContaining('Lead.findUnique')
    );
  });

  it('does not refuse a model that no tenant owns', () => {
    expect(applyRequestScope('Tenant', 'findUnique', byId)).toBe(byId);
  });

  it('needs a tenant id', () => {
    expect(() => runInRequestScope('', () => null)).toThrow('tenantId is required');
  });

  it('keeps two requests apart while both are waiting', async () => {
    const request = (tenantId: string) =>
      runInRequestScope(tenantId, async () => {
        const seen: unknown[] = [getRequestScope()];
        await tick();
        seen.push(getRequestScope());
        await Promise.all([tick(), tick()]);
        seen.push(getRequestScope());
        return seen;
      });
    const [a, b] = await Promise.all([request('tenant-a'), request('tenant-b')]);
    expect(a).toEqual(Array(3).fill({ kind: 'tenant', tenantId: 'tenant-a' }));
    expect(b).toEqual(Array(3).fill({ kind: 'tenant', tenantId: 'tenant-b' }));
  });

  it('still applies to work the request started and did not wait for', async () => {
    let late: Promise<unknown> = Promise.resolve();
    await runInRequestScope('tenant-a', async () => {
      late = tick().then(() => applyRequestScope('Lead', 'findUnique', byId));
    });
    expect(getRequestScope()).toBeUndefined();
    await expect(late).resolves.toMatchObject({ where: { AND: [{ tenantId: 'tenant-a' }] } });
  });

  it('applies the scope of the call, not of the moment the client was built', async () => {
    type Hook = (p: Record<string, unknown>) => Promise<unknown>;
    let hook: Hook | undefined;
    const base = {
      $extends: (ext: { query: { $allModels: { $allOperations: Hook } } }) => {
        hook = ext.query.$allModels.$allOperations;
        return base;
      },
    };
    createRequestScopedPrisma(base as never);
    const query = vi.fn(async (args: unknown) => args);
    const call = () => hook!({ model: 'Lead', operation: 'findUnique', args: byId, query });

    await expect(runInRequestScope('tenant-b', call)).resolves.toMatchObject({
      where: { AND: [{ tenantId: 'tenant-b' }] },
    });
    query.mockClear();
    await expect(call()).rejects.toThrow(MissingRequestScopeError);
    expect(query).not.toHaveBeenCalled();
  });
});
