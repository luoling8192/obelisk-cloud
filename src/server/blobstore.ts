import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Where chunk bodies live. Content-addressed, so an object store can replace it. */
export interface BlobStore {
  put(body: Uint8Array): string;
  get(key: string): Buffer;
  delete(key: string): void;
}

/** The key a body is stored under: its sha256, so equal bodies share one file. */
export const blobKeyOf = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');

export function createFsBlobStore(rootDir: string): BlobStore {
  const pathFor = (key: string) => join(rootDir, key.slice(0, 2), key.slice(2));
  return {
    put(body) {
      const key = blobKeyOf(body);
      const target = pathFor(key);
      if (existsSync(target)) return key;
      mkdirSync(dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, body);
      renameSync(tmp, target);
      return key;
    },
    get(key) {
      if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('invalid blob key');
      return readFileSync(pathFor(key));
    },
    delete(key) {
      if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('invalid blob key');
      rmSync(pathFor(key), { force: true });
    },
  };
}
