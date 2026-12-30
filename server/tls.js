import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generate } from 'selfsigned';

/**
 * Collect all non-internal IPv4 addresses so generated self-signed certificates
 * include Subject Alternative Names (SANs) for LAN & Android hotspot IPs.
 */
export function getLanIPs() {
  const nets = os.networkInterfaces();
  const ips = new Set(['127.0.0.1', '192.168.43.1']);
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.add(net.address);
      }
    }
  }
  return [...ips];
}

/**
 * Generate a self-signed TLS certificate with SANs in pure JavaScript
 * (no external openssl binary required — works on Windows, macOS, Linux, and Android Termux).
 */
export async function generateSelfSignedCert({ keyPath, certPath, extraIPs = [], days = 825 }) {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.mkdirSync(path.dirname(certPath), { recursive: true });

  const ips = [...new Set([...getLanIPs(), ...extraIPs.filter(Boolean)])];
  const altNames = [
    { type: 2, value: 'localhost' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];

  const notBeforeDate = new Date();
  const notAfterDate = new Date(notBeforeDate.getTime() + days * 24 * 60 * 60 * 1000);

  const pems = await generate([{ name: 'commonName', value: 'journal-local' }], {
    algorithm: 'sha256',
    keySize: 2048,
    notBeforeDate,
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: true },
      {
        name: 'keyUsage',
        keyCertSign: true,
        digitalSignature: true,
        nonRepudiation: true,
        keyEncipherment: true,
        dataEncipherment: true,
      },
      { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });

  fs.writeFileSync(keyPath, pems.private, 'utf8');
  fs.writeFileSync(certPath, pems.cert, 'utf8');

  const san = ['DNS:localhost', ...ips.map((ip) => `IP:${ip}`)].join(',');
  return { keyPath, certPath, san };
}

/**
 * Load TLS key & cert from disk, auto-generating a self-signed cert if missing.
 */
export async function loadOrCreateTlsCredentials({
  rootDir,
  keyPath = process.env.TLS_KEY || path.join(rootDir, 'certs', 'key.pem'),
  certPath = process.env.TLS_CERT || path.join(rootDir, 'certs', 'cert.pem'),
  extraIPs = (process.env.TLS_EXTRA_IPS || '').split(',').map((s) => s.trim()).filter(Boolean),
}) {
  const resolvedKey = path.resolve(keyPath);
  const resolvedCert = path.resolve(certPath);

  let generated = false;
  if (!fs.existsSync(resolvedKey) || !fs.existsSync(resolvedCert)) {
    await generateSelfSignedCert({ keyPath: resolvedKey, certPath: resolvedCert, extraIPs });
    generated = true;
  }

  return {
    key: fs.readFileSync(resolvedKey),
    cert: fs.readFileSync(resolvedCert),
    keyPath: resolvedKey,
    certPath: resolvedCert,
    generated,
  };
}
