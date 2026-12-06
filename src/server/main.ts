import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

import { createApp } from './app.ts';
import { createFsBlobStore } from './blobstore.ts';
import { openDatabase } from './db.ts';

const dataDir = resolve(process.env['OBC_DATA_DIR'] ?? './data');
const port = Number(process.env['PORT'] ?? '8787');
const registrationSecret = process.env['OBC_REGISTRATION_SECRET'] || undefined;

mkdirSync(dataDir, { recursive: true });
const db = openDatabase(join(dataDir, 'cloud.sqlite'));
const handle = createApp({
  db, blobs: createFsBlobStore(join(dataDir, 'blobs')), registrationSecret,
  allowPlaintext: process.env['OBC_ALLOW_PLAINTEXT'] === '1',
});

const server = createServer((req, res) => { void handle(req, res); });
server.listen(port, '::', () => {
  console.log(`obelisk-cloud listening on :${port}, data in ${dataDir}`);
  if (!registrationSecret) console.warn('OBC_REGISTRATION_SECRET is not set: anyone who can reach this server can create an account');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => { server.close(() => { db.close(); process.exit(0); }); });
}
