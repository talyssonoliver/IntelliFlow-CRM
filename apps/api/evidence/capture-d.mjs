// Stage D: focused 390 shots of the draft card (Sam, still DRAFT) and of the sent reply (Ruth); live second enquiry.
import { openBrowser, signIn, BASE, SCRATCH, PHONE, DESKTOP } from './browser.mjs';
import path from 'node:path'; import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
const shots = path.join(SCRATCH, 'shots');
const ids = Object.fromEntries(readFileSync(path.join(SCRATCH, 'leads.txt'), 'utf8').trim().split('\n').map((l) => { const [id, n] = l.split('|'); return [n, id]; }));
const sql = (q) => execSync(`docker exec intelliflow-postgres-test psql -U postgres -d intelliflow_test_run_tpw9pb_t38_cveg -tAc "${q}"`).toString().trim();
const { context, page } = await openBrowser(); await signIn(page);
const out = {};
async function settle() { await page.waitForLoadState('networkidle').catch(() => {}); const a = page.getByRole('button', { name: /accept all/i }); if (await a.count()) await a.first().click().catch(() => {}); await page.waitForTimeout(1800); }
async function openEmails(name) { await page.goto(`${BASE}/leads/${ids[name]}`, { waitUntil: 'domcontentloaded' }); await settle(); await page.getByRole('tab', { name: /emails/i }).or(page.getByRole('button', { name: /^emails/i })).first().click(); await page.waitForTimeout(1500); }
const ov = () => page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
await page.setViewportSize(PHONE);
await openEmails('Sam Whitfield');
const card = page.locator('text=/Reply drafted by Aurora: waiting for you/i').first();
await card.scrollIntoViewIfNeeded(); await page.evaluate(() => window.scrollBy(0, -60)); await page.waitForTimeout(400);
await page.screenshot({ path: path.join(shots, 'd1-draft-card-sam-390.png') });
await page.evaluate(() => window.scrollBy(0, 330)); await page.waitForTimeout(400);
await page.screenshot({ path: path.join(shots, 'd1b-draft-card-sam-390-buttons.png') });
out.sam390 = await ov();
await openEmails('Ruth Bellamy');
await page.getByText(/Sent from your mailbox/i).first().scrollIntoViewIfNeeded(); await page.evaluate(() => window.scrollBy(0, -200)); await page.waitForTimeout(400);
await page.screenshot({ path: path.join(shots, 'd2-sent-reply-on-record-ruth-390.png') });
out.ruth390 = await ov();
// Live: leave the dashboard open, ingest a new enquiry, then see the draft appear without any click.
await page.setViewportSize(DESKTOP);
writeFileSync(path.join(SCRATCH, 'd-out.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out));
await context.close();
