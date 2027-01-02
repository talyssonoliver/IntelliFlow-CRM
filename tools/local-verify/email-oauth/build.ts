/**
 * Builds what the MVP-001 email run needs: the API, and the web app with this run's API address
 * and local Supabase baked in (the browser code must call nothing else). The web build goes
 * through the test-slot queue like every heavy run. Test tooling only.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { webBuildEnv, type RunConfig } from './config';

const SLOT_RUNNER = 'C:/Users/talys/ops/test-slots/with-slot.mjs';

function pnpm(config: RunConfig, args: string[], env: Record<string, string>, label: string): void {
  const slot =
    fs.existsSync(SLOT_RUNNER) && !process.env.TEST_SLOT_HELD
      ? [SLOT_RUNNER, '--label', label, '--']
      : [];
  const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const [file, ...rest] =
    slot.length > 0 ? [process.execPath, ...slot, command, ...args] : [command, ...args];
  const result = spawnSync(file!, rest, {
    cwd: config.repoRoot,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    shell: process.platform === 'win32' && slot.length === 0,
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`${label} failed (exit ${String(result.status)})`);
}

export function buildAll(config: RunConfig): void {
  pnpm(config, ['--filter', '@intelliflow/api', 'build'], {}, 'mvp-001-e2e-api-build');
  pnpm(
    config,
    ['--filter', '@intelliflow/web', 'build'],
    webBuildEnv(config),
    'mvp-001-e2e-web-build'
  );
}
