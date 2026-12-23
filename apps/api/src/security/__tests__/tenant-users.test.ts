import { describe, expect, it, vi } from 'vitest';
import { assertTenantUsers } from '../tenant-users';

const db = (count: number) => ({ user: { count: vi.fn().mockResolvedValue(count) } });

describe('assertTenantUsers', () => {
  it('accepts users of the tenant and asks for each id once', async () => {
    const client = db(2);
    await assertTenantUsers(client, 'tenant-a', ['u1', 'u2', 'u1', null, undefined]);
    expect(client.user.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: { in: ['u1', 'u2'] } }),
    });
  });

  it('answers NOT_FOUND when one of them is not', async () => {
    await expect(assertTenantUsers(db(1), 'tenant-a', ['u1', 'u2'])).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'User not found',
    });
  });

  it('asks nothing when there is no id', async () => {
    const client = db(0);
    await assertTenantUsers(client, 'tenant-a', [null, undefined]);
    expect(client.user.count).not.toHaveBeenCalled();
  });
});
