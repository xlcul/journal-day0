#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSelfSignedCert } from '../server/tls.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const extraIPs = process.argv.slice(2);
const keyPath = process.env.TLS_KEY || path.join(ROOT_DIR, 'certs', 'key.pem');
const certPath = process.env.TLS_CERT || path.join(ROOT_DIR, 'certs', 'cert.pem');

const { san } = await generateSelfSignedCert({ keyPath, certPath, extraIPs });
console.log(`Generated self-signed TLS certificate:`);
console.log(`  Key:  ${keyPath}`);
console.log(`  Cert: ${certPath}`);
console.log(`  SANs: ${san}`);
