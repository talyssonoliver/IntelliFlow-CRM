/**
 * MVP-011 KPI: of the mail received from people the CRM already knows, how much is linked to them?
 *
 * A labelled corpus of 230 invented messages (invented names, *.example.invalid addresses) is run
 * through the real sync engine (matching, enquiry rules, automation guard, the log line). Every
 * message has a label saying what a person would expect to happen to it; the test compares what
 * happened to the label, and asserts the known-sender match rate (the KPI) is above 90%.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const tokens = vi.hoisted(() => ({
  getOAuthAccess: vi.fn(),
  hasOAuthClient: vi.fn((..._args: unknown[]) => true),
}));
vi.mock('../mailbox-transport', () => ({
  getOAuthAccess: tokens.getOAuthAccess,
  hasOAuthClient: tokens.hasOAuthClient,
  oauthClientEnvNames: () => [],
}));

import { runInboxSync } from '../outlook-inbox-sync';
import { matchStatsOf, mergeMatchStats, type MatchStats } from '../mail-sync-report';
import { anyoneRestricted, counterparty, plusAliasOf, withoutPlusTag } from '../mail-sync-match';
import type { SyncedMessage } from '../mail-sync-reader';
import { TENANT, mail, round, setup } from './inbox-sync-harness';

const OWN = 'me@shop.example.invalid';
const OWNER = 'user-1';
const FIRST = ['Ada', 'Bram', 'Cora', 'Dev', 'Elif', 'Finn', 'Gita', 'Hugo', 'Ines', 'Jon'];
const LAST = ['Marlowe', 'Okafor', 'Lindqvist', 'Haddad', 'Tanaka', 'Moreau', 'Quill', 'Ruiz'];

type Label =
  | 'known-contact'
  | 'known-lead'
  | 'known-contact-mixed-case'
  | 'known-lead-mixed-case'
  | 'known-contact-plus-tag'
  | 'known-contact-shared-inbox'
  | 'new-enquirer'
  | 'automated'
  | 'own-address'
  | 'someone-elses-contact';

interface Case {
  label: Label;
  message: SyncedMessage;
  /** The id the mail must be linked to; null when it must not be linked to anyone known. */
  linkedTo: string | null;
}

