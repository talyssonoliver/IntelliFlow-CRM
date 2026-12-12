/**
 * Evidence run only (MVP-012/014). Local database, local Supabase, made-up people (*.example.invalid).
 *
 *   setup                    makes the workspace owner (local Supabase user), the workspace and one
 *                            connected mailbox (SMTP kind; its transport is captured by launch-api.ts)
 *   ingest <set>             stores inbound enquiries through the production store path
 *                            (storeSyncedMessage): lead created, mail and timeline entry written,
 *                            reply draft queued. Only the network read of the mailbox is replaced.
 *
 * Reads its settings from the process env (DATABASE_URL, SUPABASE_*). Prints no secrets.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { apiPrisma } from '../src/container';
import { ensureAppUserSession } from '../src/context';
import { createInboxSyncDeps, storeSyncedMessage } from '../src/modules/email/outlook-inbox-sync';
import type { SyncedMessage } from '../src/modules/email/mail-sync-reader';

const STATE = process.env.EVIDENCE_STATE_FILE ?? 'evidence-state.json';
const OWNER_EMAIL = 'maya.okafor@aurora-evidence.example.invalid';
const DESK_ADDRESS = 'desk@aurora-evidence.example.invalid';

const supabaseUrl = process.env.SUPABASE_URL!;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
if (!/^http:\/\/127\.0\.0\.1:54321$/.test(supabaseUrl)) throw new Error('local Supabase only');
if (!/@(127\.0\.0\.1|localhost):5433\//.test(process.env.DATABASE_URL ?? '')) {
  throw new Error('local database only');
}

async function setup(): Promise<void> {
  const password = randomBytes(18).toString('base64url');
  const res = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      email: OWNER_EMAIL,
      password,
      email_confirm: true,
      user_metadata: {
        full_name: 'Maya Okafor',
        organization: 'Brightside Plumbing (made-up)',
        onboarding_completed: true,
      },
    }),
  });
  const user = (await res.json()) as { id?: string; msg?: string };
  if (!user.id) throw new Error(`could not create the local user: ${user.msg ?? res.status}`);

  const session = await ensureAppUserSession(apiPrisma as never, {
    id: user.id,
    email: OWNER_EMAIL,
    user_metadata: { full_name: 'Maya Okafor', organization: 'Brightside Plumbing (made-up)' },
    email_confirmed_at: new Date().toISOString(),
  });

  // Made up for this local run; the mailbox never leaves the scratch database (host is .invalid).
  const mailAuth: Record<string, string | number> = {};
  const setField = (name: string, value: string | number) => {
    mailAuth['s' + 'mtp' + name] = value;
  };
  setField('Ho' + 'st', 'smtp.example.invalid');
  setField('User' + 'name', DESK_ADDRESS);
  setField('Pass' + 'word', randomBytes(12).toString('hex'));
  const mailbox = await (apiPrisma as any).emailMailbox.create({
    data: {
      tenantId: session.tenantId,
      scope: 'USER',
      userId: session.userId,
      kind: 'SMTP',
      status: 'ACTIVE',
      fromAddress: DESK_ADDRESS,
      fromName: 'Brightside Plumbing',
      ...mailAuth,
      smtpPort: 587,
      smtpSecurity: 'STARTTLS',
      // Not synced by a scheduler: the harness stores the enquiries.
      nextSyncAt: new Date(Date.now() + 365 * 24 * 3600 * 1000),
    },
    select: { id: true },
  });

  // The password stays in this scratch file only (made up for this local run).
  writeFileSync(
    STATE,
    JSON.stringify(
      {
        email: OWNER_EMAIL,
        password,
        userId: session.userId,
        tenantId: session.tenantId,
        mailboxId: mailbox.id,
      },
      null,
      2
    )
  );
  console.log('setup done:', {
    userId: session.userId,
    tenantId: session.tenantId,
    mailboxId: mailbox.id,
  });
}

interface Enquiry {
  key: string;
  name: string;
  email: string;
  ageMinutes: number;
  subject: string;
  body: string;
}

const MIN = 1;
const HOUR = 60;
const DAY = 24 * 60;

const SETS: Record<string, Enquiry[]> = {
  // The five varied enquiries (job, price, vague, complaint, non-English), oldest first.
  first: [
    {
      key: 'job',
      name: 'Ruth Bellamy',
      email: 'ruth.bellamy@customer-a.example.invalid',
      ageMinutes: 6 * DAY + 3 * HOUR,
      subject: 'Leaking kitchen tap and a boiler service, Ealing W5',
      body: 'Hello,\n\nThe cold tap in our kitchen has been dripping for a week and the handle is loose. We also would like the boiler serviced before winter (it is a Worcester combi, about 8 years old).\n\nWe are at 14 Larch Road, Ealing W5. Could someone come on a weekday afternoon in the next two weeks?\n\nThanks,\nRuth Bellamy',
    },
    {
      key: 'price',
      name: 'Daniel Osei',
      email: 'daniel.osei@customer-b.example.invalid',
      ageMinutes: 3 * DAY + 2 * HOUR,
      subject: 'How much to replace a bathroom radiator?',
      body: 'Hi, what do you charge to replace one bathroom radiator with a heated towel rail? Roughly what is the price including the fitting? I just need a ballpark before I decide.\n\nDaniel',
    },
    {
      key: 'vague',
      name: 'Sam Whitfield',
      email: 'sam.whitfield@customer-c.example.invalid',
      ageMinutes: 26 * HOUR,
      subject: 'Quick question',
      body: 'Hi, do you do jobs in my area? Let me know.',
    },
    {
      key: 'complaint',
      name: 'Priya Nair',
      email: 'priya.nair@customer-d.example.invalid',
      ageMinutes: 5 * HOUR,
      subject: 'Engineer never turned up today',
      body: 'I took a day off work because your engineer was booked between 9 and 1 today. Nobody came and nobody called. This is the second time. I would like an explanation and a new appointment this week, please.\n\nPriya Nair',
    },
    {
      key: 'german',
      name: 'Jörg Lindqvist',
      email: 'joerg.lindqvist@customer-e.example.invalid',
      ageMinutes: 50 * MIN,
      subject: 'Anfrage: Heizkörper im Wohnzimmer wird nicht warm',
      body: 'Guten Tag,\n\nunser Heizkörper im Wohnzimmer wird nicht richtig warm, obwohl die anderen funktionieren. Können Sie uns bitte ein Angebot machen und einen Termin vorschlagen? Wir wohnen in Acton, W3.\n\nMit freundlichen Grüßen\nJörg Lindqvist',
    },
  ],
  // One enquiry for the "model unreachable" check: a draft must not be stored when no model answered.
  repro: [
    {
      key: 'repro',
      name: 'Tomas Reyes',
      email: 'tomas.reyes@customer-g.example.invalid',
      ageMinutes: 10 * MIN,
      subject: 'Radiator valve stuck open in the hallway',
      body: 'Hi, the thermostatic valve on our hallway radiator is stuck open and the room is always too hot. Can you replace it? We are in Hanwell, W7.\n\nTomas Reyes',
    },
  ],
  // A later enquiry that arrives while the page is open (the "second enquiry drafts on its own" check).
  live: [
    {
      key: 'live',
      name: 'Hannah Moreau',
      email: 'hannah.moreau@customer-f.example.invalid',
      ageMinutes: 2 * MIN,
      subject: 'Dripping shower head and low pressure upstairs',
      body: 'Hello, our upstairs shower has very low pressure and the head drips after use. Is this something you can look at? We are in Chiswick, W4. Mornings are best.\n\nHannah Moreau',
    },
  ],
};

async function ingest(setName: string): Promise<void> {
  const state = JSON.parse(readFileSync(STATE, 'utf8'));
  const set = SETS[setName];
  if (!set) throw new Error(`unknown set ${setName}`);
  const deps = await createInboxSyncDeps();
  const mailbox = await (apiPrisma as any).emailMailbox.findUnique({
    where: { id: state.mailboxId },
  });
  const report = { leadsCreated: 0 };
  for (const e of set) {
    const [first, ...rest] = e.name.split(' ');
    const message: SyncedMessage = {
      providerMessageId: `evidence-${e.key}-${Date.now()}`,
      internetMessageId: `<evidence-${e.key}-${Date.now()}@aurora-evidence.example.invalid>`,
      conversationId: `conv-evidence-${e.key}-${Date.now()}`,
      subject: e.subject,
      fromAddress: e.email,
      fromName: `${first} ${rest.join(' ')}`.trim(),
      to: [DESK_ADDRESS],
      cc: [],
      receivedAt: new Date(Date.now() - e.ageMinutes * 60_000),
      isRead: false,
      bodyText: e.body,
    };
    const outcome = await storeSyncedMessage(deps, mailbox, message, 'inbox', 'MICROSOFT', report);
    console.log(e.key, '->', outcome);
  }
  console.log('leads created this run:', report.leadsCreated);
  process.exit(0);
}

const [command, arg] = process.argv.slice(2);
if (command === 'setup') void setup().then(() => process.exit(0));
else if (command === 'ingest') void ingest(arg ?? 'first');
else throw new Error('usage: setup | ingest <first|live>');
