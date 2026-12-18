import { beforeEach, describe, expect, it, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
  const bucketApi = { remove: vi.fn() };
  return { bucketApi, from: vi.fn(() => bucketApi) };
});

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({ storage: storageMock })),
}));

import { SupabaseStorageAdapter } from '../SupabaseStorageAdapter';

describe('SupabaseStorageAdapter.deleteFromPrimary (PG-074)', () => {
  const adapter = () => new SupabaseStorageAdapter('http://localhost:54321', 'k');

  beforeEach(() => {
    vi.clearAllMocks();
    storageMock.from.mockReturnValue(storageMock.bucketApi);
    storageMock.bucketApi.remove.mockResolvedValue({ data: [], error: null });
  });

  it('removes the object from the primary bucket', async () => {
    await expect(adapter().deleteFromPrimary('tenant-a', 'tenant-a/hash-1')).resolves.toBe(true);
    expect(storageMock.from).toHaveBeenCalledWith('case-documents');
    expect(storageMock.bucketApi.remove).toHaveBeenCalledWith(['tenant-a/hash-1']);
  });

  it('refuses a key outside the tenant or with traversal, without calling storage', async () => {
    await expect(adapter().deleteFromPrimary('tenant-a', 'tenant-b/hash-1')).resolves.toBe(false);
    await expect(adapter().deleteFromPrimary('tenant-a', 'tenant-a/../tenant-b/x')).resolves.toBe(
      false
    );
    expect(storageMock.bucketApi.remove).not.toHaveBeenCalled();
  });

  it('answers false, and does not throw, when storage fails', async () => {
    storageMock.bucketApi.remove.mockResolvedValueOnce({ data: null, error: { message: 'down' } });
    await expect(adapter().deleteFromPrimary('tenant-a', 'tenant-a/h')).resolves.toBe(false);
    storageMock.bucketApi.remove.mockRejectedValueOnce(new Error('network'));
    await expect(adapter().deleteFromPrimary('tenant-a', 'tenant-a/h')).resolves.toBe(false);
  });
});
