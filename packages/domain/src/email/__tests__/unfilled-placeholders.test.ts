import { describe, expect, it } from 'vitest';
import { findUnfilledInPlainText, findUnfilledPlaceholders } from '../unfilled-placeholders';

describe('findUnfilledPlaceholders (owner 25/12)', () => {
  it('lists every gap once, in reading order, across subject and body', () => {
    expect(
      findUnfilledPlaceholders(
        'Re: [Service]',
        'Our Companies House number is [COMPANY NUMBER].\n[your name]\n[COMPANY NUMBER]'
      )
    ).toEqual(['[Service]', '[COMPANY NUMBER]', '[your name]']);
  });

  it('finds a gap in HTML, also when formatting splits it', () => {
    expect(findUnfilledPlaceholders('', '<p>Our number is [<b>COMPANY</b> NUMBER]</p>')).toEqual([
      '[COMPANY NUMBER]',
    ]);
  });

  it('leaves a mail server tag in the subject alone', () => {
    for (const subject of [
      'Re: [EXTERNAL] Quote',
      'Fw: [EXT] Fence',
      '[External email] Quote',
      '[SUSPECTED SPAM] Quote',
    ]) {
      expect(findUnfilledPlaceholders(subject)).toEqual([]);
    }
  });

  it('finds a gap that only starts like a mail tag, and any such text in the body', () => {
    expect(findUnfilledPlaceholders('[EXT NUMBER]', '[External accountant name] [EXT]')).toEqual([
      '[EXT NUMBER]',
      '[External accountant name]',
      '[EXT]',
    ]);
  });

  it('finds a gap followed by round brackets, also over a line break', () => {
    expect(findUnfilledPlaceholders('', '[Your name]<br>(Owner)')).toEqual(['[Your name]']);
    expect(findUnfilledPlaceholders('', '[Your name](Owner)')).toEqual(['[Your name]']);
  });

  it.each([
    ['[\u00c9tat]', '[\u00c9tat]'],
    ['[\u00a3 price]', '[\u00a3 price]'],
    ['[\u00a3]', '[\u00a3]'],
    ['[2 dates]', '[2 dates]'],
    ['[____]', '[____]'],
    ['[COMPANY<br>NUMBER]', '[COMPANY NUMBER]'],
    ['[COMPANY\nNUMBER]', '[COMPANY NUMBER]'],
    ['[Terms &amp; price]', '[Terms & price]'],
    [`[${'long '.repeat(40)}note]`, `[${'long '.repeat(40)}note]`],
  ])('finds %j', (body, gap) => {
    expect(findUnfilledPlaceholders('', body)).toEqual([gap]);
  });

  it('finds a gap between angle brackets in plain text, which is not a tag', () => {
    expect(
      findUnfilledInPlainText(
        'Quote <a [Service]>',
        'Write to <info@[YOUR DOMAIN]> <b [Your name]>'
      )
    ).toEqual(['[Service]', '[YOUR DOMAIN]', '[Your name]']);
    expect(findUnfilledPlaceholders('', '<img alt="[logo]"> Hi')).toEqual([]);
  });

  it('shows a gap as the reader sees it, also when the HTML writes a character as a code', () => {
    const seen = ['[Tom\'s "A&B" <price>]'];
    expect(
      findUnfilledPlaceholders('', '<p>[Tom&#39;s &quot;A&amp;B&quot; &lt;price&gt;]</p>')
    ).toEqual(seen);
    expect(findUnfilledInPlainText('', seen[0])).toEqual(seen);
    expect(findUnfilledInPlainText('', '[A &lt; B]')).toEqual(['[A &lt; B]']);
  });

  it('reads only what the reader sees', () => {
    expect(
      findUnfilledPlaceholders('', '<style>a[href]{color:red}</style><!--[if mso]>x<![endif]-->Hi')
    ).toEqual([]);
  });

  it('finds a gap typed next to a non-breaking space', () => {
    expect(findUnfilledPlaceholders('', '<p>[&nbsp;Your&nbsp;name ]</p>')).toEqual([
      '[ Your name ]',
    ]);
  });

  it('leaves links, footnotes and empty brackets alone', () => {
    expect(
      findUnfilledPlaceholders(
        null,
        'See [our site](https://example.invalid), note [1], [ ], [...]'
      )
    ).toEqual([]);
  });
});