/** A tenant's CRM: contacts and leads (some owned by another user), and the labelled mail. */
function buildCorpus() {
  const contacts: Array<{ id: string; email: string; ownerId: string }> = [];
  const leads: Array<{ id: string; email: string; ownerId: string }> = [];
  const person = (n: number) => ({
    name: `${FIRST[n % FIRST.length]} ${LAST[Math.floor(n / FIRST.length) % LAST.length]}`,
    slug: `${FIRST[n % FIRST.length]}.${LAST[Math.floor(n / FIRST.length) % LAST.length]}${n}`.toLowerCase(),
  });
  for (let n = 0; n < 60; n++) {
    contacts.push({
      id: `contact-${n}`,
      // Contacts 40-51 write from a public provider where +tags reach the same mailbox.
      email:
        n >= 40 && n < 52
          ? `${person(n).slug}@gmail.com`
          : `${person(n).slug}@client${n % 12}.example.invalid`,
      ownerId: OWNER,
    });
  }
  for (let n = 0; n < 40; n++) {
    leads.push({
      id: `lead-${n}`,
      email: `${person(100 + n).slug}@prospect${n % 9}.example.invalid`,
      ownerId: OWNER,
    });
  }
  // A shared inbox that is a known contact, and contacts and leads another user owns.
  contacts.push({ id: 'contact-shared', email: 'info@trade.example.invalid', ownerId: OWNER });
  contacts.push({
    id: 'contact-other',
    email: 'zed.other@elsewhere.example.invalid',
    ownerId: 'user-2',
  });

  const cases: Case[] = [];
  let seq = 0;
  const add = (label: Label, from: string, linkedTo: string | null, name: string) => {
    seq += 1;
    cases.push({
      label,
      linkedTo,
      message: mail({
        providerMessageId: `corpus-${seq}`,
        internetMessageId: `<corpus-${seq}@mail.example.invalid>`,
        conversationId: `conv-${seq}`,
        subject: `Question ${seq} about the job`,
        fromAddress: from,
        fromName: name,
        to: [OWN],
        receivedAt: new Date(Date.UTC(2026, 10, 1 + (seq % 14), 9, seq % 60)),
      }),
    });
  };

  // 60 contacts write once, 20 of them again (80), then 40 lead mails.
  contacts.slice(0, 60).forEach((c, n) => add('known-contact', c.email, c.id, person(n).name));
  contacts.slice(0, 20).forEach((c, n) => add('known-contact', c.email, c.id, person(n).name));
  leads.forEach((l, n) => add('known-lead', l.email, l.id, person(100 + n).name));
  leads.slice(0, 20).forEach((l, n) => add('known-lead', l.email, l.id, person(100 + n).name));
  // The same people, as their mail program writes the address: capital letters.
  contacts
    .slice(20, 40)
    .forEach((c, n) =>
      add(
        'known-contact-mixed-case',
        c.email.replace(/^./, (x) => x.toUpperCase()).replace('@client', '@Client'),
        c.id,
        person(20 + n).name
      )
    );
  leads
    .slice(20, 30)
    .forEach((l, n) =>
      add('known-lead-mixed-case', l.email.toUpperCase(), l.id, person(120 + n).name)
    );
  // Plus-addressing on a public provider that delivers name+tag@ to name@: still the same person.
  contacts
    .slice(40, 52)
    .forEach((c, n) =>
      add('known-contact-plus-tag', c.email.replace('@', '+invoices@'), c.id, person(40 + n).name)
    );
  // A shared inbox the tenant has as a contact.
  for (let n = 0; n < 4; n++)
    add('known-contact-shared-inbox', 'info@trade.example.invalid', 'contact-shared', 'Trade Desk');
  // Strangers who write like a person: new enquiries.
  for (let n = 0; n < 30; n++)
    add(
      'new-enquirer',
      `${person(200 + n).slug}@newco${n}.example.invalid`,
      null,
      person(200 + n).name
    );
  // Machines.
  for (const local of [
    'no-reply',
    'noreply',
    'mailer-daemon',
    'postmaster',
    'notifications',
    'donotreply',
  ]) {
    for (let n = 0; n < 3; n++)
      add('automated', `${local}@service${n}.example.invalid`, null, 'Service');
  }
  // The mailbox's own address, and a contact only another user may see.
  for (let n = 0; n < 4; n++) add('own-address', OWN, null, 'Me');
  for (let n = 0; n < 4; n++)
    add('someone-elses-contact', 'zed.other@elsewhere.example.invalid', null, 'Zed Other');
  return { contacts, leads, cases };
}

const KNOWN: ReadonlySet<Label> = new Set([
  'known-contact',
  'known-lead',
  'known-contact-mixed-case',
  'known-lead-mixed-case',
  'known-contact-plus-tag',
  'known-contact-shared-inbox',
]);

async function runCorpus() {
  const { contacts, leads, cases } = buildCorpus();
  const harness = setup({
    mailbox: { accountAddress: OWN, fromAddress: OWN },
    rounds: [round({ messages: cases.map((c) => c.message) })],
  });
  const prisma = harness.prisma as any;
  const visible = (rows: typeof contacts, where: any) =>
    rows.find(
      (r) =>
        r.email.toLowerCase() === String(where.email?.equals ?? '').toLowerCase() &&
        (!where.ownerId || r.ownerId === where.ownerId)
    );
  prisma.contact.findFirst = vi.fn(async ({ where }: any) => {
    const hit = visible(contacts, where);
    return hit ? { id: hit.id } : null;
  });
  prisma.lead.findFirst = vi.fn(async ({ where }: any) => {
    const hit = visible(leads, where);
    return hit ? { id: hit.id } : null;
  });
  prisma.emailMailbox.findMany = vi.fn(async () => [{ accountAddress: OWN, fromAddress: OWN }]);
  prisma.dsarRequest = { findFirst: vi.fn(async () => null) };
  prisma.leadNote = { create: vi.fn(async () => ({})) };
  prisma.$executeRaw = vi.fn(async () => 1);
  let made = 0;
  harness.deps.createLead = (async (props: any) => {
    made += 1;
    leads.push({ id: `new-lead-${made}`, email: props.email, ownerId: props.ownerId });
    return { isFailure: false, value: { id: { value: `new-lead-${made}` } } };
  }) as never;

  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await runInboxSync(harness.deps);

  // What each mail was linked to, by its provider message id.
  const linkedBy = new Map<string, string | null>();
  for (const [call] of prisma.emailRecord.create.mock.calls as any[][]) {
    const data = call.data;
    linkedBy.set(data.providerMessageId, data.contactId ?? data.metadata?.leadId ?? null);
  }
  const line = info.mock.calls.find((c) => c[0] === '[email] inbox sync done')?.[1] as any;
  return { cases, linkedBy, line, createdLeads: made };
}

