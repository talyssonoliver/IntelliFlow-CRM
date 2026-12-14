/**
 * Who reviews, and what happens when Codex cannot (owner ruling 2026-11-26).
 *
 *   1. Codex reviews every non-skipped diff, on the model the tier picked (review-tier.mjs).
 *   2. Claude reviews ONLY when Codex is capped, failed or unavailable AND the diff is risky
 *      (or an owner/orchestrator sets CODEX_REVIEW_ALLOW_CLAUDE=1), and then with the lean
 *      flags from review-commands.mjs.
 *   3. Otherwise the gate WAITS for Codex's reset when it is near (CODEX_REVIEW_MAX_WAIT_MIN,
 *      default 20) and retries once, or records "REVIEW_DEFERRED: codex unavailable" and FAILS.
 *      A deferral is never a pass and never lowers the gate for a risky diff.
 *
 * All process access (running codex or claude, sleeping, the clock) is injected, so the rules are
 * unit-tested without a model.
 */

import { claudeReviewModel } from './review-commands.mjs';
import { FALLBACK_MODEL } from './review-tier.mjs';

export const DEFAULT_MAX_WAIT_MIN = 20;
/** Minutes added to Codex's stated reset time before retrying. */
export const RESET_MARGIN_MIN = 1;

const CAP_RE =
  /usage limit|hit your .{0,20}limit|rate.?limit|quota|try again (at|in|later)|too many requests|\b429\b|plan limit|insufficient_quota|capacity/i;

