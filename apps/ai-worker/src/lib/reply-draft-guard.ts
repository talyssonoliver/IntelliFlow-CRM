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
const WEEKDAY =
  '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri)s?';
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const TIME = String.raw`\d{1,2}(?::\d{2})?\s?(?:am|pm)\b`;
/** A time after a weekday: "4pm", "4:00 pm", "16:00", or a bare hour after at/after/before/from. */
const SLOT_TIME = String.raw`(?:\b(?:at|after|before|from|around|by|until)\s+\d{1,2}(?::\d{2})?(?:\s?[ap]m)?|\b\d{1,2}(?::\d{2})?\s?[ap]m|\b\d{2}:\d{2})\b`;
const WEEKDAY_SLOT = new RegExp(`\\b${WEEKDAY}\\b[^.\\n]{0,40}?${SLOT_TIME}`, 'gi');
/** A sentence that only defers ("I will check / confirm / look into / get back to you"). */
const DEFERRAL =
  /\b(?:i|we)(?:'ll|'m| will| am| shall| can)?\s+(?:be\s+)?(?:check|checking|confirm|confirming|look|looking|find out|finding out|get back|getting back|see|seeing|come back)\b/i;
/**
 * A stated slot or offer, not a deferral: a weekday or date with a time, "we have availability /
 * space / a slot", or "available on/at". "I will check this week's availability" is not flagged.
 */
