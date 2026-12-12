/**
 * IFC-333: runs the enquiry triage chain over the fixture corpus and reports accuracy per class,
 * extraction accuracy and the cost per email.
 *
 *   pnpm --filter ai-worker exec tsx src/scripts/eval-enquiry-triage.ts <tenantId> [--limit N]
 *
 * This calls the tenant's real model (createLLMForTenant: its config, the monthly budget guard and
 * the purpose ceiling) once per email, so it costs money. It is NOT run by the tests or CI; it is run
 * by hand, on production, under the capped-run rule. The corpus is made up (*.example.invalid), so
 * no customer data is sent. Like the worker, it registers the Redis monthly budget store first (a
 * paid call is refused without one); cost is the shared month total after the run less the total
 * before it, read after the store is registered; "not measured" when it cannot be read. The Redis
 * connection is closed at the end.
 */
import { createRequire } from 'node:module';
import { settleClassification } from '@intelliflow/domain';
import { triageEnquiryMail } from '../chains/enquiry-triage.chain';
import { openEvalBudget, redisOptionsFromEnv, type EvalRedis } from '../eval/enquiry-triage.budget';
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
  // The worker's Redis connection, as ai-worker.ts opens it (ioredis is a transitive dependency).
  const IORedis = createRequire(`${process.cwd()}/package.json`)('ioredis') as {
    default?: unknown;
  } & Record<string, unknown>;
  const RedisCtor = (IORedis.default ?? IORedis) as new (
    opts: Record<string, unknown>
  ) => EvalRedis;
  const budget = await openEvalBudget(
    new RedisCtor({ ...redisOptionsFromEnv(), maxRetriesPerRequest: 3 })
  );
  try {
    await run(tenantId, mails, budget);
  } finally {
    await budget.close();
  }
}

async function run(
  tenantId: string,
  mails: typeof ENQUIRY_TRIAGE_CORPUS,
  budget: Awaited<ReturnType<typeof openEvalBudget>>
): Promise<void> {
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
  console.log(formatReport(scoreEval(cases, await budget.spentUsd())));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'eval failed');
  process.exitCode = 1;
});