const MODEL_UNAVAILABLE_RE =
  /model_not_found|unknown model|invalid model|model[^\n]{0,80}(is not (supported|available|enabled)|not supported|not available|not found|does not exist|doesn't exist|no access|not on (the|your) plan|unsupported)|(not supported|unsupported|not available|invalid)[^\n]{0,80}(model|reasoning[ _]effort)|reasoning[ _]effort[^\n]{0,80}(not supported|unsupported|invalid|unknown)|do(es)? not have access to[^\n]{0,40}model/i;

/**
 * What Codex itself said about a failed run: its `ERROR:` lines when it printed any. `codex exec`
 * echoes the prompt, so a diff that mentions a rate limit read as a usage cap, and a model that was
 * not on the plan was never retried (12/12/2026).
 */
export function codexErrorText(output) {
  const errors = output.split('\n').filter((line) => line.startsWith('ERROR:'));
  return errors.length > 0 ? errors.join('\n') : output;
}

/**
 * The model and reasoning effort Codex says it ran, from the header it prints on stderr between the
 * first two "--------" lines. The echoed prompt comes after it, so a diff cannot fake either. Null
 * when there is no header: the requested values are never recorded as used. A "model rerouted" line
 * later in stderr makes both unknown: stderr also carries command output, so it can be neither
 * believed nor ignored.
 */
export function parseCodexHeader(stderr) {
  const lines = String(stderr || '')
    .split('\n')
    .map((line) => line.trimEnd());
  const open = lines.indexOf('--------');
  const close = open < 0 ? -1 : lines.indexOf('--------', open + 1);
  const header = close < 0 ? [] : lines.slice(open + 1, close);
  const value = (key) =>
    header.find((line) => line.startsWith(`${key}: `))?.slice(key.length + 2) ?? null;
  const model = value('model');
  const rerouted = lines
    .slice(close + 1)
    .some((line) => /^model rerouted: \S+ -> \S+$/.test(line) && line.includes(` ${model} -> `));
  if (close >= 0 && rerouted) return { model: null, effort: null };
  return { model, effort: value('reasoning effort') };
}

/**
 * Does a failed Codex run say the chosen model or reasoning effort is not available on the plan?
 * A usage cap is never this: a capped run reads as a cap first.
 */
export function isModelUnavailable(text) {
  return !isCapped(text) && MODEL_UNAVAILABLE_RE.test(text || '');
}

/** Does a failed Codex run read as a usage cap (as opposed to a crash or a bad flag)? */
export function isCapped(text) {
  return CAP_RE.test(text || '');
}

/**
 * When Codex says it may be tried again: "try again at 10:57 PM" (local time, today or the next
 * day) or "try again in 2 hours 5 minutes". Returns a Date, or null when no time is stated.
 */
export function parseResetAt(text, now = new Date()) {
  const s = text || '';
  const at = /try again at\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(s);
  if (at) {
    let h = Number.parseInt(at[1], 10);
    const min = Number.parseInt(at[2], 10);
    const mer = (at[3] || '').toLowerCase();
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    const d = new Date(now);
    d.setHours(h, min, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d;
  }
  const inn =
    /try again in\s+(?:(\d+)\s*(?:days?|d)\b)?\s*(?:(\d+)\s*(?:hours?|hrs?|h)\b)?\s*(?:(\d+)\s*(?:minutes?|mins?|m)\b)?/i.exec(
      s
    );
  if (inn && (inn[1] || inn[2] || inn[3])) {
    const ms =
      (Number(inn[1] || 0) * 24 * 60 + Number(inn[2] || 0) * 60 + Number(inn[3] || 0)) * 60_000;
    return new Date(now.getTime() + ms);
  }
  return null;
}

/** Wait limit in ms from the env (minutes), default DEFAULT_MAX_WAIT_MIN. 0 disables waiting. */
export function maxWaitMs(env = process.env) {
  const raw = env.CODEX_REVIEW_MAX_WAIT_MIN;
  const n = raw === undefined || raw === '' ? DEFAULT_MAX_WAIT_MIN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n * 60_000 : DEFAULT_MAX_WAIT_MIN * 60_000;
}

/** May Claude review this diff? Only a risky one, or when an owner explicitly allows it. */
export function claudeAllowed({ risky, env = process.env }) {
  return Boolean(risky) || env.CODEX_REVIEW_ALLOW_CLAUDE === '1';
}

/** The text a deferral prints and writes to findings.json. */
export function deferredMessage({ reason, resetAt, risky, claudeUsable }) {
  const when = resetAt
    ? ` Codex resets about ${resetAt.toISOString()}; run the gate again after it.`
    : '';
  const claude = risky
    ? claudeUsable
      ? ' The Claude fallback was tried and gave no parseable review.'
      : ' This diff is risky, but the Claude CLI is not available either.'
    : ' This diff is not risky, so Claude is not used (CODEX_REVIEW_ALLOW_CLAUDE=1 lets an owner allow it).';
  return (
    `REVIEW_DEFERRED: codex unavailable (${reason}).${when}${claude} ` +
    'Gate FAIL - the diff was NOT reviewed. This is not a pass and nothing is waived; ' +
    'retry at the reset, or ask the owner/orchestrator to decide.'
  );
}

/**
 * Builds the per-prompt reviewer. State (a cap seen once, a wait done once) is kept across the
 * chunks of one run, so a capped Codex is not retried for every chunk.
 *
 * @param {object} deps
 * @param {{tier: string, risky: boolean, model: string|null, effort: string|null, why: string}} deps.plan
 * @param {boolean} deps.codexUsable
 * @param {boolean} deps.claudeUsable
 * @param {(prompt: string, opts: {model: string|null, effort: string|null}) => object} deps.runCodex
 *   returns { raw, status, stderr, stdout, tokens? }
 * @param {(prompt: string, opts: {model: string}) => object} deps.runClaude returns { text, tokens?, costUsd? }
 * @param {(raw: string) => object|null} deps.extract
 * @param {{out: Function, err: Function}} deps.log
 * @param {(ms: number) => void} deps.sleep
 * @param {() => Date} deps.now
 * @param {{strongModel: {model: string|null, effort: string|null}}} deps.models
 */
export function makeReviewer({
  plan,
  codexUsable,
  claudeUsable,
  runCodex,
  runClaude,
  extract,
  log,
  sleep,
  now = () => new Date(),
  models,
  env = process.env,
}) {
  const state = {
    codexDown: !codexUsable,
    resetAt: null,
    reason: codexUsable ? '' : 'not installed or not logged in',
    waited: false,
    modelFallback: null,
    fallbackOpts: null,
    strongRejected: false,
  };
  const allowClaude = claudeAllowed({ risky: plan.risky, env });

  const isStrong = (o) => o.model === models.strong.model && o.effort === models.strong.effort;

  function tryCodex(prompt, opts, why) {
    log.out(`[codex-review] asking Codex for ${opts.model}, effort ${opts.effort} (${why})\n`);
    const r = runCodex(prompt, opts);
    const raw = r.raw || '';
    const parsed = extract(raw);
    const used = parseCodexHeader(r.stderr);
    if (parsed) {
      log.out(
        `[codex-review] codex ran: model ${used.model ?? 'not reported'}, effort ${used.effort ?? 'not reported'}\n`
      );
    }
    const said = codexErrorText(`${r.stderr || ''}\n${r.stdout || ''}\n${raw}`);
    return { r, raw, parsed, said, used };
  }

  /** The result of a Codex run that produced parseable findings. */
  function codexSuccess(a, attempts, modelFallback) {
    return {
      parsed: a.parsed,
      reviewer: 'codex',
      raw: a.raw,
      ...a.used,
      tokens: a.r.tokens ?? null,
      attempts,
      ...(modelFallback ? { modelFallback } : {}),
    };
  }

  /** Records a failed Codex run in `attempts` and returns its combined output text. */
  function recordFailure(a, opts, attempts) {
    attempts.push({
      reviewer: 'codex',
      ...opts,
      status: a.r.status ?? -1,
      capped: isCapped(a.said),
    });
    return a.said;
  }

  return function review(prompt) {
    const attempts = [];
    if (!state.codexDown) {
      let opts = state.fallbackOpts ?? { model: plan.model, effort: plan.effort };
      let a = tryCodex(prompt, opts, plan.why);
      if (a.parsed) return codexSuccess(a, attempts);
      let failText = recordFailure(a, opts, attempts);
      // Model AND effort: a rejected light effort says nothing about the strong one.
      const canEscalate = plan.tier === 'light' && !isStrong(opts) && !state.strongRejected;
      if (canEscalate && !isCapped(failText) && !isModelUnavailable(failText)) {
        // A light model that errors (not a cap) may be unknown to this CLI: one escalation to the strong model.
        opts = { model: models.strong.model, effort: models.strong.effort };
        log.err(
          '[codex-review] WARN: light Codex model gave no findings; trying the strong model once.\n'
        );
        a = tryCodex(prompt, opts, 'escalated after a light-model failure');
        if (a.parsed) return codexSuccess(a, attempts);
        failText = recordFailure(a, opts, attempts);
      }
      // The model is not on the plan: ONE retry on the pinned fallback, model and effort both
      // explicit. Never the codex config, whose effort may be low.
      const onFallback =
        opts.model === FALLBACK_MODEL.model && opts.effort === FALLBACK_MODEL.effort;
      if (isStrong(opts) && isModelUnavailable(failText)) {
        state.strongRejected = true;
      }
      if (!onFallback && isModelUnavailable(failText)) {
        state.modelFallback = {
          from: { model: opts.model, effort: opts.effort },
          reason: `${opts.model}/${opts.effort} is not available on the plan (codex exit ${a.r.status ?? -1}); retried with ${FALLBACK_MODEL.model}/${FALLBACK_MODEL.effort}`,
        };
        log.err(`[codex-review] WARN: ${state.modelFallback.reason}.\n`);
        opts = { ...FALLBACK_MODEL };
        // Kept before the attempt: a capped attempt that succeeds after the reset below must
        // still be the model the next chunks start on.
        state.fallbackOpts = opts;
        a = tryCodex(prompt, opts, 'retry after a model-not-on-plan error');
        if (a.parsed) return codexSuccess(a, attempts, state.modelFallback);
        recordFailure(a, opts, attempts);
      }
      if (isCapped(a.said)) {
        state.resetAt = parseResetAt(a.said, now());
        state.reason = 'usage cap';
        const wait = state.resetAt
          ? state.resetAt.getTime() - now().getTime() + RESET_MARGIN_MIN * 60_000
          : null;
        if (!state.waited && wait !== null && wait <= maxWaitMs(env)) {
          state.waited = true;
          log.out(
            `[codex-review] Codex is capped; waiting ${Math.ceil(wait / 60_000)} min for its reset, then retrying once.\n`
          );
          sleep(Math.max(wait, 0));
          const b = tryCodex(prompt, opts, 'retry at the reset');
          if (b.parsed) return codexSuccess(b, attempts, state.modelFallback);
          attempts.push({
            reviewer: 'codex',
            ...opts,
            status: b.r.status ?? -1,
            capped: isCapped(b.said),
          });
        }
      } else {
        state.reason = `codex exit ${a.r.status ?? -1}, no parseable findings`;
      }
      state.codexDown = true;
    }
    if (allowClaude && claudeUsable) {
      log.out(
        '[codex-review] Codex unavailable and the diff is risky: Claude review (lean flags).\n'
      );
      const claudeModel = claudeReviewModel(env);
      const c = runClaude(prompt, { model: claudeModel });
      const raw = c.text || '';
      const parsed = extract(raw);
      if (parsed) {
        return {
          parsed,
          reviewer: 'claude',
          raw,
          model: claudeModel,
          effort: null,
          tokens: c.tokens ?? null,
          costUsd: c.costUsd ?? null,
          attempts,
          modelFallback: state.modelFallback,
        };
      }
      attempts.push({ reviewer: 'claude', status: -1, capped: false });
      return {
        parsed: null,
        reviewer: null,
        raw,
        deferred: {
          reason: `${state.reason}; claude gave no parseable review`,
          resetAt: state.resetAt,
        },
        attempts,
        modelFallback: state.modelFallback,
      };
    }
    return {
      parsed: null,
      reviewer: null,
      raw: '',
      deferred: { reason: state.reason || 'codex unavailable', resetAt: state.resetAt },
      attempts,
      modelFallback: state.modelFallback,
    };
  };
}
