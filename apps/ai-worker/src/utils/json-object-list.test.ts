import { describe, expect, it } from 'vitest';
import { findJsonObjectList } from './json-object-list';

const list = [{ action: 'SEND_EMAIL', text: 'Hi [Name], about [Company]' }, { action: 'CALL' }];

describe('findJsonObjectList', () => {
  it('keeps the complete items when another one lacks the required key', () => {
    const call = { action: 'CALL', title: 'Call' };
    const text = JSON.stringify([call, { title: 'Send brochure' }, null, 'Email']);
    expect(findJsonObjectList(text, 'action')).toEqual([call]);
  });

  it.each([
    ['the list alone', JSON.stringify(list)],
    ['a code fence', '```json\n' + JSON.stringify(list, null, 2) + '\n```'],
    ['prose with brackets around it', `For [Lead] I suggest: ${JSON.stringify(list)} [end]`],
    ['a wrapping object', JSON.stringify({ recommendations: list })],
  ])('reads %s', (_name, text) => {
    expect(findJsonObjectList(text, 'action')).toEqual(list);
  });

  it('keeps lone brackets and escaped quotes inside a text', () => {
    const odd = [{ action: 'CALL', text: 'say \\ "hello]" then [' }];

    expect(findJsonObjectList(JSON.stringify(odd), 'action')).toEqual(odd);
  });

  it('does not take a nested list out of a cut-off answer', () => {
    const cutOff = '[{"action":"CALL","relatedLeads":[{"id":"1","name":"A"}],"title":"Ca';

    expect(findJsonObjectList(cutOff, 'action')).toBeNull();
  });

  it.each([
    ['no list', 'Nothing to suggest.'],
    ['an empty list', '[]'],
    ['a list of texts', '["CALL"]'],
    ['a list without a complete item', '[{"title":"Call"}, null]'],
    ['only opening brackets', '['.repeat(60_000)],
  ])('finds nothing in %s', (_name, text) => {
    expect(findJsonObjectList(text, 'action')).toBeNull();
  });
});
