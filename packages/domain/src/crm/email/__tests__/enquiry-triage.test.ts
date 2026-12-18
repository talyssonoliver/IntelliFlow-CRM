import { describe, it, expect } from 'vitest';
import {
  TRIAGE_CLASSES,
  TRIAGE_CONFIDENCE_FLOOR,
  prefilterMail,
  settleClassification,
  verifyExtraction,
  type RawExtraction,
} from '../enquiry-triage';

describe('TRIAGE_CLASSES', () => {
  it('names the four classes of the row', () => {
    expect([...TRIAGE_CLASSES]).toEqual([
      'new_enquiry',
      'existing_customer',
      'supplier',
      'spam_automated',
    ]);
  });
});

describe('prefilterMail', () => {
  const person = { subject: 'Quote for a new bathroom', body: 'Hi, can you quote for a bathroom?' };

  it('lets a person asking for work through to the model', () => {
    expect(prefilterMail(person)).toBeNull();
  });

  it.each([
    ['Automatic reply: Quote for a new bathroom', 'I am away.'],
    ['Out of Office: back on Monday', 'x'],
    ['Undeliverable: your message', 'x'],
    ['Delivery Status Notification (Failure)', 'x'],
    ['Mail delivery failed: returning message to sender', 'x'],
    ['Our December newsletter', 'Read on. Click unsubscribe to stop these.'],
  ])('settles %s without the model', (subject, body) => {
    const hit = prefilterMail({ subject, body });
    expect(hit?.triageClass).toBe('spam_automated');
    expect(hit?.reason).toMatch(/\S/);
  });

  it('keeps a real enquiry that mentions unsubscribing in passing', () => {
    expect(
      prefilterMail({
        subject: 'Boiler repair',
        body: 'Please can you fix my boiler this week. I was told to unsubscribe from the old firm.',
      })
    ).toBeNull();
  });

  it('settles a mail whose body is an unsubscribe footer with a view-in-browser line', () => {
    const hit = prefilterMail({
      subject: '20% off this week',
      body: 'Big sale. View this email in your browser. To unsubscribe click here.',
    });
    expect(hit?.triageClass).toBe('spam_automated');
  });
});

describe('settleClassification', () => {
  it('accepts a confident class', () => {
    expect(settleClassification({ triageClass: 'supplier', confidence: 0.9 })).toEqual({
      outcome: 'classified',
      triageClass: 'supplier',
    });
  });

  it('sends a low-confidence result to the needs-a-look list, with no class kept', () => {
    expect(
      settleClassification({
        triageClass: 'new_enquiry',
        confidence: TRIAGE_CONFIDENCE_FLOOR - 0.01,
      })
    ).toEqual({ outcome: 'needs_look' });
  });

  it('treats a missing or non-finite confidence as unsure', () => {
    expect(settleClassification({ triageClass: 'new_enquiry', confidence: Number.NaN })).toEqual({
      outcome: 'needs_look',
    });
  });
});

describe('prefilterMail: newsletter subjects', () => {
  it('does not discard a real enquiry only because its subject says newsletter', () => {
    expect(
      prefilterMail({
        subject: 'Quote for newsletter design',
        body: 'Please quote for designing our monthly newsletter.',
      })
    ).toBeNull();
  });
});

