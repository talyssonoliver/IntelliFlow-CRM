/**
 * MVP-012 — reply-draft guard (register rows #67-69).
 *
 * A reusable checker for an AI-drafted reply. It finds (1) bracketed placeholders such as
 * "[Your name]" and (2) claims that neither the thread nor the workspace facts support: a currency
 * amount, a plan/tier/discount/billing word, or an availability phrase. Pure functions, no I/O.
 */

export interface GuardFacts {
  /** Every mail of the thread, as plain text. */
  thread: string;
  /** Anything else the workspace states as fact (prices, hours, plans). */
  facts?: string[];
}

export type GuardFlag = 'placeholder' | 'amount' | 'plan' | 'availability' | 'meta';

const PLACEHOLDER = /\[[A-Z][^[\]\n]{0,40}\]/;
const AMOUNT = /[£$€]\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:gbp|usd|eur|pounds?|dollars?|euros?)\b/gi;
const PLAN =
  /\b(?:tiers?|discounts?|billing|subscriptions?|free trials?|pricing plans?|(?:smaller|bigger|cheaper|monthly|annual|basic|pro|premium|enterprise|starter)\s+plans?)\b/gi;
const WEEKDAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?';
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const TIME = String.raw`\d{1,2}(?::\d{2})?\s?(?:am|pm)\b`;
/**
 * A stated slot or offer, not a deferral: a weekday or date with a time, "we have availability /
 * space / a slot", or "available on/at". "I will check this week's availability" is not flagged.
 */
const AVAILABILITY = [
  new RegExp(`\\b${WEEKDAY}\\b[^.\\n]{0,20}\\b${TIME}`, 'gi'),
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s(?:of\\s)?${MONTH}\\b[^.\\n]{0,20}\\b${TIME}`, 'gi'),
  /\bwe (?:do )?have (?:some |good )?(?:availability|space|a slot|slots|openings?)\b/gi,
  /\bavailable (?:on|at)\b/gi,
];
/** Phrases that talk about the thread or the prompt instead of answering the contact. */
const META = [
  /\b(?:in|from) (?:this|the) (?:email )?thread\b/gi,
  /\b(?:the )?(?:details|information) (?:provided|given|I was given|I have been given)\b/gi,
  /\binformation (?:I was|I have been|I've been) given\b/gi,
  /\bwere not included in\b/gi,
  /\bmy instructions\b/gi,
  /\bas an ai\b/gi,
];

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ');
}

/** Bracketed tokens that start with a capital: "[Your name]", "[Company name]". */
export function findPlaceholders(body: string): string[] {
  return body.match(new RegExp(PLACEHOLDER.source, 'g')) ?? [];
}

/** Drops lines that hold only placeholders and strips inline placeholder tokens, keeping the rest. */
export function stripPlaceholders(body: string): string {
  const token = new RegExp(PLACEHOLDER.source, 'g');
  const lines = body
    .split('\n')
    .filter((line) => !(token.test(line) && !/[A-Za-z0-9]/.test(line.replace(token, ''))))
    .map((line) =>
      line
        .replace(token, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trimEnd()
    );
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Claims in the draft that appear neither in the thread nor in the facts. */
export function findUnsupportedClaims(
  body: string,
  facts: GuardFacts
): Array<{ flag: GuardFlag; text: string }> {
  const haystack = normalise([facts.thread, ...(facts.facts ?? [])].join('\n'));
  const groups: Array<[GuardFlag, RegExp[]]> = [
    ['amount', [AMOUNT]],
    ['plan', [PLAN]],
    ['availability', AVAILABILITY],
  ];
  const found: Array<{ flag: GuardFlag; text: string }> = [];
  for (const [flag, patterns] of groups) {
    for (const re of patterns) {
      for (const match of body.match(new RegExp(re.source, re.flags)) ?? []) {
        if (!haystack.includes(normalise(match))) found.push({ flag, text: match.trim() });
      }
    }
  }
  return found;
}

/** Meta phrases: the draft talks about the thread or what it was given. */
export function findMeta(body: string): string[] {
  return META.flatMap((re) => body.match(new RegExp(re.source, re.flags)) ?? []);
}

/** The flag names only (never the draft text), for logs and the draft payload. */
export function guardFlags(body: string, facts: GuardFacts): GuardFlag[] {
  const flags = new Set<GuardFlag>(findUnsupportedClaims(body, facts).map((c) => c.flag));
  if (findPlaceholders(body).length > 0) flags.add('placeholder');
  if (findMeta(body).length > 0) flags.add('meta');
  return [...flags];
}
