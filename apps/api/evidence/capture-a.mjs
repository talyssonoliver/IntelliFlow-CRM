// Stage A: before any reply is sent. Dashboard card + leads waiting list at 390 and desktop, measured.
import { openBrowser, signIn, BASE, SCRATCH, PHONE, DESKTOP } from './browser.mjs';
import path from 'node:path'; import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
const shots = path.join(SCRATCH, 'shots'); mkdirSync(shots, { recursive: true });
const leads = Object.fromEntries(readFileSync(path.join(SCRATCH, 'leads.txt'), 'utf8').trim().split('\n').map((l) => l.split('|').reverse()));
const { context, page } = await openBrowser();
await signIn(page);
const measures = {};
async function settle(p = page) {
  await p.waitForLoadState('networkidle').catch(() => {});
  const accept = p.getByRole('button', { name: /accept all/i });
  if (await accept.count()) await accept.first().click().catch(() => {});
  await p.waitForTimeout(1800);
}
async function overflow(label) {
  const m = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScrollWidth: document.body.scrollWidth }));
  m.noHorizontalScroll = m.scrollWidth <= m.clientWidth;
  measures[label] = m; return m;
}
for (const [name, vp] of [['390', PHONE], ['desktop', DESKTOP]]) {
  await page.setViewportSize(vp);
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' }); await settle();
  await page.screenshot({ path: path.join(shots, `a1-dashboard-${name}.png`) });
  const card = page.getByText(/waiting for a reply/i).first();
  await card.scrollIntoViewIfNeeded().catch(() => {});
  await page.screenshot({ path: path.join(shots, `a2-dashboard-waiting-card-${name}.png`) });
  const cardText = await page.locator('text=/\\d+ waiting for a reply/').first().innerText().catch(() => null);
  const dashRows = await page.locator('a:has-text("Reply")').allInnerTexts().catch(() => []);
  measures[`dashboard-${name}-card`] = { cardText, rows: dashRows.map((t) => t.replace(/\s+/g, ' ')) };
  await overflow(`dashboard-${name}`);
  await page.goto(`${BASE}/leads?segment=waiting`, { waitUntil: 'domcontentloaded' }); await settle();
  await page.screenshot({ path: path.join(shots, `a3-leads-waiting-${name}.png`) });
  await page.screenshot({ path: path.join(shots, `a3-leads-waiting-${name}-full.png`), fullPage: true });
  const body = await page.locator('main').innerText().catch(() => page.locator('body').innerText());
  measures[`leads-waiting-${name}-text`] = body.replace(/\n+/g, ' | ').slice(0, 1800);
  await overflow(`leads-waiting-${name}`);
}
writeFileSync(path.join(SCRATCH, 'measures-a.json'), JSON.stringify(measures, null, 2));
console.log(JSON.stringify(measures, null, 1));
await context.close();
