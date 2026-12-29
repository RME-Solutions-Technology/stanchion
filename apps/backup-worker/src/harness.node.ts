import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BackupEnv } from './backup';

// An in-memory R2 bucket with the subset of the API the backup uses.
export function memoryBucket(options: { failGet?: (key: string) => boolean; failList?: boolean } = {}) {
  const objects = new Map<string, { body: string; etag: string; httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string> }>();
  let version = 0;
  const asObject = (key: string) => {
    const value = objects.get(key)!;
    return { key, size: value.body.length, etag: value.etag, httpMetadata: value.httpMetadata, customMetadata: value.customMetadata ?? {} };
  };
  const bucket = {
    objects,
    async list({ prefix = '', cursor, limit = 1000 }: R2ListOptions = {}) {
      if (options.failList) throw new Error('R2 list failed');
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = keys.slice(start, start + limit);
      const truncated = start + limit < keys.length;
      return { objects: page.map(asObject), truncated, cursor: truncated ? String(start + limit) : undefined, delimitedPrefixes: [] };
    },
    async get(key: string) {
      if (options.failGet?.(key)) throw new Error('R2 get failed');
      if (!objects.has(key)) return null;
      const value = objects.get(key)!;
      return { ...asObject(key), body: new Blob([value.body]).stream(), text: async () => value.body };
    },
    async head(key: string) {
      return objects.has(key) ? asObject(key) : null;
    },
    async put(key: string, body: string | ReadableStream, putOptions: R2PutOptions = {}) {
      const text = typeof body === 'string' ? body : await new Response(body).text();
      version += 1;
      objects.set(key, { body: text, etag: `etag-${version}`, httpMetadata: putOptions.httpMetadata as R2HTTPMetadata, customMetadata: putOptions.customMetadata });
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  };
  return bucket;
}

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/shared/migrations');

export function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(resolve(MIGRATIONS, file), 'utf8'));
  }
  sqlite.prepare("INSERT INTO mailboxes (id, address, type) VALUES ('mb-1', 'team@example.test', 'shared')").run();
  const insert = sqlite.prepare("INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, 0)");
  for (let index = 0; index < 1203; index += 1) insert.run(`key-${String(index).padStart(5, '0')}`);
  const prepare = (sql: string, args: unknown[] = []) => ({
    bind: (...values: unknown[]) => prepare(sql, values),
    all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
  });
  return { d1: { prepare: (sql: string) => prepare(sql) } as unknown as D1Database, sqlite };
}

export function setup(sourceKeys: string[] = ['messages/a/body', 'attachments/a/1']) {
  const source = memoryBucket();
  for (const key of sourceKeys) source.objects.set(key, { body: `content of ${key}`, etag: `src-${key}`, httpMetadata: { contentType: 'text/html' } });
  const backup = memoryBucket();
  const { d1 } = database();
  const env = { SOURCE: source, BACKUP: backup, DB: d1 } as unknown as BackupEnv;
  return { source, backup, env };
}
