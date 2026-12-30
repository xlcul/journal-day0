import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JournalStorage } from './storage.js';
import { Day0Manager, defaultLlmGenerator } from './day0.js';
import { getCurrentContext, isValidDateISO } from './timeUtils.js';
import { loadOrCreateTlsCredentials } from './tls.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const BOOT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

export function createApp({
  dataDir = process.env.JOURNAL_DATA_DIR || path.join(ROOT_DIR, 'data'),
  token = process.env.JOURNAL_TOKEN || '',
  watchPublic = false,
  day0Generator = defaultLlmGenerator(),
  now = () => new Date(),
} = {}) {
  const app = express();
  const storage = new JournalStorage(dataDir);
  const day0 = new Day0Manager({ dataDir, storage, generator: day0Generator, now });
  const sseClients = new Set();

  app.use(express.json({ limit: '2mb' }));

  // Optional Bearer token protection for remote/hotspot self-hosting
  const requireAuth = (req, res, next) => {
    if (!token) return next();
    const header = req.headers.authorization || '';
    const queryToken = req.query.token || '';
    if (header === `Bearer ${token}` || queryToken === token) {
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized' });
  };

  const broadcast = (event, payload) => {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      res.write(data);
    }
  };
  day0.onUpdate = (payload) => broadcast('day0-updated', payload);

  // Serve static frontend (no-cache so pulls & hot reloads always load fresh assets)
  const publicDir = path.join(ROOT_DIR, 'public');
  app.use(
    express.static(publicDir, {
      etag: true,
      maxAge: 0,
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-cache');
      },
    })
  );

  let publicWatcher = null;
  let reloadTimer = null;
  if (watchPublic && fs.existsSync(publicDir)) {
    try {
      publicWatcher = fs.watch(publicDir, (_eventType, filename) => {
        if (!filename || filename.startsWith('.')) return;
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          broadcast('app-reload', { file: filename, bootId: BOOT_ID });
        }, 160);
      });
    } catch {
      // Ignore watch errors on restricted filesystems
    }
  }

  // Live SSE updates so CLI entries & hot-reloads appear immediately in the web UI
  app.get('/api/events', requireAuth, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, bootId: BOOT_ID })}\n\n`);
    sseClients.add(res);

    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  // Current server time context & network info
  app.get('/api/context', requireAuth, (req, res) => {
    res.json({
      ...getCurrentContext(),
      authRequired: Boolean(token),
    });
  });

  // List all days with entries
  app.get('/api/days', requireAuth, async (req, res, next) => {
    try {
      const days = await storage.listDays();
      res.json({ days });
    } catch (err) {
      next(err);
    }
  });

  // Full-text search across all days
  app.get('/api/search', requireAuth, async (req, res, next) => {
    try {
      const q = String(req.query.q || '');
      const results = await storage.search(q);
      res.json({ query: q, results });
    } catch (err) {
      next(err);
    }
  });

  // Fetch today's active journal day
  app.get('/api/journal/today', requireAuth, async (req, res, next) => {
    try {
      const ctx = getCurrentContext();
      const day = await storage.readDay(ctx.date);
      res.json({ ...day, context: ctx });
    } catch (err) {
      next(err);
    }
  });

  // Fetch unfinished todos from the most recent previous day (for /carry)
  app.get('/api/journal/carry-candidates', requireAuth, async (req, res, next) => {
    try {
      const ctx = getCurrentContext();
      const before = isValidDateISO(String(req.query.before || ''))
        ? String(req.query.before)
        : ctx.date;
      const result = await storage.getCarryCandidates(before);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ── Day 0 / Day -1 epoch system ───────────────────────────────────────────
  app.get('/api/day0', requireAuth, async (req, res, next) => {
    try {
      res.json(await day0.getStatus());
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/day0', requireAuth, async (req, res, next) => {
    try {
      const { text } = req.body || {};
      if (typeof text !== 'string') {
        return res.status(400).json({ error: 'text must be a string' });
      }
      res.json(await day0.saveDay0({ text }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/day0/acknowledge', requireAuth, async (req, res, next) => {
    try {
      res.json(await day0.acknowledgeDay0());
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/day0/rollover-live', requireAuth, async (req, res, next) => {
    try {
      res.json(await day0.rolloverLive());
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/day0/draft', requireAuth, async (req, res, next) => {
    try {
      res.json(await day0.startDraft());
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/day0/draft', requireAuth, async (req, res, next) => {
    try {
      const { text } = req.body || {};
      if (typeof text !== 'string') {
        return res.status(400).json({ error: 'text must be a string' });
      }
      res.json(await day0.saveDraft({ text }));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/day0/draft', requireAuth, async (req, res, next) => {
    try {
      res.json(await day0.discardDraft());
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/day0/draft/commit', requireAuth, async (req, res, next) => {
    try {
      res.json(await day0.commitDraft());
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/day-minus-1', requireAuth, async (req, res, next) => {
    try {
      const { pinned_text, generated_text } = req.body || {};
      if (pinned_text !== undefined && typeof pinned_text !== 'string') {
        return res.status(400).json({ error: 'pinned_text must be a string' });
      }
      if (generated_text !== undefined && typeof generated_text !== 'string') {
        return res.status(400).json({ error: 'generated_text must be a string' });
      }
      res.json(await day0.saveDayMinus1({ pinned_text, generated_text }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/day-minus-1/regenerate', requireAuth, async (req, res, next) => {
    try {
      const { extra_instructions } = req.body || {};
      if (extra_instructions !== undefined && typeof extra_instructions !== 'string') {
        return res.status(400).json({ error: 'extra_instructions must be a string' });
      }
      res.json(
        await day0.regenerateDayMinus1({ extra_instructions: extra_instructions || '' })
      );
    } catch (err) {
      const status = /cannot be generated before|unavailable/.test(err.message || '') ? 400 : 500;
      if (status === 400) return res.status(400).json({ error: err.message });
      next(err);
    }
  });

  app.get('/api/epochs', requireAuth, async (req, res, next) => {
    try {
      res.json({ epochs: await day0.listEpochs() });
    } catch (err) {
      next(err);
    }
  });

  // Fetch a specific date
  app.get('/api/journal/:date', requireAuth, async (req, res, next) => {
    try {
      const { date } = req.params;
      if (!isValidDateISO(date)) {
        return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
      }
      const day = await storage.readDay(date);
      res.json({ ...day, context: getCurrentContext() });
    } catch (err) {
      next(err);
    }
  });

  // Append an entry (primarily used by CLI or quick-capture)
  app.post('/api/journal/append', requireAuth, async (req, res, next) => {
    try {
      const { text, todo, withTimestamp, timestampSubheading, blankLineBefore, date, period } =
        req.body || {};
      if (!text || !String(text).trim()) {
        return res.status(400).json({ error: 'text is required' });
      }
      const saved = await storage.appendEntry({
        text,
        todo: Boolean(todo),
        withTimestamp: Boolean(withTimestamp),
        timestampSubheading: Boolean(timestampSubheading),
        blankLineBefore: Boolean(blankLineBefore),
        dateOverride: date || null,
        periodOverride: period || null,
      });
      broadcast('journal-updated', { date: saved.date, clientId: null, source: 'cli' });
      res.status(201).json(saved);
    } catch (err) {
      next(err);
    }
  });

  // Save full day sections from the web editor (supports both PUT and POST)
  const saveDayHandler = async (req, res, next) => {
    try {
      const { date } = req.params;
      if (!isValidDateISO(date)) {
        return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
      }
      const { sections, clientId } = req.body || {};
      if (!Array.isArray(sections)) {
        return res.status(400).json({ error: 'sections must be an array' });
      }
      const saved = await storage.writeDay(date, sections);
      broadcast('journal-updated', { date, clientId: clientId || null, source: 'web' });
      res.json(saved);
    } catch (err) {
      next(err);
    }
  };
  app.put('/api/journal/:date', requireAuth, saveDayHandler);
  app.post('/api/journal/:date', requireAuth, saveDayHandler);

  // Bookmarks CRUD
  app.get('/api/bookmarks', requireAuth, async (req, res, next) => {
    try {
      const bookmarks = await storage.listBookmarks();
      res.json({ bookmarks });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/bookmarks', requireAuth, async (req, res, next) => {
    try {
      const { text, date, period } = req.body || {};
      if (!text || !String(text).trim()) {
        return res.status(400).json({ error: 'text is required' });
      }
      if (!isValidDateISO(date)) {
        return res.status(400).json({ error: 'Invalid date format (expected YYYY-MM-DD)' });
      }
      const bookmark = await storage.addBookmark({ text, date, period });
      broadcast('bookmarks-updated', { action: 'add', id: bookmark.id });
      res.status(201).json({ bookmark });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/bookmarks/:id', requireAuth, async (req, res, next) => {
    try {
      const removed = await storage.deleteBookmark(req.params.id);
      if (!removed) return res.status(404).json({ error: 'Bookmark not found' });
      broadcast('bookmarks-updated', { action: 'delete', id: req.params.id });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Error handler
  app.use((err, req, res, _next) => {
    console.error('[journal-server]', err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  });

  const closeSSE = () => {
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
    if (publicWatcher) {
      try {
        publicWatcher.close();
      } catch {
        // ignore
      }
      publicWatcher = null;
    }
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore closed streams
      }
    }
    sseClients.clear();
  };

  return { app, storage, day0, closeSSE };
}

/**
 * Collect non-internal IPv4 addresses (handy when hosting on Android Termux hotspot or LAN).
 */
export function getLocalIPv4Addresses() {
  const nets = os.networkInterfaces();
  const addrs = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) {
        addrs.push({ iface: name, address: net.address });
      }
    }
  }
  return addrs;
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const PORT = Number(process.env.PORT || 3456);
  const HOST = process.env.HOST || '0.0.0.0';
  const httpFlag = process.argv.includes('--http');
  const hotFlag =
    process.argv.includes('--hot') ||
    process.env.JOURNAL_HOT_RELOAD === '1' ||
    process.env.JOURNAL_HOT_RELOAD === 'true';
  const useHttps = !httpFlag && process.env.HTTPS !== 'false' && process.env.HTTPS !== '0';
  const { app, storage, closeSSE } = createApp({ watchPublic: hotFlag });

  let server;
  let tlsInfo = null;
  if (useHttps) {
    tlsInfo = await loadOrCreateTlsCredentials({ rootDir: ROOT_DIR });
    server = https.createServer({ key: tlsInfo.key, cert: tlsInfo.cert }, app);
  } else {
    server = http.createServer(app);
  }

  const proto = useHttps ? 'https' : 'http';
  server.listen(PORT, HOST, () => {
    console.log(`\n  JOURNAL server running (${proto.toUpperCase()})!`);
    console.log(`  Local:    ${proto}://localhost:${PORT}`);
    const lanAddrs = getLocalIPv4Addresses();
    for (const { iface, address } of lanAddrs) {
      console.log(`  Network:  ${proto}://${address}:${PORT}  (${iface})`);
    }
    if (tlsInfo) {
      console.log(
        `  TLS Cert: ${tlsInfo.certPath}${tlsInfo.generated ? ' (auto-generated self-signed)' : ''}`
      );
    }
    if (hotFlag) {
      console.log(`  Reload:   Hot reload active (auto-restarts on server/ edits, auto-refreshes browser on public/ edits)`);
    }
    if (process.env.JOURNAL_TOKEN) {
      console.log(`  Auth:     Bearer token enabled (JOURNAL_TOKEN)`);
    }
    console.log('');
    process.send?.({ type: 'ready' });
  });

  // Graceful shutdown: finish active requests & flush all in-flight disk writes on Ctrl+C / exit
  let shuttingDown = false;
  const gracefulShutdown = async (signal, { quiet = false } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (!quiet) {
      console.log(`\n  Received ${signal} — flushing pending saves before exit…`);
    }
    const forceTimer = setTimeout(() => {
      console.error('  Forced exit after timeout.');
      process.exit(1);
    }, 3000);
    forceTimer.unref?.();

    closeSSE();
    await new Promise((resolve) => server.close(resolve));
    await storage.flush();
    if (!quiet) {
      console.log('  All journal data safely saved. Bye!\n');
    }
    process.exit(0);
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGBREAK', () => gracefulShutdown('SIGBREAK'));
  process.on('message', (msg) => {
    if (msg === 'shutdown') gracefulShutdown('RESTART', { quiet: true });
  });
}