describe('known-sender match rate over a labelled corpus (MVP-011 KPI)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tokens.getOAuthAccess.mockResolvedValue({ accessToken: 'access-for-tests', tokenVersion: 0 });
    tokens.hasOAuthClient.mockReturnValue(true);
  });

  it('has at least 200 labelled messages, most of them from known senders', () => {
    const { cases } = buildCorpus();
    expect(cases.length).toBeGreaterThanOrEqual(200);
    expect(cases.filter((c) => KNOWN.has(c.label)).length).toBeGreaterThan(100);
  });

  it('links more than 90% of the mail from known senders to the right contact or lead', async () => {
    const { cases, linkedBy } = await runCorpus();
    const known = cases.filter((c) => KNOWN.has(c.label));
    const right = known.filter((c) => linkedBy.get(c.message.providerMessageId) === c.linkedTo);
    const rate = right.length / known.length;

    // 186 known-sender mails: every one reaches its person (before the plus-tag fix: 174, 93.5%).
    expect(known.length).toBeGreaterThanOrEqual(150);
    expect(rate).toBeGreaterThan(0.9);
  });

  it('links every known sender to the right person, whatever the letter case or plus tag', async () => {
    const { cases, linkedBy } = await runCorpus();
    for (const c of cases.filter((x) => KNOWN.has(x.label))) {
      expect(linkedBy.get(c.message.providerMessageId), c.label).toBe(c.linkedTo);
    }
  });

  it('opens a lead for each new enquirer, and logs nothing for machines or the mailbox itself', async () => {
    const { cases, linkedBy, createdLeads } = await runCorpus();
    const enquirers = cases.filter((c) => c.label === 'new-enquirer');
    // One more lead: a contact only another user owns is, to this mailbox's owner, a new enquiry.
    expect(createdLeads).toBe(enquirers.length + 1);
    for (const c of enquirers) {
      expect(linkedBy.get(c.message.providerMessageId), c.label).toMatch(/^new-lead-/);
    }
    for (const c of cases.filter((x) => ['automated', 'own-address'].includes(x.label))) {
      expect(linkedBy.has(c.message.providerMessageId), c.label).toBe(false);
    }
  });

  it('never links mail to a contact that only another user can see', async () => {
    const { cases, linkedBy } = await runCorpus();
    for (const c of cases.filter((x) => x.label === 'someone-elses-contact')) {
      expect(linkedBy.get(c.message.providerMessageId)).not.toBe('contact-other');
    }
  });

  it('counts, per tenant, mail linked to a known sender, new enquiries and skipped mail', async () => {
    const { cases, line } = await runCorpus();
    const count = (labels: Label[]) => cases.filter((c) => labels.includes(c.label)).length;
    const others = count(['someone-elses-contact']);
    expect(line.tenantId).toBe(TENANT);
    expect(line.match).toEqual({
      // The first mail of a contact only another user owns opens a lead; its later mail lands on it.
      linked: cases.filter((c) => KNOWN.has(c.label)).length + others - 1,
      enquiries: count(['new-enquirer']) + 1,
      // Machines, and the mailbox's own address (no sender to match, not an enquiry).
      unmatched: count(['automated', 'own-address']),
      alreadyLogged: 0,
      otherSkipped: 0,
    });
  });

  it('does not create a second lead for a known contact who writes from a plus-tagged address', async () => {
    const { cases, linkedBy } = await runCorpus();
    const tagged = cases.filter((c) => c.label === 'known-contact-plus-tag');
    expect(tagged.length).toBeGreaterThan(0);
    for (const c of tagged) {
      expect(linkedBy.get(c.message.providerMessageId)).toBe(c.linkedTo);
    }
  });
});

