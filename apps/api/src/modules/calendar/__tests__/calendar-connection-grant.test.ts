/**
 * INT-02: the one check a Google connect makes before it stores a token. Aurora never revokes a Google
 * grant (owner 15/12/2026), so this file has nothing else to test.
 */
import { describe, expect, it, vi } from 'vitest';
import { assertGrantTokenLive } from '../calendar-connection-grant';

describe('assertGrantTokenLive', () => {
  it('passes when Google still accepts the token', async () => {
    const refresh = vi.fn(async () => ({}));

    await expect(assertGrantTokenLive({ refresh }, 'token-x')).resolves.toBeUndefined();
    expect(refresh).toHaveBeenCalledWith('token-x', expect.any(Date));
  });

  it('refuses with a reconnect message when Google revoked the token', async () => {
    const refresh = vi.fn(async () => {
      throw Object.assign(new Error('invalid_grant'), { code: 'TOKEN_REVOKED' });
    });

    await expect(assertGrantTokenLive({ refresh }, 'token-x')).rejects.toThrow(/AUTH_FAILED/);
  });

  it.each(['RATE_LIMITED', 'CONNECT_FAILED'])(
    'LOW temporary-refresh-error-reported-as-revocation: %s is retryable, not a reconnect',
    async (code) => {
      const refresh = vi.fn(async () => {
        throw Object.assign(new Error(code), { code });
      });

      const failure = await assertGrantTokenLive({ refresh }, 'token-x').catch((e) => e);

      expect(failure.message).toMatch(/TEMPORARY/);
      expect(failure.message).not.toMatch(/AUTH_FAILED/);
      expect(failure.code).toBe('SERVICE_UNAVAILABLE');
    }
  );
});
