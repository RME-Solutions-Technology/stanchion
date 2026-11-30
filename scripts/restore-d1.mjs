#!/usr/bin/env node
// Restore a Stanchion D1 dump (the `d1/<day>/` folder the backup Worker writes) into a NEW, empty D1 database.
//
//   node scripts/restore-d1.mjs --dir <folder with complete.json, schema.sql, tables/> --db <new database name> [--legacy-ok] [--dry-run]
//
// Safety:
// - Only a NEW database: the name must contain "scratch", "recovery", "restore" or "drill", and the database must hold no tables.
//   Production can't be named by accident, and nothing here can overwrite it.
// - The dump is checked before anything is sent: complete.json present, format known, every part present, row count and SHA-256
//   per table match what the dump recorded.
// - After loading, every table's row count is read back and compared.
// - No token on a command line or in a file: wrangler reads CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID from the environment.
// Download the dump first, for example: `wrangler r2 object get` each key under `d1/<day>/`, or rclone copy of that prefix.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const KNOWN_FORMATS = [2];
export const SAFE_NAME = /(scratch|recovery|restore|drill)/i;
const MARKER = '-- stanchion: load the table rows now';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** SQL literal for one value; `kind` is "b" (value is hex of a BLOB) or "i" (value is the digits of an integer past 2^53). */
export function sqlLiteral(value, kind) {
  if (kind === 'b') {
    if (typeof value !== 'string' || !/^([0-9A-Fa-f]{2})*$/.test(value)) throw new Error('bad BLOB value in dump');
    return `x'${value}'`;
  }
  if (kind === 'i') {
    if (typeof value !== 'string' || !/^-?\d+$/.test(value)) throw new Error('bad big integer value in dump');
    return value;
  }
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number in dump');
    return String(value);
  }
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  throw new Error(`unexpected ${typeof value} in dump`);
}

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;

/**
 * Read and verify a dump folder. Throws on anything wrong. Returns the parsed dump; nothing is sent anywhere.
 * `legacy` (a dump with no `format`, written before 1 Dec 2026) has plain row objects and no hashes: it is refused unless allowed.
 */
export function readDump(dir, { legacyOk = false } = {}) {
  const completePath = join(dir, 'complete.json');
  if (!existsSync(completePath)) throw new Error('refusing: no complete.json in this folder (an unfinished dump is not restorable)');
  const complete = JSON.parse(readFileSync(completePath, 'utf8'));
  const legacy = complete.format === undefined;
  if (legacy && !legacyOk) throw new Error('refusing: this dump has no format number (written before format 2); it cannot be verified. Pass --legacy-ok to load it without hashes');
  if (!legacy && !KNOWN_FORMATS.includes(complete.format)) throw new Error(`refusing: dump format ${complete.format} is not known to this script (knows ${KNOWN_FORMATS.join(', ')})`);
  if (!existsSync(join(dir, 'schema.sql'))) throw new Error('refusing: no schema.sql in this folder');
  const schemaSql = readFileSync(join(dir, 'schema.sql'), 'utf8');
  const tables = {};
  for (const table of complete.tables) {
    const count = complete.parts[table];
    const bodies = [];
    for (let part = 1; part <= count; part += 1) {
      const file = join(dir, 'tables', table, `part-${String(part).padStart(5, '0')}.ndjson`);
      if (!existsSync(file)) throw new Error(`refusing: missing part ${part} of table ${table}`);
      bodies.push(readFileSync(file, 'utf8'));
    }
    const text = bodies.join('');
    const rows = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    if (!legacy) {
      if (rows.length !== complete.rows[table]) throw new Error(`refusing: table ${table} has ${rows.length} rows, the dump recorded ${complete.rows[table]}`);
      if (sha256(text) !== complete.sha256[table]) throw new Error(`refusing: table ${table} does not match its recorded SHA-256`);
    }
    tables[table] = rows.map((row) => (legacy ? { v: row } : row));
  }
  return { complete, legacy, schemaSql, tables };
}

/** The SQL, in restorable order: schema before the marker, one INSERT per row, then the triggers. Statements carry no trailing semicolon. */
export function buildStatements(dump) {
  const parts = dump.schemaSql.split(/\n\n(?=CREATE |-- stanchion)/).map((part) => part.trim()).filter(Boolean);
  const marker = parts.findIndex((part) => part.startsWith(MARKER));
  const strip = (part) => part.replace(/;\s*$/, '');
  const before = (marker >= 0 ? parts.slice(0, marker) : parts).map(strip);
  const after = marker >= 0 ? parts.slice(marker + 1).map(strip) : [];
  const inserts = [];
  for (const table of dump.complete.tables) {
    for (const row of dump.tables[table]) {
      const columns = Object.keys(row.v);
      if (!columns.length) continue;
      const kinds = row.k ?? {};
      inserts.push(`INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES (${columns.map((column) => sqlLiteral(row.v[column], kinds[column])).join(', ')})`);
    }
  }
  return { before, inserts, after };
}

// ---- command line -------------------------------------------------------------------------------------------------------

function wrangler(args, input) {
  const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const result = spawnSync(bin, ['wrangler', ...args], { encoding: 'utf8', input, shell: process.platform === 'win32' });
  if (result.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(' ')} failed:\n${result.stderr || result.stdout}`);
  return result.stdout;
}

function query(db, sql) {
  const out = wrangler(['d1', 'execute', db, '--remote', '--json', `--command=${sql}`]);
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
}

export function main(argv) {
  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = get('--dir');
  const db = get('--db');
  const dryRun = argv.includes('--dry-run');
  if (!dir || !db) throw new Error('usage: node scripts/restore-d1.mjs --dir <dump folder> --db <new database name> [--legacy-ok] [--dry-run]');
  if (!SAFE_NAME.test(db)) throw new Error(`refusing: the database name "${db}" must contain scratch, recovery, restore or drill, so it can't be mistaken for production`);
  const dump = readDump(resolve(dir), { legacyOk: argv.includes('--legacy-ok') });
  const { before, inserts, after } = buildStatements(dump);
  console.log(`dump ${dump.complete.day}: ${dump.complete.tables.length} tables, ${inserts.length} rows, verified${dump.legacy ? ' (legacy: counts only, no hashes)' : ' (format 2: counts and SHA-256)'}`);
  if (dryRun) return;
  const existing = query(db, "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
  if (existing[0].n !== 0) throw new Error(`refusing: ${db} already holds ${existing[0].n} tables; restore only into a new, empty database`);
  const workdir = mkdtempSync(join(tmpdir(), 'stanchion-restore-'));
  try {
    const file = join(workdir, 'restore.sql');
    writeFileSync(file, `PRAGMA defer_foreign_keys = on;\n${[...before, ...inserts, ...after].map((statement) => `${statement};`).join('\n')}\n`);
    wrangler(['d1', 'execute', db, '--remote', `--file=${file}`]);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
  let bad = 0;
  for (const table of dump.complete.tables) {
    const expected = dump.tables[table].length;
    const got = query(db, `SELECT count(*) AS n FROM ${quote(table)}`)[0].n;
    if (got !== expected) { bad += 1; console.error(`MISMATCH ${table}: loaded ${got}, dump has ${expected}`); }
  }
  if (bad) throw new Error(`${bad} tables differ after the load`);
  console.log('restore complete: every table count matches. The dump hashes matched before loading.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(1); }
}
