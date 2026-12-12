/**
 * IFC-333: runs the enquiry triage chain over the fixture corpus and reports accuracy per class,
 * extraction accuracy and the cost per email.
 *
 *   pnpm --filter ai-worker exec tsx src/scripts/eval-enquiry-triage.ts <tenantId> [--limit N]
 *
 * This calls the tenant's real model (createLLMForTenant: its config, the monthly budget guard and
 * the purpose ceiling) once per email, so it costs money. It is NOT run by the tests or CI; it is run
 * by hand, on production, under the capped-run rule. The corpus is made up (*.example.invalid), so
 * no customer data is sent. Cost is the month-to-date spend the budget guard keeps, before and
 * after; it prints "not measured" when the guard has no reading (no Redis store).
 */
import { settleClassification } from '@intelliflow/domain';
import { triageEnquiryMail } from '../chains/enquiry-triage.chain';
import { monthToDateUsd } from '../lib/monthly-budget';
import { ENQUIRY_TRIAGE_CORPUS } from '../__fixtures__/enquiry-triage.corpus';
import { formatReport, scoreEval, type Case } from '../eval/enquiry-triage.scoring';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const tenantId = args.find((a) => !a.startsWith('--'));
  if (!tenantId) throw new Error('usage: eval-enquiry-triage <tenantId> [--limit N]');
  const limitAt = args.indexOf('--limit');
  const limit = limitAt === -1 ? ENQUIRY_TRIAGE_CORPUS.length : Number(args[limitAt + 1]);
  if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer');

  const mails = ENQUIRY_TRIAGE_CORPUS.slice(0, limit);
  const before = monthToDateUsd();
  const cases: Case[] = [];
  for (const mail of mails) {
    const result = await triageEnquiryMail({
      tenantId,
      fromAddress: mail.from,
      fromName: mail.fromName,
      subject: mail.subject,
      body: mail.body,
    });
    if (!result.success) {
      console.log(`${mail.id}: no usable answer (${result.reason})`);
      cases.push({ id: mail.id, expected: mail.expected, outcome: { kind: 'needs_look' } });
      if (result.reason === 'monthly-budget') break;
      continue;
    }
    const settled = settleClassification(result.reading);
    cases.push({
      id: mail.id,
      expected: mail.expected,
      outcome:
        settled.outcome === 'needs_look'
          ? { kind: 'needs_look' }
          : {
              kind: 'classified',
              triageClass: settled.triageClass,
              extraction: result.reading.extraction,
            },
    });
  }
  const after = monthToDateUsd();
  const cost = before !== null && after !== null ? Math.max(0, after - before) : null;
  console.log(formatReport(scoreEval(cases, cost)));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'eval failed');
  process.exitCode = 1;
});
