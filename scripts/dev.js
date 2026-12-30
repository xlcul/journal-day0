#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTerminalControlKey } from '../bin/tui-shared.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(ROOT_DIR, 'server');
const SERVER_ENTRY = path.join(SERVER_DIR, 'index.js');

const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';
const FG_OCHRE = '\x1b[38;2;212;151;90m';
const FG_SAGE = '\x1b[38;2;141;163;121m';

const passArgs = process.argv.slice(2);
const serverArgs = [SERVER_ENTRY, '--hot', ...passArgs];

let child = null;
let busy = false;
let exiting = false;
let watchTimer = null;
let serverWatcher = null;

function printShortcuts() {
  console.log(
    `  ${FG_OCHRE}${BOLD}Shortcuts:${RESET}  ${BOLD}u${RESET} ${DIM}pull & restart${RESET}  ·  ${BOLD}r${RESET} ${DIM}restart${RESET}  ·  ${BOLD}c${RESET} ${DIM}clear${RESET}  ·  ${BOLD}q${RESET} ${DIM}quit${RESET}\n`
  );
}

function stopChild() {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.killed) {
      child = null;
      resolve();
      return;
    }

    const target = child;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (child === target) child = null;
      resolve();
    };

    target.once('exit', done);

    // Ask the server to flush all pending saves and close cleanly over IPC (works identically on Windows & Unix)
    if (target.connected) {
      try {
        target.send('shutdown');
      } catch {
        target.kill('SIGTERM');
      }
    } else {
      target.kill('SIGTERM');
    }

    const killTimer = setTimeout(() => {
      try {
        target.kill('SIGKILL');
      } catch {
        // ignore
      }
      done();
    }, 3500);
    killTimer.unref?.();
  });
}

function startChild() {
  if (exiting) return;
  const proc = spawn(process.execPath, serverArgs, {
    cwd: ROOT_DIR,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, JOURNAL_HOT_RELOAD: '1' },
  });
  child = proc;

  proc.on('message', (msg) => {
    if (msg && msg.type === 'ready' && !exiting) {
      printShortcuts();
    }
  });

  proc.on('exit', (code, signal) => {
    if (child === proc) child = null;
    if (!exiting && !busy && code !== 0 && code !== null) {
      console.log(
        `  ${DIM}Server exited (${signal || `code ${code}`}). Press 'r' to restart or 'u' to pull & restart.${RESET}\n`
      );
    }
  });
}

async function restartServer(reason = 'Restarting server…') {
  if (busy || exiting) return;
  busy = true;
  console.log(`  ${FG_OCHRE}↻ ${reason}${RESET}`);
  await stopChild();
  busy = false;
  startChild();
}

async function pullAndRestart() {
  if (busy || exiting) return;
  busy = true;

  const git = (args, capture = false) =>
    spawnSync('git', args, {
      cwd: ROOT_DIR,
      stdio: capture ? 'pipe' : 'inherit',
      encoding: 'utf8',
    });

  console.log(`\n  ${FG_OCHRE}${BOLD}↓ Pulling latest updates…${RESET}\n`);
  const beforeHead = (git(['rev-parse', 'HEAD'], true).stdout || '').trim();
  const pull = git(['pull', '--ff-only'], false);

  if (pull.status !== 0) {
    console.log(
      `\n  ${DIM}git pull failed (resolve local changes first). Server kept running.${RESET}\n`
    );
    busy = false;
    printShortcuts();
    return;
  }

  const afterHead = (git(['rev-parse', 'HEAD'], true).stdout || '').trim();
  if (beforeHead && beforeHead === afterHead) {
    console.log(`\n  ${FG_SAGE}Already up to date.${RESET} ${DIM}Restarting server anyway…${RESET}`);
  } else {
    const diffOut = (git(['diff', '--name-only', beforeHead, afterHead], true).stdout || '').trim();
    const changed = diffOut ? diffOut.split(/\r?\n/).filter(Boolean) : [];
    if (changed.includes('package.json')) {
      console.log(`\n  ${FG_OCHRE}package.json changed — running npm install…${RESET}\n`);
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      spawnSync(npmCmd, ['install'], {
        cwd: ROOT_DIR,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
    }
    console.log(
      `\n  ${FG_SAGE}Pulled ${changed.length} file${changed.length === 1 ? '' : 's'} — restarting server & refreshing browser…${RESET}`
    );
  }

  // Clear any debounced fs.watch trigger fired during git pull so we only restart once
  if (watchTimer) {
    clearTimeout(watchTimer);
    watchTimer = null;
  }

  await stopChild();
  busy = false;
  startChild();
}

async function shutdownAll() {
  if (exiting) return;
  exiting = true;
  if (watchTimer) clearTimeout(watchTimer);
  if (serverWatcher) {
    try {
      serverWatcher.close();
    } catch {
      // ignore
    }
  }
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    process.stdin.pause();
  }
  console.log(`\n  ${DIM}Flushing pending saves & stopping server…${RESET}`);
  await stopChild();
  console.log(`  ${DIM}All journal data safely saved. Bye!${RESET}\n`);
  process.exit(0);
}

// Watch server/ for local edits -> auto-restart
if (fs.existsSync(SERVER_DIR)) {
  try {
    serverWatcher = fs.watch(SERVER_DIR, (_event, filename) => {
      if (busy || exiting || !filename || filename.startsWith('.')) return;
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        watchTimer = null;
        restartServer(`server/${filename} changed — restarting…`);
      }, 220);
    });
  } catch {
    // ignore watcher failures
  }
}

// Interactive single-key shortcuts when running in a terminal
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');

  process.stdin.on('data', (chunk) => {
    if (exiting) return;
    const ctrl = parseTerminalControlKey(chunk);
    if (ctrl === 'ctrl+c') {
      shutdownAll();
      return;
    }
    if (ctrl === 'ignore') return;

    const key = chunk.trim().toLowerCase();
    if (key === 'u') {
      pullAndRestart();
    } else if (key === 'r') {
      restartServer('Restarting server…');
    } else if (key === 'c') {
      process.stdout.write('\x1b[2J\x1b[H');
      printShortcuts();
    } else if (key === 'q') {
      shutdownAll();
    }
  });
}

process.on('SIGINT', shutdownAll);
process.on('SIGTERM', shutdownAll);
if (process.platform === 'win32') process.on('SIGBREAK', shutdownAll);

startChild();
