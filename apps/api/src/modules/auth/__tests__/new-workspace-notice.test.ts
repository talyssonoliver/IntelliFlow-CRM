/**
 * The operator hears about each new workspace: one email to the address in
 * NEW_WORKSPACE_NOTIFY_EMAIL, holding the workspace id, when it was made, the sign-in
 * method, whether the email is verified and the email's domain. No name, no full address,
 * no password or token. Without the setting nothing is sent and one line says so.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  NEW_WORKSPACE_NOTIFY_ENV,
  buildNewWorkspaceNotice,
  notifyOperatorOfNewWorkspace,
  type NewWorkspaceFacts,
} from '../new-workspace-notice';

const OPERATOR = 'ops@aurora.example.invalid';

function facts(overrides: Partial<NewWorkspaceFacts> = {}): NewWorkspaceFacts {
  return {
    tenantId: 'tenant-abc',
    createdAt: new Date('2026-12-25T07:15:00Z'),
    provider: 'email',
    emailVerified: false,
    email: 'sofia.marchetti@brightclean.example.invalid',
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('buildNewWorkspaceNotice', () => {
  it('holds the workspace facts and the email domain only', () => {
    const mail = buildNewWorkspaceNotice(OPERATOR, facts());
    expect(mail.to).toEqual([OPERATOR]);
    expect(mail.subject).toBe('New Aurora workspace');
    expect(mail.textBody).toContain('Workspace: tenant-abc');
    expect(mail.textBody).toContain('Created: 2026-12-25 07:15 UTC');
    expect(mail.textBody).toContain('Sign-in method: email');
    expect(mail.textBody).toContain('Email verified: no');
    expect(mail.textBody).toContain('Email domain: brightclean.example.invalid');
    for (const body of [mail.textBody!, mail.htmlBody!]) {
      expect(body).not.toContain('sofia');
      expect(body).not.toContain('Marchetti');
    }
  });

  it('escapes the facts in the HTML body and copes with a missing email', () => {
    const mail = buildNewWorkspaceNotice(
      OPERATOR,
      facts({ provider: '<b>x</b>', email: undefined, emailVerified: true })
    );
    expect(mail.htmlBody).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(mail.htmlBody).not.toContain('<b>x</b>');
    expect(mail.textBody).toContain('Email domain: none');
    expect(mail.textBody).toContain('Email verified: yes');
  });
});

describe('notifyOperatorOfNewWorkspace', () => {
  it('names the setting', () => {
    expect(NEW_WORKSPACE_NOTIFY_ENV).toBe('NEW_WORKSPACE_NOTIFY_EMAIL');
  });

  it('sends one email when the setting is set', async () => {
    const sendEmail = vi.fn().mockResolvedValue({ isFailure: false });
    const outcome = await notifyOperatorOfNewWorkspace(facts(), {
      env: { NEW_WORKSPACE_NOTIFY_EMAIL: OPERATOR },
      sender: { sendEmail },
    });
    expect(outcome).toBe('sent');
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0]![0].to).toEqual([OPERATOR]);
  });

  it('sends nothing and logs one line when the setting is not set', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const sendEmail = vi.fn();
    const outcome = await notifyOperatorOfNewWorkspace(facts(), {
      env: { NEW_WORKSPACE_NOTIFY_EMAIL: '  ' },
      sender: { sendEmail },
    });
    expect(outcome).toBe('not-configured');
    expect(sendEmail).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0]![0])).toContain('NEW_WORKSPACE_NOTIFY_EMAIL is not set');
    expect(JSON.stringify(info.mock.calls)).not.toContain('brightclean');
  });

  it('says the setting is missing once per process, not once per workspace', async () => {
    vi.resetModules();
    const fresh = await import('../new-workspace-notice.js');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const deps = { env: {}, sender: { sendEmail: vi.fn() } };
    for (const tenantId of ['tenant-1', 'tenant-2', 'tenant-3']) {
      await expect(fresh.notifyOperatorOfNewWorkspace(facts({ tenantId }), deps)).resolves.toBe(
        'not-configured'
      );
    }
    expect(info).toHaveBeenCalledTimes(1);
  });

  it('never throws: a refused or throwing send becomes a log line without addresses', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refused = vi
      .fn()
      .mockResolvedValue({ isFailure: true, error: new Error('Rate limit exceeded') });
    await expect(
      notifyOperatorOfNewWorkspace(facts(), {
        env: { NEW_WORKSPACE_NOTIFY_EMAIL: OPERATOR },
        sender: { sendEmail: refused },
      })
    ).resolves.toBe('failed');
    const throwing = vi.fn().mockRejectedValue(new Error(`boom for ${OPERATOR}`));
    await expect(
      notifyOperatorOfNewWorkspace(facts(), {
        env: { NEW_WORKSPACE_NOTIFY_EMAIL: OPERATOR },
        sender: { sendEmail: throwing },
      })
    ).resolves.toBe('failed');
    expect(warn).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(OPERATOR);
    expect(logged).not.toContain('brightclean');
    expect(warn.mock.calls[0]![1]).toEqual({ reason: 'rate-limited' });
  });

  it('reports a missing sender without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      notifyOperatorOfNewWorkspace(facts(), {
        env: { NEW_WORKSPACE_NOTIFY_EMAIL: OPERATOR },
        sender: undefined,
      })
    ).resolves.toBe('no-sender');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