describe('verifyExtraction', () => {
  const text = [
    'Hello, I need the kitchen rewired and a new consumer unit.',
    'The house is at 14 Mill Lane, SW1A 1AA.',
    'Ideally in the first week of March. Budget is about 3,500 pounds.',
    'You can ring me on 07700 900123.',
  ].join('\n');

  const raw: RawExtraction = {
    work: {
      value: 'kitchen rewire and new consumer unit',
      quote: 'the kitchen rewired and a new consumer unit',
    },
    address: { value: '14 Mill Lane', quote: '14 Mill Lane' },
    postcode: { value: 'SW1A 1AA', quote: 'SW1A 1AA' },
    when: { value: 'first week of March', quote: 'first week of March' },
    budget: { value: 'about 3,500 pounds', quote: 'Budget is about 3,500 pounds' },
    phone: { value: '07700 900123', quote: '07700 900123' },
  };

  it('keeps every field the email text supports', () => {
    expect(verifyExtraction(raw, text)).toEqual({
      work: 'kitchen rewire and new consumer unit',
      address: '14 Mill Lane',
      postcode: 'SW1A 1AA',
      when: 'first week of March',
      budget: 'Budget is about 3,500 pounds',
      phone: '07700 900123',
    });
  });

  it('drops a phone number that is not in the email, even when the quote is', () => {
    const out = verifyExtraction(
      { ...raw, phone: { value: '07700 900999', quote: 'ring me' } },
      text
    );
    expect(out.phone).toBeNull();
  });

  it('accepts a phone written differently in the email (spaces, dashes, +44)', () => {
    const out = verifyExtraction(
      { ...raw, phone: { value: '07700900123', quote: '07700 900123' } },
      text
    );
    expect(out.phone).toBe('07700900123');
    const plus44 = verifyExtraction(
      { ...raw, phone: { value: '+44 7700 900123', quote: '07700 900123' } },
      'ring +44 7700 900123 please'
    );
    expect(plus44.phone).toBe('+44 7700 900123');
  });

  it('does not take a postcode that is only part of the one the email states', () => {
    expect(
      verifyExtraction(
        { ...raw, postcode: { value: 'W1A 1AA', quote: 'W1A 1AA' } },
        'Address: SW1A 1AA'
      ).postcode
    ).toBeNull();
    expect(
      verifyExtraction(
        { ...raw, postcode: { value: 'SW1A 1AA', quote: 'SW1A 1AA' } },
        'Address: SW1A 1AA.'
      ).postcode
    ).toBe('SW1A 1AA');
  });

  it('drops a postcode that is not in the email', () => {
    expect(
      verifyExtraction({ ...raw, postcode: { value: 'E1 6AN', quote: 'E1 6AN' } }, text).postcode
    ).toBeNull();
  });

  it('accepts a postcode written without its space or in lower case', () => {
    expect(
      verifyExtraction({ ...raw, postcode: { value: 'SW1A 1AA', quote: 'sw1a1aa' } }, 'at sw1a1aa')
        .postcode
    ).toBe('SW1A 1AA');
  });

  it('rejects a postcode value that is not postcode-shaped', () => {
    expect(
      verifyExtraction(
        { ...raw, postcode: { value: 'Mill Lane', quote: 'Mill Lane' } },
        'Mill Lane'
      ).postcode
    ).toBeNull();
  });

  it('drops a text field whose quote is not in the email', () => {
    const out = verifyExtraction(
      { ...raw, budget: { value: 'five thousand', quote: 'my budget is five thousand' } },
      text
    );
    expect(out.budget).toBeNull();
  });

  it('matches quotes across whitespace and case differences', () => {
    const out = verifyExtraction(
      { ...raw, when: { value: 'First week of March', quote: 'FIRST   WEEK of\nmarch' } },
      text
    );
    // The kept value is the email's own wording, not the model's.
    expect(out.when).toBe('first week of March');
  });

  it('keeps the email wording of a budget, never a figure the email does not state', () => {
    const mismatch = verifyExtraction(
      { ...raw, budget: { value: '3,500', quote: '£350,000' } },
      'My budget is £350,000 for the extension.'
    );
    expect(mismatch.budget).toBe('£350,000');
    const invented = verifyExtraction(
      { ...raw, budget: { value: '3,500', quote: '3,500' } },
      'My budget is £350,000 for the extension.'
    );
    expect(invented.budget).toBeNull();
  });

  it('drops a work value with a word its quote does not hold', () => {
    const out = verifyExtraction(
      { ...raw, work: { value: 'full house rewire', quote: 'the kitchen rewired' } },
      text
    );
    expect(out.work).toBeNull();
  });

  it('does not take an address word for the start of a longer one ("Mill" is not "Millbank")', () => {
    const wrong = verifyExtraction(
      { ...raw, address: { value: '14 Mill Lane', quote: '14 Millbank Lane' } },
      'Please come to 14 Millbank Lane, Leeds.'
    );
    expect(wrong.address).toBeNull();
    const right = verifyExtraction(
      { ...raw, address: { value: '14 Mill Lane', quote: '14 Mill Lane' } },
      'Please come to 14 Mill Lane, Leeds.'
    );
    expect(right.address).toBe('14 Mill Lane');
  });

  it('still lets a work word be cut short, the one place a prefix is allowed', () => {
    const out = verifyExtraction(
      { ...raw, work: { value: 'rewire kitchen', quote: 'kitchen rewired' } },
      'We need the kitchen rewired.'
    );
    expect(out.work).toBe('rewire kitchen');
  });

  it('does not assemble an address from words and numbers that sit apart in the quote', () => {
    const quote = 'Flat 14 is cold; our builder Mill said Lane closures start in May';
    const out = verifyExtraction(
      { ...raw, address: { value: '14 Mill Lane', quote } },
      `Hello. ${quote}.`
    );
    expect(out.address).toBeNull();
    expect(
      verifyExtraction(
        { ...raw, address: { value: '14 Mill Lane', quote: 'at 14 Mill Lane, SW1A' } },
        'at 14 Mill Lane, SW1A'
      ).address
    ).toBe('14 Mill Lane');
  });

  it.each([
    '+44 (0)20 7946 0000',
    '+44 20 7946 0000',
    '0044 20 7946 0000',
    '020 7946 0000',
    '(020) 7946-0000',
    '+442079460000',
  ])('accepts a London number written as %s for any other form of it', (written) => {
    for (const stated of [
      '+44 (0)20 7946 0000',
      '+44 20 7946 0000',
      '0044 20 7946 0000',
      '020 7946 0000',
    ]) {
      const out = verifyExtraction(
        { ...raw, phone: { value: stated, quote: written } },
        `Please ring me on ${written} after five.`
      );
      expect(out.phone).toBe(stated);
    }
  });

  it('does not match a different number that only shares the trunk prefix or country code', () => {
    const text = 'Ring 020 7946 0001 please.';
    for (const stated of ['+44 (0)20 7946 0000', '020 7946 0000', '0044 20 7946 0000']) {
      expect(
        verifyExtraction({ ...raw, phone: { value: stated, quote: '020 7946 0001' } }, text).phone
      ).toBeNull();
    }
  });

  it('keeps an explicit country code: +1 207 946 0000 is not the UK number 020 7946 0000', () => {
    const out = verifyExtraction(
      { ...raw, phone: { value: '020 7946 0000', quote: '+1 207 946 0000' } },
      'Ring +1 207 946 0000'
    );
    expect(out.phone).toBeNull();
  });

  it.each(['+1 207 946 0000', '+33 20 7946 0000', '0033 20 7946 0000', '+1 0 207 946 0000'])(
    'does not let a foreign number (%s) verify a UK value',
    (written) => {
      for (const stated of ['020 7946 0000', '+44 20 7946 0000', '2079460000']) {
        expect(
          verifyExtraction(
            { ...raw, phone: { value: stated, quote: written } },
            `Ring ${written} please`
          ).phone
        ).toBeNull();
      }
    }
  );

  it('still verifies +44 and 0044 spans for a UK value, and a foreign value for its own number', () => {
    for (const written of ['+44 20 7946 0000', '0044 20 7946 0000', '+44 (0) 20 7946 0000']) {
      expect(
        verifyExtraction(
          { ...raw, phone: { value: '020 7946 0000', quote: written } },
          `Ring ${written}`
        ).phone
      ).toBe('020 7946 0000');
    }
    expect(
      verifyExtraction(
        { ...raw, phone: { value: '+1 207 946 0000', quote: '+1 207 946 0000' } },
        'Ring +1 207 946 0000'
      ).phone
    ).toBe('+1 207 946 0000');
  });

  it('does not join the digits of unrelated numbers into a phone number', () => {
    const out = verifyExtraction(
      { ...raw, phone: { value: '07700 900123', quote: 'Order 07700' } },
      'Order 07700. Budget 900123 pounds.'
    );
    expect(out.phone).toBeNull();
  });

  it('accepts a phone found as one phone-shaped span among other numbers', () => {
    const out = verifyExtraction(
      { ...raw, phone: { value: '020 7946 0000', quote: '020 7946 0000' } },
      'Order 12345, ring me on (020) 7946-0000 after 5pm.'
    );
    expect(out.phone).toBe('020 7946 0000');
  });

  it.each([
    ['£350,000', '50,000'],
    ['£350,000', '£350'],
    ['£350,000', '350'],
    ['21 March', '1 March'],
    ['3.5k budget', '5k budget'],
  ])('rejects a quote cut out of the middle of a larger token (%s, %s)', (email, quote) => {
    const text = `My budget is ${email} for the job.`;
    expect(verifyExtraction({ ...raw, budget: { value: quote, quote } }, text).budget).toBeNull();
  });

  it('keeps a quote that sits on token boundaries, and slices the valid occurrence', () => {
    const text = 'Not 21 March but 1 March works. Budget £350,000.';
    const when = verifyExtraction({ ...raw, when: { value: '1 March', quote: '1 March' } }, text);
    expect(when.when).toBe('1 March');
    const budget = verifyExtraction(
      { ...raw, budget: { value: '£350,000', quote: '£350,000' } },
      text
    );
    expect(budget.budget).toBe('£350,000');
    // The first occurrence ("1 March" inside "21 March") is skipped for the real one later on.
    expect(text.indexOf('1 March')).toBeLessThan(text.lastIndexOf('1 March'));
  });

  it.each([
    ['Flat 12. 07700 900123 thanks'],
    ['ring 07700 900123 - 5pm'],
    ['ring 07700\u00A0900123 please'],
    ['ring 07700\u2009900123 please'],
    ['ring 07700\u202F900123 please'],
    ['ring 07700\u2013900123 please'],
    ['ring 07700\u2010900123 please'],
  ])('finds a phone inside a longer number run or with unicode spacing (%s)', (text) => {
    const out = verifyExtraction(
      { ...raw, phone: { value: '07700 900123', quote: '07700 900123' } },
      text
    );
    expect(out.phone).toBe('07700 900123');
  });

  it('gives null for absent, empty or blank fields', () => {
    const out = verifyExtraction(
      {
        work: null,
        address: { value: '  ', quote: '' },
        postcode: null,
        when: null,
        budget: null,
        phone: null,
      },
      text
    );
    expect(out).toEqual({
      work: null,
      address: null,
      postcode: null,
      when: null,
      budget: null,
      phone: null,
    });
  });

  it('does not accept a quote of one or two characters as evidence', () => {
    expect(
      verifyExtraction({ ...raw, work: { value: 'rewire', quote: 'a' } }, text).work
    ).toBeNull();
  });
});
