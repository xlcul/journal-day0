import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// Prevent recursion and skip in CI or when already installed globally via `npm i -g`
if (
  process.env.JOURNAL_SKIP_POSTINSTALL === '1' ||
  process.env.npm_config_global === 'true' ||
  process.env.CI === 'true'
) {
  process.exit(0);
}

// Ensure CLI entry point is executable on POSIX / Termux
const binFile = path.join(ROOT_DIR, 'bin', 'journal.js');
try {
  if (process.platform !== 'win32') {
    fs.chmodSync(binFile, 0o755);
  }
} catch {
  // ignore chmod failures on restricted filesystems
}

// Link `journal` and `jrn` into npm's global bin directory on PATH
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const res = spawnSync(npmCmd, ['link', '--ignore-scripts', '--no-audit', '--no-fund'], {
  cwd: ROOT_DIR,
  stdio: 'pipe',
  encoding: 'utf8',
  shell: process.platform === 'win32',
  env: {
    ...process.env,
    JOURNAL_SKIP_POSTINSTALL: '1',
  },
});

if (res.status === 0) {
  console.log('\n  Linked CLI commands to PATH: journal, jrn');
  console.log('  Try: journal --help | journal tui | journal qt\n');
} else {
  const errMsg = (res.stderr || res.stdout || '').trim().split('\n')[0] || '';
  console.warn(
    `\n  Note: Could not auto-link 'journal' / 'jrn' to PATH (${errMsg || 'permission error'}).`
  );
  console.warn('  Run `npm link` manually to add them to PATH.\n');
}
