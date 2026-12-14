/**
 * Evidence run only: one headless Chromium (Playwright's headless shell), ONE fixed profile folder,
 * one browser kept open across viewports. Never the installed Chrome channel, never a fresh temp profile.
 * Made-up local owner (see evidence-state.json), local web on :3400, local API on :4000.
 */
import { chromium } from '@playwright/test';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export const BASE = 'http://localhost:3400';
export const SCRATCH = process.env.EVIDENCE_SCRATCH;
export const state = JSON.parse(readFileSync(path.join(SCRATCH, 'evidence-state.json'), 'utf8'));

export async function openBrowser() {
  const profile = path.join(SCRATCH, 'pw-profile');
  mkdirSync(profile, { recursive: true });
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = context.pages()[0] ?? (await context.newPage());
  return { context, page };
}

export async function signIn(page) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const accept = page.getByRole('button', { name: /accept all/i });
  if (await accept.count()) await accept.first().click().catch(() => {});
  if (!/\/login/.test(page.url())) return;
  await page.locator('input[type="email"], input[name="email"]').first().fill(state.email);
  await page.locator('input[type="password"]').first().fill(state.password);
  await page.getByRole('button', { name: /sign in|log in/i }).first().click();
  await page.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 60000 });
}

export const PHONE = { width: 390, height: 844 };
export const DESKTOP = { width: 1440, height: 900 };
