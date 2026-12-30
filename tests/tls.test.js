import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';
import { loadOrCreateTlsCredentials } from '../server/tls.js';

describe('HTTPS / TLS server', () => {
  let tmpDir;
  let server;
  let port;
  let caCert;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-https-test-'));
    const creds = await loadOrCreateTlsCredentials({ rootDir: tmpDir });
    assert.equal(creds.generated, true);
    caCert = creds.cert;

    const { app } = createApp({ dataDir: path.join(tmpDir, 'data') });
    server = https.createServer({ key: creds.key, cert: creds.cert }, app);
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves API over HTTPS and validates with the generated cert as CA', async () => {
    const res = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/context',
          method: 'GET',
          ca: caCert,
        },
        (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode, json: JSON.parse(body) }));
        }
      );
      req.on('error', reject);
      req.end();
    });

    assert.equal(res.status, 200);
    assert.ok(['Morning', 'Afternoon', 'Evening'].includes(res.json.period));
  });
});
