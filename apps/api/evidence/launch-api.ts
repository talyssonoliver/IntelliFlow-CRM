/**
 * Evidence run only (MVP-012/014): starts the real API server on localhost with the mailbox SMTP
 * transport replaced by a local capture, so a click on Send writes the mail to a file instead of
 * leaving the machine. Everything else is the production code path. Never deployed.
 */
import { appendFileSync } from 'node:fs';
import { container, containerReady } from '../src/container';
import { startApiServer } from '../src/http-server';

const CAPTURE = process.env.MAIL_CAPTURE_FILE;
if (!CAPTURE) throw new Error('MAIL_CAPTURE_FILE is required');

async function main(): Promise<void> {
  await containerReady;
  const transports = (container.adapters as unknown as { mailboxTransports: any })
    .mailboxTransports;
  transports.smtp = {
    verify: async () => undefined,
    send: async (config: any, envelope: any, raw: Buffer) => {
      appendFileSync(
        CAPTURE!,
        JSON.stringify({
          at: new Date().toISOString(),
          host: config.host,
          from: envelope.from,
          to: envelope.to,
          raw: raw.toString('utf8'),
        }) + '\n'
      );
      return {
        providerMessageId: '<captured-locally@aurora-evidence.example.invalid>',
        rejected: [],
      };
    },
  };
  startApiServer();
}

void main();