describe('match stats', () => {
  const stats = (over: Partial<MatchStats>): MatchStats => ({
    linked: 0,
    enquiries: 0,
    unmatched: 0,
    alreadyLogged: 0,
    otherSkipped: 0,
    ...over,
  });

  it('reads the inbox tally: stored minus enquiries are the linked mail', () => {
    expect(
      matchStatsOf({
        read: 20,
        stored: 12,
        enquiry: 2,
        unmatched: 5,
        duplicate: 1,
        own: 1,
        restricted: 1,
      })
    ).toEqual(stats({ linked: 10, enquiries: 2, unmatched: 5, alreadyLogged: 1, otherSkipped: 2 }));
  });

  it('adds rounds together, so a tenant is one set of counts', () => {
    const total = mergeMatchStats(
      stats({ linked: 9, unmatched: 1 }),
      stats({ linked: 9, enquiries: 4 })
    );
    expect(total).toEqual(stats({ linked: 18, enquiries: 4, unmatched: 1 }));
  });
});

describe('plus-tagged senders', () => {
  it.each([
    ['ada+invoices@client.example.invalid', 'ada@client.example.invalid'],
    ['ada+a+b@client.example.invalid', 'ada@client.example.invalid'],
    ['ada@client.example.invalid', null],
    ['+x@client.example.invalid', null],
    ['ada@client+x.example.invalid', null],
    ['nonsense', null],
  ])('reads %s as %s', (address, plain) => {
    expect(withoutPlusTag(address)).toBe(plain);
  });

  const mailbox = {
    id: 'mbx-1',
    tenantId: TENANT,
    userId: OWNER,
    accountAddress: OWN,
    fromAddress: OWN,
  };

  it('prefers an exact match over the untagged one', async () => {
    const findFirst = vi.fn(async ({ where }: any) =>
      where.email.equals === 'ada+invoices@client.example.invalid'
        ? { id: 'exact' }
        : { id: 'plain' }
    );
    const deps = {
      prisma: { contact: { findFirst }, lead: { findFirst: vi.fn(async () => null) } },
      isRestricted: vi.fn(async () => false),
    };
    const found = await counterparty(
      deps,
      mailbox,
      mail({ fromAddress: 'ada+invoices@client.example.invalid' }),
      'inbox'
    );
    expect(found?.contactId).toBe('exact');
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ada+invoices@gmail.com', 'ada@gmail.com'],
    ['Ada+x@Outlook.com', 'Ada@Outlook.com'],
    ['ada+invoices@client.example.invalid', null],
    ['ada@gmail.com', null],
  ])(
    'treats %s as the same mailbox as %s only on a public plus-alias provider',
    (address, plain) => {
      expect(plusAliasOf(address)).toBe(plain);
    }
  );

  it('does not link a tagged sender on a company domain to the untagged contact', async () => {
    const findFirst = vi.fn(async ({ where }: any) =>
      where.email.equals === 'ada@client.example.invalid' ? { id: 'ada' } : null
    );
    const deps = {
      prisma: { contact: { findFirst }, lead: { findFirst: vi.fn(async () => null) } },
      isRestricted: vi.fn(async () => false),
    };
    const found = await counterparty(
      deps,
      mailbox,
      mail({ fromAddress: 'ada+sales@client.example.invalid' }),
      'inbox'
    );
    expect(found).toBeNull();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('links a tagged sender on a public plus-alias provider to the untagged contact', async () => {
    const findFirst = vi.fn(async ({ where }: any) =>
      where.email.equals === 'ada@gmail.com' ? { id: 'ada' } : null
    );
    const deps = {
      prisma: { contact: { findFirst }, lead: { findFirst: vi.fn(async () => null) } },
      isRestricted: vi.fn(async () => false),
    };
    const found = await counterparty(
      deps,
      mailbox,
      mail({ fromAddress: 'ada+jobs@gmail.com' }),
      'inbox'
    );
    expect(found?.contactId).toBe('ada');
  });

  it('holds back mail from a tagged address of a person with a processing restriction', async () => {
    const isRestricted = vi.fn(
      async (_tenant: string, email: string) => email === 'ada@client.example.invalid'
    );
    const held = await anyoneRestricted(
      { prisma: {}, isRestricted },
      mailbox,
      mail({ fromAddress: 'ada+invoices@client.example.invalid' })
    );
    expect(held).toBe(true);
    const free = await anyoneRestricted(
      { prisma: {}, isRestricted },
      mailbox,
      mail({ fromAddress: 'bob+invoices@client.example.invalid' })
    );
    expect(free).toBe(false);
  });
});
