import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { runBackup, selectList, type BackupEnv } from './backup';
import { SAFE_NAME, buildStatements, readDump, sqlLiteral } from '../../../scripts/restore-d1.mjs';

// The round trip runs on a REAL D1 (wrangler's local workerd/miniflare engine), not a hand-made stand-in:
// D1 hands a BLOB back as an array of numbers and a big integer as a rounded float, and that is exactly
// what a dump has to survive.
const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = resolve(HERE, '../../../packages/shared/migrations');

function memoryBucket() {
  const objects = new Map<string, { body: string; etag: string; httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string> }>();
  let version = 0;
  const asObject = (key: string) => {
    const value = objects.get(key)!;
    return { key, size: value.body.length, etag: value.etag, httpMetadata: value.httpMetadata, customMetadata: value.customMetadata ?? {} };
  };
  return {
    objects,
    async list({ prefix = '', cursor, limit = 1000 }: R2ListOptions = {}) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const truncated = start + limit < keys.length;
      return { objects: keys.slice(start, start + limit).map(asObject), truncated, cursor: truncated ? String(start + limit) : undefined, delimitedPrefixes: [] };
    },
    async get(key: string) {
      if (!objects.has(key)) return null;
      const value = objects.get(key)!;
      return { ...asObject(key), body: new Blob([value.body]).stream(), text: async () => value.body };
    },
    async head(key: string) { return objects.has(key) ? asObject(key) : null; },
    async put(key: string, body: string | ReadableStream, options: R2PutOptions = {}) {
      const text = typeof body === 'string' ? body : await new Response(body).text();
      version += 1;
      objects.set(key, { body: text, etag: `etag-${version}`, httpMetadata: options.httpMetadata as R2HTTPMetadata, customMetadata: options.customMetadata });
    },
    async delete(keys: string | string[]) { for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key); },
  };
}

/** The app's real schema (every migration, in order) as one statement per object, read out of a real SQLite. */
function appSchema(): string[] {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) sqlite.exec(readFileSync(resolve(MIGRATIONS, file), 'utf8'));
  const rows = sqlite.prepare("SELECT type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all() as { type: string; sql: string }[];
  const rank = (type: string) => ({ table: 0, index: 1, view: 2, trigger: 3 })[type] ?? 4;
  return rows.sort((a, b) => rank(a.type) - rank(b.type)).map((row) => row.sql);
}

let proxy: { env: { SOURCE_DB: D1Database; TARGET_DB: D1Database }; dispose(): Promise<void> } | undefined;
let work = '';

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'stanchion-restore-test-'));
  writeFileSync(join(work, 'wrangler.toml'), [
    'name = "restore-test"', 'compatibility_date = "2026-01-01"',
    '[[d1_databases]]', 'binding = "SOURCE_DB"', 'database_name = "src"', 'database_id = "00000000-0000-0000-0000-000000000001"',
    '[[d1_databases]]', 'binding = "TARGET_DB"', 'database_name = "dst"', 'database_id = "00000000-0000-0000-0000-000000000002"',
  ].join('\n'));
  const { getPlatformProxy } = await import('wrangler');
  proxy = await getPlatformProxy({ configPath: join(work, 'wrangler.toml'), persist: false }) as unknown as typeof proxy;
}, 120_000);

afterAll(async () => {
  await proxy?.dispose();
  if (work) rmSync(work, { recursive: true, force: true });
});

const DAY = new Date('2026-12-01T03:23:00Z');

/** Write one dump's files from the backup bucket to a local folder, like downloading d1/<day>/. */
function download(bucket: ReturnType<typeof memoryBucket>, day: string): string {
  const dir = mkdtempSync(join(work, 'dump-'));
  for (const [key, value] of bucket.objects) {
    if (!key.startsWith(`d1/${day}/`)) continue;
    const target = join(dir, key.slice(`d1/${day}/`.length));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value.body);
  }
  return dir;
}

