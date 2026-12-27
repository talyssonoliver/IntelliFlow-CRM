/**
 * MVP-012 (owner 25/12): the look of a reply Aurora drafted, and the photo signature under it.
 */
import { describe, expect, it } from 'vitest';
import { photoSignatureSchema, type PhotoSignature } from '@intelliflow/validators';
import { withoutDesignHeader } from '@intelliflow/domain';
import { buildDesignedEmail, cleanMessageHtml } from '../designed-reply';
import {
  buildPhotoSignature,
  cleanSignatureHtml,
  htmlToText,
  readPhotoSignature,
  signatureText,
} from '../photo-signature';
import { sanitizeEmailHtml } from '../email-html-sanitizer';
import { sanitizeSignatureHtml } from '../signature-sanitizer';

const photo: PhotoSignature = {
  photoUrl: 'https://images.example.com/me.png?w=112&h=112',
  name: 'Sam O\u2019Neil',
  role: 'Founder',
  company: 'Fences & Sons',
  link: 'https://fences.example.com/',
};
const signatureHtml = buildPhotoSignature(photo);
const design = { workspaceName: 'Fences & <Sons>', signatureHtml };
const MESSAGE = '<p>Hi Robert,</p><p>Thursday at 10 works.</p>';

describe('buildDesignedEmail', () => {
  it('puts the workspace name, the message and one signature in the mail, in that order', () => {
    const { html, text } = buildDesignedEmail(MESSAGE, design);
    const at = (part: string) => html.indexOf(part);
    expect(at('Fences &amp; &lt;Sons&gt;')).toBeGreaterThan(0);
    expect(at(MESSAGE)).toBeGreaterThan(at('Fences &amp; &lt;Sons&gt;'));
    expect(at(signatureHtml)).toBeGreaterThan(at(MESSAGE));
    expect(html.split(signatureHtml)).toHaveLength(2);
    expect(html).not.toContain('<Sons>');
    expect(text).toBe(
      'Hi Robert,\n\nThursday at 10 works.\n\nSam O\u2019Neil\nFounder, Fences & Sons\nhttps://fences.example.com/'
    );
  });

  it('adds nothing when there is no signature or no workspace name', () => {
    const { html, text } = buildDesignedEmail(MESSAGE, {
      workspaceName: null,
      signatureHtml: null,
    });
    expect(html).not.toContain('<img');
    expect(html).not.toContain('border-bottom');
    expect(text).toBe('Hi Robert,\n\nThursday at 10 works.');
  });

  it('signs above the mail quoted at the end, in both parts', () => {
    const quote = '<blockquote><p>On Monday:</p><blockquote><p>Older</p></blockquote></blockquote>';
    const { html, text } = buildDesignedEmail(cleanMessageHtml(MESSAGE + quote), design);
    expect(html.indexOf(signatureHtml)).toBeGreaterThan(html.indexOf('Thursday at 10'));
    expect(html.indexOf(quote)).toBeGreaterThan(html.indexOf(signatureHtml));
    expect(html.split(signatureHtml)).toHaveLength(2);
    expect(text.indexOf('Founder')).toBeLessThan(text.indexOf('On Monday:'));
  });

  it.each([
    ['is followed by more text', `${MESSAGE}<blockquote>Quoted</blockquote><p>And one more.</p>`],
    [
      'sits inside a table',
      `${MESSAGE}<table><tbody><tr><td><blockquote>Quoted</blockquote></td></tr></tbody></table>`,
    ],
    [
      'is followed by a picture',
      `${MESSAGE}<blockquote>Quoted</blockquote><img src="https://images.example.com/a.png" />`,
    ],
    ['is all there is', '<blockquote>Quoted</blockquote>'],
  ])('leaves a quote where it is when it %s', (_when, message) => {
    const { html } = buildDesignedEmail(cleanMessageHtml(message), design);
    expect(html).toContain(message);
    expect(html.indexOf(signatureHtml)).toBeGreaterThan(html.indexOf(message));
  });

  const WROTE = 'On Mon, 21 Dec 2026 at 10:00, Robert &lt;robert@example.invalid&gt; wrote:';
  it.each([
    [
      'with empty lines after it',
      `${MESSAGE}<blockquote>Quoted</blockquote><p><br /></p><div><br /></div><br />`,
    ],
    [
      'with the line a mail program writes above it',
      `${MESSAGE}<p>${WROTE}</p><blockquote>Quoted</blockquote>`,
    ],
    [
      'as Gmail wraps it',
      `${MESSAGE}<br /><div><div>${WROTE}<br /></div><blockquote>Quoted</blockquote></div>`,
    ],
    ['when that line is loose text', `${MESSAGE}${WROTE}<br /><blockquote>Quoted</blockquote>`],
    [
      'when that line ends the block of the last words',
      `${MESSAGE}<div>See you there.<br />${WROTE}</div><blockquote>Quoted</blockquote>`,
    ],
    [
      'when that line runs over two lines',
      `${MESSAGE}<p>On Mon, 21 Dec 2026 at 10:00, Robert<br />&lt;robert@example.invalid&gt; wrote:</p><blockquote>Quoted</blockquote>`,
    ],
    [
      'when the source breaks that line',
      `${MESSAGE}<p>On Mon, 21 Dec 2026,\nRobert\nwrote:</p><blockquote>Quoted</blockquote>`,
    ],
    [
      'when that line has the name last',
      `${MESSAGE}<p>Am Mo., 21. Dez. 2026 schrieb Robert:</p><blockquote>Quoted</blockquote>`,
    ],
    [
      'when it comes in two pieces',
      `${MESSAGE}<blockquote>Quoted</blockquote><br /><blockquote>Older</blockquote>`,
    ],
    [
      'when the words and the quote share one wrapper',
      `<div>${MESSAGE}<div>${WROTE}</div><blockquote>Quoted</blockquote></div>`,
    ],
  ])('signs above the quote %s', (_how, message) => {
    const { html, text } = buildDesignedEmail(cleanMessageHtml(message), design);
    const signed = html.indexOf(signatureHtml);
    expect(signed).toBeGreaterThan(html.indexOf('Thursday at 10'));
    expect(html.indexOf('Quoted')).toBeGreaterThan(signed);
    if (message.includes('wrote:')) expect(html.indexOf('wrote:')).toBeGreaterThan(signed);
    for (const tag of ['div', 'p', 'blockquote']) {
      expect(html.split(`<${tag}`).length).toBe(html.split(`</${tag}>`).length);
    }
    expect(text.indexOf('Founder')).toBeLessThan(text.indexOf('Quoted'));
  });

  it('keeps the person\u2019s own last line, though it stands right above the quote', () => {
    const { html } = buildDesignedEmail(
      `${MESSAGE}<p>As you wrote, it is fine.</p><blockquote>Quoted</blockquote>`,
      design
    );
    expect(html.indexOf('it is fine.')).toBeLessThan(html.indexOf(signatureHtml));
  });

  it('stays quick on a mail with very many empty lines', () => {
    const started = performance.now();
    const { html } = buildDesignedEmail(
      `${MESSAGE}<blockquote>Quoted</blockquote>${'<br />'.repeat(200_000)}`,
      design
    );
    expect(html.indexOf('Quoted')).toBeGreaterThan(html.indexOf(signatureHtml));
    // Cleaning every line took 4 to 6 seconds.
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('leaves a design that is quoted or forwarded in the list preview', () => {
    const { html } = buildDesignedEmail(MESSAGE, design);
    for (const mail of [`<p>See below.</p>${html}`, `<blockquote>Hello</blockquote>${html}`]) {
      expect(withoutDesignHeader(mail)).toBe(mail);
    }
    const ordinary =
      '<table><tr><td style="border-bottom:1px solid #e2e5e9">Price</td></tr></table>';
    expect(withoutDesignHeader(ordinary)).toBe(ordinary);
  });

  it('starts a list preview with the message, also once stored', () => {
    const { html } = buildDesignedEmail(MESSAGE, design);
    for (const mail of [html, sanitizeEmailHtml(html) ?? '']) {
      const words = withoutDesignHeader(mail).replace(/<[^>]{0,500}>/g, '');
      expect(words.startsWith('Hi Robert,')).toBe(true);
    }
    expect(withoutDesignHeader(MESSAGE)).toBe(MESSAGE);
  });

  it('reads without pictures, styles or a light mode', () => {
    const { html } = buildDesignedEmail(MESSAGE, design);
    // A blocked picture leaves the person's name; nothing is drawn from the background or a <style>.
    expect(html).toContain('alt="Sam O\u2019Neil"');
    expect(html).not.toMatch(/<style|background-image|<script/i);
    expect(html).toContain('<meta name="color-scheme" content="light">');
    // Every colour that fills an area is set beside the text colours, never left to the reader.
    expect(html).toMatch(/background-color:#ffffff/);
    expect(html).toMatch(/color:#343a41/);
  });

  it('stays far under the size where Gmail cuts a mail off (102 KB)', () => {
    const long =
      '<p>A long paragraph of about one hundred characters, written again and again for size.</p>';
    const { html } = buildDesignedEmail(long.repeat(200), design);
    expect(Buffer.byteLength(html)).toBeLessThan(102 * 1024);
    const own = Buffer.byteLength(html) - Buffer.byteLength(long.repeat(200));
    expect(own).toBeLessThan(4 * 1024);
  });

  it('keeps its message and signature when the sent mail is stored and shown again', () => {
    const stored = sanitizeEmailHtml(buildDesignedEmail(MESSAGE, design).html) ?? '';
    expect(stored).toContain('Thursday at 10 works.');
    expect(stored).toContain('Sam O\u2019Neil');
    expect(stored).toContain('src="https://images.example.com/me.png');
  });

  it('cleans the message, so an open tag or a closing table cannot break the layout', () => {
    const body = cleanMessageHtml('<p>Hello <b>there</p></td></tr></table><script>x()</script>');
    expect(body).toContain('Hello');
    expect(body).not.toMatch(/<\/t(?:d|r|able)>|script/);
    expect((body.match(/<b>/g) ?? []).length).toBe((body.match(/<\/b>/g) ?? []).length);
  });
});

describe('photo signature', () => {
  it('reads back the values it was written from, whatever they contain', () => {
    for (const values of [
      photo,
      { photoUrl: photo.photoUrl, name: 'Sam' },
      { photoUrl: photo.photoUrl, name: '"><script>x()</script>&lt;', role: "R&D's <lead>" },
      { photoUrl: photo.photoUrl, name: 'Sam', company: 'Acme', link: 'https://acme.example.com/' },
    ] satisfies PhotoSignature[]) {
      const html = buildPhotoSignature(values);
      expect(html).not.toContain('<script>');
      expect(readPhotoSignature(html)).toEqual(values);
      expect(cleanSignatureHtml(html)).toBe(html);
    }
  });

  it('gives a pasted or changed signature no more than today\u2019s cleaning allows', () => {
    for (const html of [
      '<p style="border-radius:20px">Me</p><script>x()</script>',
      signatureHtml.replace('<tr>', '<tr onclick="x()">'),
      `${signatureHtml}<img src="https://tracker.example.com/p.gif">`,
      signatureHtml.replace('https://fences', 'javascript:fences'),
    ]) {
      expect(readPhotoSignature(html)).toBeNull();
      expect(cleanSignatureHtml(html)).toBe(sanitizeSignatureHtml(html));
    }
  });

  it.each([
    'http://images.example.com/me.png',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    '//images.example.com/me.png',
    // An address with a sign-in in it, built from parts so it never looks like a real one.
    ['https://', 'name', ':', 'word', '@', 'images.example.invalid/me.png'].join(''),
    'https://localhost/me.png',
    'https://127.0.0.1/me.png',
    'https://[::1]/me.png',
    'https://nas.local/me.png',
    'https://intranet/me.png',
    'me.png',
    '',
  ])('refuses %s as an address for the photo or the link', (address) => {
    expect(photoSignatureSchema.safeParse({ ...photo, photoUrl: address }).success).toBe(false);
    expect(photoSignatureSchema.safeParse({ ...photo, link: address }).success).toBe(false);
  });

  it('asks for the company name and its address together', () => {
    const { company: _c, ...noCompany } = photo;
    const { link: _l, ...noLink } = photo;
    expect(photoSignatureSchema.safeParse(noCompany).success).toBe(false);
    expect(photoSignatureSchema.safeParse(noLink).success).toBe(false);
  });

  it('keeps the photo in shape in mail programs that ignore its size attributes', () => {
    expect(signatureHtml).toContain('width:56px;height:56px;object-fit:cover');
  });

  it('spells out where a link goes, once', () => {
    const link = (href: string, label: string) => `<p>See <a href="${href}">${label}</a>.</p>`;
    const site = 'https://fences.example.com/?a=1&amp;b=2';
    expect(htmlToText(link(site, '<b>our work</b>'))).toBe(
      'See our work (https://fences.example.com/?a=1&b=2).'
    );
    expect(htmlToText(link(site, site))).toBe('See https://fences.example.com/?a=1&b=2.');
    expect(htmlToText(link('mailto:sam@fences.example.com?subject=Hi', 'Sam'))).toBe(
      'See Sam (sam@fences.example.com).'
    );
    expect(htmlToText(link('tel:02079460000', '020 7946 0000'))).toBe('See 020 7946 0000.');
    expect(htmlToText(link('#top', 'the top'))).toBe('See the top.');
    expect(htmlToText('<p>No <a>address</a></p>')).toBe('No address');
    // A list preview has room for the words only.
    expect(htmlToText(link(site, 'our work'), { links: false })).toBe('See our work.');
  });

  it('starts a line where a block starts, though the words before it have no block', () => {
    expect(htmlToText('Hi Sam,<div>Thursday works.</div>')).toBe('Hi Sam,\nThursday works.');
    expect(htmlToText('Bring:<ul><li>keys</li><li>plans</li></ul>')).toBe('Bring:\nkeys\nplans');
    expect(htmlToText('Hi<p>there</p>')).toBe('Hi\nthere');
  });

  it('writes any signature as text, a line per block', () => {
    expect(htmlToText('<p>Sam &amp; Co</p><p>Call<br>me &lt;soon&gt;</p>')).toBe(
      'Sam & Co\n\nCall\nme <soon>'
    );
    expect(signatureText('<p>Sam</p><p>Fences</p>')).toBe('Sam\nFences');
  });
});
