// Stage B: the draft card, Edit -> Compose, Send (reply recorded, lead leaves the list), Dismiss.
import { openBrowser, signIn, BASE, SCRATCH, PHONE, DESKTOP } from './browser.mjs';
import path from 'node:path'; import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
const shots = path.join(SCRATCH, 'shots'); mkdirSync(shots, { recursive: true });
const ids = Object.fromEntries(readFileSync(path.join(SCRATCH, 'leads.txt'), 'utf8').trim().split('\n').map((l) => { const [id, n] = l.split('|'); return [n, id]; }));
const { context, page } = await openBrowser();
await signIn(page);
const out = {};
async function settle() {
  await page.waitForLoadState('networkidle').catch(() => {});
  const accept = page.getByRole('button', { name: /accept all/i });
  if (await accept.count()) await accept.first().click().catch(() => {});
  await page.waitForTimeout(1800);
}
const sql = (q) => execSync(`docker exec intelliflow-postgres-test psql -U postgres -d intelliflow_test_run_tpw9pb_t38_cveg -tAc "${q}"`).toString().trim();
async function openEmails(name) {
  await page.goto(`${BASE}/leads/${ids[name]}`, { waitUntil: 'domcontentloaded' }); await settle();
  await page.getByRole('tab', { name: /emails/i }).or(page.getByRole('button', { name: /^emails/i })).first().click();
  await page.waitForTimeout(1500);
}
const overflow = () => page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));

// 1. The card on the lead's Emails tab, both widths, for Ruth (job request).
for (const [n, vp] of [['390', PHONE], ['desktop', DESKTOP]]) {
  await page.setViewportSize(vp);
  await openEmails('Ruth Bellamy');
  await page.getByText(/Reply drafted by Aurora/i).first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(shots, `b1-draft-card-ruth-${n}.png`) });
  out[`card-${n}`] = { buttons: await page.locator('button:has-text("Send"), button:has-text("Edit"), button:has-text("Dismiss")').allInnerTexts(), overflow: await overflow() };
}

// 2. Edit opens Compose with the draft.
await page.setViewportSize(DESKTOP);
await openEmails('Daniel Osei');
await page.getByRole('button', { name: /^edit$/i }).or(page.getByRole('link', { name: /^edit$/i })).first().click();
await page.waitForURL(/\/email\/compose/, { timeout: 30000 });
await settle();
out.editUrl = page.url().replace(/draftId=.*/, 'draftId=<id>');
out.editHasStubText = await page.locator('body').innerText().then((t) => /STUB MODEL/.test(t));
await page.screenshot({ path: path.join(shots, 'b2-edit-opens-compose-desktop.png') });
await page.setViewportSize(PHONE); await page.waitForTimeout(800);
await page.screenshot({ path: path.join(shots, 'b2-edit-opens-compose-390.png') });
out.composeOverflow390 = await overflow();
await page.setViewportSize(DESKTOP);
out.sentBeforeAnyClick = sql("select count(*) from email_records where status = 'SENT'");
out.draftsSentBeforeClick = sql("select count(*) from contact_reply_drafts where status <> 'DRAFT'");

// 3. Send for Ruth: one click.
await openEmails('Ruth Bellamy');
await page.screenshot({ path: path.join(shots, 'b3-before-send-ruth-desktop.png') });
await page.getByRole('button', { name: /^send$/i }).first().click();
await page.waitForTimeout(4000);
await page.screenshot({ path: path.join(shots, 'b4-after-send-ruth-desktop.png') });
out.ruthTimelineText = (await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 900);
await page.setViewportSize(PHONE); await page.waitForTimeout(800);
await page.screenshot({ path: path.join(shots, 'b4-after-send-ruth-390.png') });
await page.setViewportSize(DESKTOP);
out.outboundAfterSend = sql("select count(*) from email_records where status = 'SENT'");
out.draftStatusRuth = sql(`select status from contact_reply_drafts where "leadId"='${ids['Ruth Bellamy']}'`);
// 4. Dismiss for Priya (complaint).
await openEmails('Priya Nair');
await page.getByRole('button', { name: /^dismiss$/i }).first().click();
await page.waitForTimeout(2500);
await page.screenshot({ path: path.join(shots, 'b5-after-dismiss-priya-desktop.png') });
out.draftStatusPriya = sql(`select status from contact_reply_drafts where "leadId"='${ids['Priya Nair']}'`);
out.outboundAfterDismiss = sql("select count(*) from email_records where status = 'SENT'");
writeFileSync(path.join(SCRATCH, 'measures-b.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
await context.close();