describe('restore round trip on a real D1', () => {
  it('survives NULL, BLOB, integers past 2^53, awkward text, empty tables and a WITHOUT ROWID table, value for value', async () => {
    const source = proxy!.env.SOURCE_DB;
    const target = proxy!.env.TARGET_DB;
    for (const sql of appSchema()) await source.prepare(sql).run();
    await source.prepare('CREATE TABLE drill_norowid (code TEXT PRIMARY KEY, payload BLOB, big INTEGER) WITHOUT ROWID').run();
    await source.prepare('CREATE TABLE drill_empty (id INTEGER PRIMARY KEY, note TEXT)').run();
    // A column with no type keeps whatever it is given, so a REAL 2.0 must come back a REAL, not the integer 2 (D1 shows both as 2).
    await source.prepare('CREATE TABLE drill_any (id INTEGER PRIMARY KEY, v)').run();
    await source.prepare("INSERT INTO drill_any (id, v) VALUES (1, 2.0), (2, 9e999), (3, -9e999), (4, 1e20), (5, 0.1), (6, 2), (7, -0.0)").run();
    const nasty = 'line one\nline "two" with \'quotes\', a ; semicolon, -- a comment, and \\ backslash é中😀';
    await source.prepare("INSERT INTO mailboxes (id, address, type, display_name) VALUES ('mb-1', 'team@example.test', 'shared', ?)").bind(nasty).run();
    await source.prepare("INSERT INTO mailboxes (id, address, type, display_name) VALUES ('mb-2', 'other@example.test', 'shared', '')").run();
    // A BLOB and a big integer stored in columns SQLite lets hold anything.
    await source.prepare("INSERT INTO org_settings (key, value) VALUES ('blob', ?)").bind(new Uint8Array([0, 1, 2, 255, 128]).buffer).run();
    await source.prepare("INSERT INTO org_settings (key, value) VALUES ('emptyblob', ?)").bind(new Uint8Array([]).buffer).run();
    await source.prepare("INSERT INTO org_settings (key, value) VALUES ('textlookingblob', 'x''00ff''')").run();
    await source.prepare("INSERT INTO rate_limits (key, count, expires_at) VALUES ('big', 9223372036854775807, -9223372036854775808)").run();
    await source.prepare("INSERT INTO rate_limits (key, count, expires_at) VALUES ('edge', 9007199254740993, 9007199254740991)").run();
    await source.prepare("INSERT INTO rate_limits (key, count, expires_at) VALUES ('real', 1.5, 1e300)").run();
    await source.prepare("INSERT INTO drill_norowid VALUES ('a', x'deadbeef', 9223372036854775806), ('b', NULL, NULL)").run();

    const bucket = memoryBucket();
    const env = { SOURCE: memoryBucket(), BACKUP: bucket, DB: source } as unknown as BackupEnv;
    expect(await runBackup(env, DAY)).toMatchObject({ databaseError: null });
    const dir = download(bucket, '2026-12-01');

    // Load into the second, empty D1 the way a restore does: schema above the marker, rows, then triggers.
    const dump = readDump(dir);
    const { before, inserts, after } = buildStatements(dump);
    expect(inserts.length).toBeGreaterThan(8);
    await target.batch([target.prepare('PRAGMA defer_foreign_keys = on'), ...[...before, ...inserts, ...after].map((sql) => target.prepare(sql))]);

    // Value for value, read back with typeof and hex so nothing is rounded on the way.
    const read = async (sql: string) => (await target.prepare(sql).all()).results;
    expect(await read("SELECT display_name FROM mailboxes WHERE id = 'mb-1'")).toEqual([{ display_name: nasty }]);
    expect(await read("SELECT typeof(owner_user_id) AS t FROM mailboxes WHERE id = 'mb-2'")).toEqual([{ t: 'null' }]);
    expect(await read("SELECT typeof(value) AS t, hex(value) AS h FROM org_settings WHERE key IN ('blob', 'emptyblob', 'textlookingblob') ORDER BY key")).toEqual([
      { t: 'blob', h: '000102FF80' }, { t: 'blob', h: '' }, { t: 'text', h: '78273030666627' },
    ]);
    expect(await read("SELECT CAST(count AS TEXT) AS c, CAST(expires_at AS TEXT) AS e, typeof(count) AS t FROM rate_limits WHERE key = 'big'")).toEqual([
      { c: '9223372036854775807', e: '-9223372036854775808', t: 'integer' },
    ]);
    expect(await read("SELECT CAST(count AS TEXT) AS c FROM rate_limits WHERE key = 'edge'")).toEqual([{ c: '9007199254740993' }]);
    expect(await read("SELECT typeof(count) AS t, count AS c FROM rate_limits WHERE key = 'real'")).toEqual([{ t: 'real', c: 1.5 }]);
    expect(await read("SELECT code, typeof(payload) AS t, hex(payload) AS h, CAST(big AS TEXT) AS b FROM drill_norowid ORDER BY code")).toEqual([
      { code: 'a', t: 'blob', h: 'DEADBEEF', b: '9223372036854775806' }, { code: 'b', t: 'null', h: '', b: null },
    ]);
    expect(await read('SELECT count(*) AS n FROM drill_empty')).toEqual([{ n: 0 }]);
    expect(await read('SELECT id, typeof(v) AS t, CAST(v AS TEXT) AS c FROM drill_any ORDER BY id')).toEqual(
      (await source.prepare('SELECT id, typeof(v) AS t, CAST(v AS TEXT) AS c FROM drill_any ORDER BY id').all()).results,
    );
    expect((await read('SELECT typeof(v) AS t FROM drill_any ORDER BY id')).map((row) => row.t)).toEqual(['real', 'real', 'real', 'real', 'real', 'integer', 'real']);
    expect((await read("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'"))[0]).toEqual(
      (await source.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").all()).results[0],
    );

    // The strongest check: dump the restored database again with the same code. Every table's SHA-256 must equal the first dump's.
    const second = memoryBucket();
    const again = { SOURCE: memoryBucket(), BACKUP: second, DB: target } as unknown as BackupEnv;
    expect(await runBackup(again, new Date('2026-12-02T03:23:00Z'))).toMatchObject({ databaseError: null });
    const first = JSON.parse(bucket.objects.get('d1/2026-12-01/complete.json')!.body);
    const redo = JSON.parse(second.objects.get('d1/2026-12-02/complete.json')!.body);
    expect(redo.rows).toEqual(first.rows);
    expect(redo.sha256).toEqual(first.sha256);
    expect(first.format).toBe(2);
    expect(Date.parse(first.startedAt)).toBeLessThanOrEqual(Date.parse(first.completedAt));
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});

describe('dumps made before format 2', () => {
  it('orders the old schema (indexes first, no marker) so it loads: tables, indexes, rows, then triggers', () => {
    // The first Worker wrote the schema ORDER BY type, name. Build exactly that from the app's real schema.
    const source = new DatabaseSync(':memory:');
    for (const sql of appSchema()) source.exec(sql);
    const old = source.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { type: string; name: string; sql: string }[];
    expect(old[0].type).toBe('index');
    const tables = old.filter((row) => row.type === 'table').map((row) => row.name);
    const dir = mkdtempSync(join(work, 'legacy-'));
    writeFileSync(join(dir, 'schema.sql'), old.map((row) => `${row.sql};`).join('\n\n'));
    writeFileSync(join(dir, 'complete.json'), JSON.stringify({ day: '2026-10-31', tables, parts: Object.fromEntries(tables.map((table) => [table, 1])) }));
    for (const table of tables) {
      mkdirSync(join(dir, 'tables', table), { recursive: true });
      writeFileSync(join(dir, 'tables', table, 'part-00001.ndjson'), table === 'rate_limits' ? '{"key":"a","count":1,"expires_at":0}\n' : '');
    }
    const { before, inserts, after } = buildStatements(readDump(dir, { legacyOk: true }));
    expect(inserts).toHaveLength(1);
    expect(after).toHaveLength(old.filter((row) => row.type === 'trigger').length);
    expect(before.some((sql) => /^CREATE TRIGGER/i.test(sql))).toBe(false);
    const target = new DatabaseSync(':memory:');
    for (const sql of [...before, ...inserts, ...after]) target.exec(sql);
    const objects = 'SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name';
    expect(target.prepare(objects).all()).toEqual(source.prepare(objects).all());
    expect(target.prepare('SELECT key FROM rate_limits').all()).toEqual([{ key: 'a' }]);
  });
  it('creates triggers after the rows, so a trigger cannot refuse or change a row that is being restored', () => {
    const schemaSql = ['CREATE INDEX i ON t (a);', 'CREATE TABLE t (a INTEGER);', "CREATE TRIGGER no_insert BEFORE INSERT ON t BEGIN SELECT RAISE(ABORT, 'no'); END;"].join('\n\n');
    const { before, inserts, after } = buildStatements({ complete: { day: 'd', tables: ['t'], parts: { t: 1 } }, legacy: true, schemaSql, tables: { t: [{ v: { a: 1 } }] } });
    const target = new DatabaseSync(':memory:');
    for (const sql of [...before, ...inserts, ...after]) target.exec(sql);
    expect(target.prepare('SELECT a FROM t').all()).toEqual([{ a: 1 }]);
  });
  it('refuses an old dump with a BLOB, naming the table, or whose table list differs from its schema', () => {
    expect(() => buildStatements({ complete: { day: 'd', tables: ['t'], parts: { t: 1 } }, legacy: true, schemaSql: 'CREATE TABLE t (a);', tables: { t: [{ v: { a: [0, 255] } }] } })).toThrow(/table t of this old dump holds a BLOB/);
    const dir = mkdtempSync(join(work, 'legacy-'));
    writeFileSync(join(dir, 'schema.sql'), 'CREATE TABLE a (x);\n\nCREATE TABLE b (x);');
    writeFileSync(join(dir, 'complete.json'), JSON.stringify({ day: 'd', tables: ['a'], parts: { a: 0 } }));
    expect(() => readDump(dir, { legacyOk: true })).toThrow(/differ/);
  });
  it('refuses an old schema it cannot put in order', () => {
    expect(() => buildStatements({ complete: { day: 'd', tables: [], parts: {} }, legacy: true, schemaSql: 'ALTER TABLE t ADD x;', tables: {} })).toThrow(/cannot put in order/);
  });
});

describe('dump SELECT list', () => {
  it('never calls a SQL function with more than 16 arguments, however wide the table (D1 allows 32)', () => {
    const list = selectList(Array.from({ length: 100 }, (_, index) => `c${index}`));
    const groups = list.split('json_array(').slice(1).map((text) => text.slice(0, text.indexOf(') AS "__stanchion_kinds_')));
    for (const group of groups) expect(group.split("CASE typeof(").length - 1).toBeLessThanOrEqual(16);
    expect(groups.reduce((sum, group) => sum + group.split("CASE typeof(").length - 1, 0)).toBe(100);
    expect(list.match(/AS "__stanchion_kinds_\d+"/g)).toHaveLength(7);
  });
});

describe('restore script refusals', () => {
  const folder = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'stanchion-refuse-'));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return dir;
  };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const SCHEMA = 'CREATE TABLE t (a INTEGER);';
  const PART = '{"v":{"a":1}}\n';
  const good = (extra: Record<string, unknown> = {}) => JSON.stringify({
    format: 2, day: '2026-12-01', tables: ['t'], parts: { t: 1 }, rows: { t: 1 }, partSha256: { t: [sha(PART)] }, sha256: { t: sha(sha(PART)) }, schemaSha256: sha(SCHEMA), ...extra,
  });
  const files = (extra: Record<string, string> = {}, complete = good()) => ({ 'complete.json': complete, 'schema.sql': SCHEMA, 'tables/t/part-00001.ndjson': PART, ...extra });

  it('refuses a folder with no complete.json', () => {
    expect(() => readDump(folder({ 'schema.sql': '' }))).toThrow(/no complete\.json/);
  });
  it('refuses a format it does not know, and an old dump with no format unless told', () => {
    expect(() => readDump(folder({ 'complete.json': good({ format: 3 }), 'schema.sql': '' }))).toThrow(/format 3 is not known/);
    expect(() => readDump(folder({ 'complete.json': JSON.stringify({ day: 'd', tables: [], parts: {} }), 'schema.sql': '' }))).toThrow(/no format number/);
  });
  it('accepts a good dump', () => {
    expect(readDump(folder(files())).tables.t).toHaveLength(1);
  });
  it('refuses a missing part, a wrong row count, a changed part, a changed schema and a table list that differs from the schema', () => {
    expect(() => readDump(folder({ 'complete.json': good(), 'schema.sql': SCHEMA }))).toThrow(/missing part 1/);
    expect(() => readDump(folder(files({}, good({ rows: { t: 2 } }))))).toThrow(/recorded 2/);
    expect(() => readDump(folder(files({ 'tables/t/part-00001.ndjson': '{"v":{"a":2}}\n' })))).toThrow(/part 1 of table t does not match/);
    expect(() => readDump(folder(files({ 'schema.sql': `${SCHEMA}

CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END;` })))).toThrow(/schema\.sql does not match/);
    expect(() => readDump(folder(files({}, good({ tables: ['t', 'u'], parts: { t: 1, u: 0 } }))))).toThrow(/differ/);
    expect(() => readDump(folder(files({}, good({ sha256: { t: 'x' } }))))).toThrow(/does not match its recorded SHA-256/);
  });
  it('refuses a table name that could leave the folder', () => {
    expect(() => readDump(folder(files({}, good({ tables: ['../x'] }))))).toThrow(/odd table name|differ/);
  });
  it('refuses a row too large for one D1 statement, naming the table, before anything is sent', () => {
    const dump = { complete: { day: 'd', tables: ['big'], parts: { big: 1 } }, legacy: false, schemaSql: '', tables: { big: [{ v: { a: 'x'.repeat(100_000) } }] } };
    expect(() => buildStatements(dump)).toThrow(/row of table big is too large/);
  });
  it('only names a new database that cannot be mistaken for production', () => {
    expect(SAFE_NAME.test('stanchion-drill-2026-12-01-scratch')).toBe(true);
    expect(SAFE_NAME.test('cmail-restore-test')).toBe(true);
    for (const name of ['stanchion-db', 'cmail-rme-db', 'stanchion-db-restore-test', 'x-scratch & del', 'stanchion-drill-', 'stanchion-drill-a b']) expect(SAFE_NAME.test(name)).toBe(false);
  });
  it('writes safe literals and rejects bad ones', () => {
    expect(sqlLiteral("it's")).toBe("'it''s'");
    expect(sqlLiteral('00ff', 'b')).toBe("x'00ff'");
    expect(sqlLiteral('-9223372036854775808', 'i')).toBe('-9223372036854775808');
    expect(() => sqlLiteral("00'; DROP TABLE users; --", 'b')).toThrow();
    expect(() => sqlLiteral('1; DROP TABLE users', 'i')).toThrow();
    expect(() => sqlLiteral('a\0b')).toThrow(/NUL/);
    expect(sqlLiteral('2.0', 'r')).toBe('2.0');
    expect(sqlLiteral('-Inf', 'r')).toBe('-9e999');
    expect(sqlLiteral('1.0e+20', 'r')).toBe('1.0e+20');
    expect(() => sqlLiteral('1; DROP TABLE x', 'r')).toThrow();
  });
});
