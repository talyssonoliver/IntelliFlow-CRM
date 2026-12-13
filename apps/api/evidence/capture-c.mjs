// Stage C: finish after Send. Ruth's sent reply on her record, Dismiss (Priya), list+card after, counts.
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
const body = () => page.locator('body').innerText().then((t) => t.replace(/\s+/g, ' '));
await page.setViewportSize(DESKTOP);
// Ruth after send
await openEmails('Ruth Bellamy');
out.ruthEmailsTab = (await body()).slice(0, 1200);
out.ruthDraftCardStillShown = /Reply drafted by Aurora/i.test(out.ruthEmailsTab);
await page.screenshot({ path: path.join(shots, 'b4-after-send-ruth-desktop.png') });
await page.setViewportSize(PHONE); await page.waitForTimeout(800);
await page.screenshot({ path: path.join(shots, 'b4-after-send-ruth-390.png') }); out.ruth390 = await ov();
await page.getByRole('tab', { name: /activity/i }).or(page.getByRole('button', { name: /^activity/i })).first().click().catch(() => {});
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(shots, 'b4b-ruth-activity-390.png') });
out.ruthActivityText = (await body()).slice(0, 1500);
await page.setViewportSize(DESKTOP);
// Dismiss Priya
await openEmails('Priya Nair');
out.priyaButtons = await page.locator('button').allInnerTexts().then((a) => a.filter((t) => /^(send|edit|dismiss)$/i.test(t.trim())));
await page.getByRole('button', { name: /^dismiss$/i }).first().click(); await page.waitForTimeout(2500);
await page.screenshot({ path: path.join(shots, 'b5-after-dismiss-priya-desktop.png') });
out.priyaStillShowsCard = /Reply drafted by Aurora/i.test(await body());
out.draftStatuses = sql("select l.\\\"firstName\\\"||'='||d.status from contact_reply_drafts d join leads l on l.id=d.\\\"leadId\\\" order by d.\\\"createdAt\\\"").replace(/\n/g, ', ');
out.sentRecords = sql("select count(*) from email_records where status='SENT'");
// After: list + card at both widths
for (const [n, vp] of [['390', PHONE], ['desktop', DESKTOP]]) {
  await page.setViewportSize(vp);
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'domcontentloaded' }); await settle();
  await page.getByText(/waiting for a reply/i).first().scrollIntoViewIfNeeded().catch(() => {});
  await page.screenshot({ path: path.join(shots, `c1-dashboard-card-after-send-${n}.png`) });
  out[`dashAfter-${n}`] = { count: await page.locator('text=/\\d+ waiting for a reply/').first().innerText().catch(() => null), rows: (await page.locator('a:has-text("Reply")').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ')) };
  await page.goto(`${BASE}/leads?segment=waiting`, { waitUntil: 'domcontentloaded' }); await settle();
  await page.screenshot({ path: path.join(shots, `c2-leads-waiting-after-send-${n}.png`) });
  out[`listAfter-${n}`] = { names: (await body()).match(/(Ruth Bellamy|Daniel Osei|Sam Whitfield|Priya Nair|Jörg Lindqvist)/g), total: (await body()).match(/\((\d+) total\)/)?.[1], overflow: await ov() };
}
writeFileSync(path.join(SCRATCH, 'measures-c.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
await context.close();