const AVAILABILITY = [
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

const TIME_TOKEN = /\b(\d{1,2})(?::(\d{2}))?\s?(am|pm)?\b/gi;

/**
 * The minutes since midnight a written time can mean. An explicit am/pm gives one value (12am is 0,
 * 12pm is 720); a 24-hour form (hour 0 or 13-23, or a leading zero such as 09:00) gives one value;
 * a bare hour 1-12 gives both (am and pm).
 */
function timeCandidates(
  hours: string,
  minutes: string | undefined,
  meridiem: string | undefined
): number[] {
  const hour = Number(hours);
  const mins = Number(minutes ?? '0');
  if (hour > 23 || mins > 59) return [];
  if (meridiem) {
    if (hour < 1 || hour > 12) return [];
    return [(hour % 12) * 60 + mins + (meridiem.toLowerCase() === 'pm' ? 720 : 0)];
  }
  const twentyFourHour =
    hour === 0 || hour > 12 || (minutes !== undefined && hours.startsWith('0'));
  if (twentyFourHour) return [hour * 60 + mins];
  return [(hour % 12) * 60 + mins, (hour % 12) * 60 + mins + 720];
}

/** Weekdays that share the times written beside them ("Tuesday or Wednesday after 4"). */
interface SlotGroup {
  days: Set<string>;
  times: Set<number>;
  /** True when the group started with a time written before it ("4pm on Monday"). */
  led: boolean;
}

const DAY_OR_TIME = new RegExp(`\\b(${WEEKDAY})\\b|${TIME_TOKEN.source}`, 'gi');
const TIME_THEN_DAY = new RegExp(`^\\s*(?:on|for)\\s+(?:next\\s+|this\\s+)?${WEEKDAY}\\b`, 'i');
const DAY_JOINER = /^[\s,/&]*(?:(?:or|and)[\s,]*)?$/i;

function dayName(day: string): string {
  return day.toLowerCase().slice(0, 3);
}

/** Where a sentence's scan stands: the weekday group in progress and times seen before any. */
interface SentenceScan {
  groups: SlotGroup[];
  current?: SlotGroup;
  lastDayEnd: number;
  pending: number[];
}

/** A weekday joins the group in progress when only "or", "and", "/" or a comma lies between them. */
function addDay(scan: SentenceScan, sentence: string, m: RegExpMatchArray): void {
  const start = m.index ?? 0;
  const joined =
    scan.current !== undefined && DAY_JOINER.test(sentence.slice(scan.lastDayEnd, start));
  if (!joined) {
    scan.current = {
      days: new Set(),
      times: new Set(scan.pending),
      led: scan.pending.length > 0,
    };
    scan.groups.push(scan.current);
    scan.pending = [];
  }
  scan.current?.days.add(dayName(m[1] ?? ''));
  scan.lastDayEnd = start + m[0].length;
}

/** A time belongs to the group before it, else waits for the first weekday group after it. */
function addTime(scan: SentenceScan, sentence: string, m: RegExpMatchArray): void {
  const minutes = timeCandidates(m[2] ?? '0', m[3], m[4]);
  const group = scan.current;
  const after = sentence.slice((m.index ?? 0) + m[0].length);
  // "9am on Tuesday": the time names the weekday that follows it, not the group before it.
  if (!group || TIME_THEN_DAY.test(after)) {
    scan.pending.push(...minutes);
    return;
  }
  // "4pm on Monday or Tuesday at 9am": a time after a group that began with its own leading time
  // belongs to the last weekday only; the earlier ones keep the leading time.
  const last = group.led && group.days.size > 1 ? [...group.days].pop() : undefined;
  if (last === undefined) {
    minutes.forEach((minute) => group.times.add(minute));
    return;
  }
  group.days.delete(last);
  scan.current = { days: new Set([last]), times: new Set(minutes), led: false };
  scan.groups.push(scan.current);
}

/**
 * The weekday-and-time slots the thread and facts state, sentence by sentence. A time belongs to
 * the weekday group before it ("Tuesday at 4pm"), or, with none yet in the sentence, to the first
 * group after it ("4pm on Tuesday"). Weekdays joined by "or", "and" or a comma form one group.
 */
function slotsIn(haystack: string): SlotGroup[] {
  const groups: SlotGroup[] = [];
  for (const sentence of haystack.split(/[.!?;]+|\n\s*\n/)) {
    const scan: SentenceScan = { groups, lastDayEnd: -1, pending: [] };
    for (const m of sentence.matchAll(DAY_OR_TIME)) {
      if (m[1] !== undefined) addDay(scan, sentence, m);
      else addTime(scan, sentence, m);
    }
  }
  return groups;
}

/**
 * A weekday-and-time slot is supported when, for each weekday it names, one supporting slot has
 * that weekday and a time the draft's time can mean (4am is not 4pm; a bare 4 is either). The
 * weekday and the time must come from the same slot, never one from each of two.
 */
function slotSupported(slot: string, groups: SlotGroup[]): boolean {
  const days = (slot.match(new RegExp(WEEKDAY, 'gi')) ?? []).map(dayName);
  const time = [...slot.matchAll(TIME_TOKEN)].pop();
  if (!time || days.length === 0) return false;
  const meant = timeCandidates(time[1] ?? '0', time[2], time[3]);
  return days.every((day) =>
    groups.some((g) => g.days.has(day) && meant.some((minute) => g.times.has(minute)))
  );
}

/** A clause that asserts a slot or offer; a deferral elsewhere in the sentence never exempts it. */
const ASSERTS_SLOT = /\b(?:we have|there is|there's|(?:available|free) (?:on|at))\b/i;
const CLAUSE_SPLIT = /, and |, but | and | but |; | - /i;

/**
 * The text the availability check reads: whole sentences, except that in a sentence holding a
 * deferral ("I will check ...") each clause is judged alone; a deferral clause is skipped unless it
 * also asserts a slot, and every other clause is kept.
 */
function statedSentences(body: string): string {
  return body
    .split(/(?<=[.!?])\s+|\n+/)
    .flatMap((sentence) => {
      if (!DEFERRAL.test(sentence)) return [sentence];
      return sentence
        .split(CLAUSE_SPLIT)
        .filter((clause) => !DEFERRAL.test(clause) || ASSERTS_SLOT.test(clause));
    })
    .join(' ');
}

/** Claims in the draft that appear neither in the thread nor in the facts. */
export function findUnsupportedClaims(
  body: string,
  facts: GuardFacts
): Array<{ flag: GuardFlag; text: string }> {
  const haystack = normalise([facts.thread, ...(facts.facts ?? [])].join('\n\n'));
  const stated = statedSentences(body);
  const groups: Array<[GuardFlag, RegExp[], string]> = [
    ['amount', [AMOUNT], body],
    ['plan', [PLAN], body],
    ['availability', AVAILABILITY, stated],
  ];
  const found: Array<{ flag: GuardFlag; text: string }> = [];
  for (const [flag, patterns, text] of groups) {
    for (const re of patterns) {
      for (const match of text.match(new RegExp(re.source, re.flags)) ?? []) {
        if (!haystack.includes(normalise(match))) found.push({ flag, text: match.trim() });
      }
    }
  }
  const supporting = slotsIn([facts.thread, ...(facts.facts ?? [])].join('\n\n'));
  for (const slot of stated.match(new RegExp(WEEKDAY_SLOT.source, 'gi')) ?? []) {
    if (!slotSupported(slot, supporting)) found.push({ flag: 'availability', text: slot.trim() });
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
