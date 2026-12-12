/**
 * IFC-333: the monthly budget store for the triage eval script. The worker registers its Redis
 * client as the budget store at boot (ai-worker.ts); the eval script is a separate process, so it
 * must do the same, or a paid call is refused (the spend cannot be checked) and the cost cannot be
 * read. The baseline is taken after the store is registered, and the connection is closed at the end.
 */
import { monthlyBudgetKey, monthToDateUsd, setMonthlyBudgetStore } from '../lib/monthly-budget';
import type { MonthlyBudgetStore } from '../lib/monthly-budget';

const MICROS_PER_USD = 1_000_000;

export interface EvalRedis extends MonthlyBudgetStore {
  quit(): Promise<unknown>;
}

/** The worker's own connection settings (host, port, password, username, db, TLS). */
export function redisOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  return {
    host: env['REDIS_HOST'] || 'localhost',
    port: Number.parseInt(env['REDIS_PORT'] || '6379', 10),
    ...(env['REDIS_PASSWORD'] ? { password: env['REDIS_PASSWORD'] } : {}),
    ...(env['REDIS_USERNAME'] ? { username: env['REDIS_USERNAME'] } : {}),
    ...(env['REDIS_DB'] ? { db: Number.parseInt(env['REDIS_DB'], 10) } : {}),
    ...(env['REDIS_TLS'] === 'true' ? { tls: {} } : {}),
  };
}

export interface EvalBudget {
  /** This month's spend before the run, read from the shared total. */
  baselineUsd: number | null;
  /** What the run spent: the shared total now, less the baseline; null when it cannot be read. */
  spentUsd(): Promise<number | null>;
  close(): Promise<void>;
}

async function readUsd(store: MonthlyBudgetStore): Promise<number | null> {
  try {
    const raw = await store.get(monthlyBudgetKey());
    if (raw === null) return 0;
    const micros = Number(raw);
    return Number.isFinite(micros) ? micros / MICROS_PER_USD : null;
  } catch {
    return null;
  }
}

/** Register the Redis budget store as the worker does, then take the baseline. */
export async function openEvalBudget(client: EvalRedis): Promise<EvalBudget> {
  setMonthlyBudgetStore(client);
  const baselineUsd = await readUsd(client);
  return {
    baselineUsd,
    async spentUsd() {
      // The process's own view includes spend not yet written to the store.
      const now = monthToDateUsd() ?? (await readUsd(client));
      return baselineUsd === null || now === null ? null : Math.max(0, now - baselineUsd);
    },
    async close() {
      setMonthlyBudgetStore(null);
      await client.quit();
    },
  };
}
