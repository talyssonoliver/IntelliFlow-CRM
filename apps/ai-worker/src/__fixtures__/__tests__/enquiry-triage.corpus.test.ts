import { describe, it, expect } from 'vitest';
import { TRIAGE_CLASSES, prefilterMail } from '@intelliflow/domain';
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
