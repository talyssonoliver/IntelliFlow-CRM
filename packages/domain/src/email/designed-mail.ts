/**
 * The top of a reply sent in the workspace's design (MVP-012): the workspace's name over a thin
 * line. The server writes it and the mail lists leave it out, so both know it from here.
 */

/** The sheet the design is drawn on. */
export const DESIGN_PAPER_STYLE = 'max-width:640px;background-color:#ffffff';
/** The line under the workspace's name. */
export const DESIGN_HEADER_RULE = 'border-bottom:1px solid #e2e5e9';

/**
 * A sent mail without the workspace's name above its message, for a list that shows its first
 * words. Only when the mail itself starts with our design: one quoted or forwarded under somebody's
 * own words is left whole.
 */
export function withoutDesignHeader(html: string): string {
  const rule = html.indexOf(DESIGN_HEADER_RULE);
  if (rule === -1) return html;
  const opening = html.slice(0, html.lastIndexOf('<', rule));
  const isOurs =
    opening.includes(DESIGN_PAPER_STYLE) && opening.replaceAll(/<[^<>]*>/g, '').trim() === '';
  const end = isOurs ? html.indexOf('</td>', rule) : -1;
  return end === -1 ? html : html.slice(end);
}
