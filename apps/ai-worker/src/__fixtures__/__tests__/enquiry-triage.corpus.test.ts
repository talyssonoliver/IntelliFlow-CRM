import { describe, it, expect } from 'vitest';
import {
  TRIAGE_CLASSES,
  EXTRACTION_FIELDS,
  prefilterMail,
  verifyExtraction,
  type RawExtraction,
} from '@intelliflow/domain';
import { valueMatches } from '../../eval/enquiry-triage.scoring';
import { ENQUIRY_TRIAGE_CORPUS } from '../enquiry-triage.corpus';

describe('enquiry triage corpus', () => {
  it('has about 50 mails with unique ids, every class represented', () => {
    expect(ENQUIRY_TRIAGE_CORPUS.length).toBeGreaterThanOrEqual(48);
    expect(new Set(ENQUIRY_TRIAGE_CORPUS.map((m) => m.id)).size).toBe(ENQUIRY_TRIAGE_CORPUS.length);
    for (const c of TRIAGE_CLASSES) {
      expect(ENQUIRY_TRIAGE_CORPUS.some((m) => m.expected.triageClass === c)).toBe(true);
    }
  });

  it('uses only made-up addresses (*.example.invalid)', () => {
    const senders = ENQUIRY_TRIAGE_CORPUS.map((m) => m.from);
    expect(senders.filter((from) => !from.endsWith('example.invalid'))).toEqual([]);
    const strays = ENQUIRY_TRIAGE_CORPUS.flatMap((m) =>
      `${m.subject} ${m.body}`
        .split(/\s+/)
        .filter((word) => word.includes('@') && !word.includes('example.invalid'))
    );
    expect(strays).toEqual([]);
  });

  it('states every expected phone and postcode in the mail itself', () => {
    const missing = ENQUIRY_TRIAGE_CORPUS.flatMap((m) => {
      const { phone, postcode } = m.expected.details ?? {};
      const out: string[] = [];
      if (phone && !m.body.replaceAll(/\s/g, '').includes(phone.replaceAll(/\s/g, ''))) {
        out.push(`${m.id}:phone`);
      }
      if (postcode && !m.body.includes(postcode)) out.push(`${m.id}:postcode`);
      return out;
    });
    expect(missing).toEqual([]);
  });

  // An expected work answer is the email's own words, so a correct extraction is never marked
  // wrong: the production verifier must keep each accepted answer, and the scorer must accept it.
  it('states every expected work in the mail itself, in words the verifier keeps', () => {
    const rejected = ENQUIRY_TRIAGE_CORPUS.flatMap((m) => {
      const accepted = m.expected.acceptedWork;
      if (!accepted) return [];
      return accepted.flatMap((work) => {
        const raw = Object.fromEntries(EXTRACTION_FIELDS.map((f) => [f, null])) as RawExtraction;
        raw.work = { value: work, quote: accepted[0]! };
        const kept = verifyExtraction(raw, `${m.subject}\n${m.body}`).work;
        return kept && valueMatches(kept, accepted) ? [] : [`${m.id}: ${work}`];
      });
    });
    expect(rejected).toEqual([]);
  });

  // The list holds the email's own phrase first, then only reorders of its jobs or "a" for "one":
  // never a variant that drops a job, adds one or changes a quantity.
  it('lists the email phrase first and only reorders of its own jobs after it', () => {
    const norm = (v: string) =>
      v
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
        // a single thing may be written 'a', 'an', 'one' or with no article: all the same quantity
        .filter((w) => w !== 'a' && w !== 'an' && w !== 'one')
        .join(' ');
    const jobs = (v: string) =>
      norm(v)
        .split(/ and /)
        .map((j) => j.trim())
        .sort();
    const bad: string[] = [];
    for (const m of ENQUIRY_TRIAGE_CORPUS) {
      const accepted = m.expected.acceptedWork;
      const work = m.expected.details?.work;
      if (!work) {
        if (accepted) bad.push(`${m.id}: list without a stated work`);
        continue;
      }
      if (accepted?.[0] !== work) bad.push(`${m.id}: first entry is not the stated work`);
      const email = norm(`${m.subject} ${m.body}`);
      for (const answer of accepted ?? []) {
        const sameJobs = JSON.stringify(jobs(answer)) === JSON.stringify(jobs(work));
        const inEmail = jobs(answer).every((j) => email.includes(j));
        if (!sameJobs || !inEmail) bad.push(`${m.id}: ${answer}`);
      }
    }
    expect(bad).toEqual([]);
    expect(
      ENQUIRY_TRIAGE_CORPUS.find((m) => m.id === 'enq-dent-1')?.expected.acceptedWork
    ).toContain('a check up and a filling looked at');
  });

  it('covers several languages', () => {
    const ids = ENQUIRY_TRIAGE_CORPUS.map((m) => m.id);
    for (const lang of ['es', 'pt', 'fr', 'pl'])
      expect(ids.some((i) => i.includes(`-${lang}-`))).toBe(true);
  });

  it('lets the pre-filter settle some machine mail and none of the enquiries', () => {
    const hit = (m: (typeof ENQUIRY_TRIAGE_CORPUS)[number]) =>
      prefilterMail({ subject: m.subject, body: m.body });
    for (const m of ENQUIRY_TRIAGE_CORPUS.filter((x) => x.expected.triageClass === 'new_enquiry')) {
      expect(hit(m)).toBeNull();
    }
    expect(ENQUIRY_TRIAGE_CORPUS.filter((m) => hit(m)).length).toBeGreaterThanOrEqual(3);
  });
});
