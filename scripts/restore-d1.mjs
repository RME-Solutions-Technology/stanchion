#!/usr/bin/env node
// Restore a Stanchion D1 dump (the `d1/<day>/` folder the backup Worker writes) into a NEW, empty D1 database.
//
//   node scripts/restore-d1.mjs --dir <folder with complete.json, schema.sql, tables/> --db <new database name> [--legacy-ok] [--dry-run]
//
// Safety:
// - Only a NEW database: the name must start `stanchion-` or `cmail-` followed by scratch, recovery, restore or drill (for example
//   stanchion-drill-2026-12-01-scratch), and the database must hold no tables, so a production name is refused twice.
// - The dump is checked before anything is sent: complete.json present, format known, every part present, row count and SHA-256
//   per table match what the dump recorded.
// - After loading, every table's row count is read back and compared.
// - No token on a command line or in a file: wrangler reads CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID from the environment.
// Download the dump first, for example: `wrangler r2 object get` each key under `d1/<day>/`, or rclone copy of that prefix.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const KNOWN_FORMATS = [2];
export const SAFE_NAME = /^(stanchion|cmail)-(scratch|recovery|restore|drill)-[A-Za-z0-9._-]+$/;
const MAX_STATEMENT_BYTES = 99_000;
const MARKER ='-- stanchion: load the table rows now';
const KIND = /^CREATE (?:UNIQUE )?(?:VIRTUAL )?(TABLE|INDEX|VIEW|TRIGGER)\b/i;
const RANK = { TABLE: 0, INDEX: 1, VIEW: 2, TRIGGER: 3 };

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
  if (kind === 'r') {
    // A REAL kept as text so it stays a REAL: "2.0", "1.0e+20", "Inf", "-Inf".
    if (typeof value !== 'string' || !/^-?(\d+(\.\d+)?(e[+-]?\d+)?|Inf)$/i.test(value)) throw new Error('bad REAL value in dump');
    return /inf$/i.test(value) ? `${value.startsWith('-') ? '-' : ''}9e999` : (/[.e]/i.test(value) ? value : `${value}.0`);
  }
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number in dump');
    return String(value);
  }
  if (typeof value === 'string') {
    if (value.includes('\0')) throw new Error('text with a NUL character in dump; it cannot be written as SQL text');
    return `'${value.replace(/'/g, "''")}'`;
  }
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
  if (legacy && !legacyOk) throw new Error('refusing: this dump has no format number (written before format 2); nothing in it can be verified, and integers beyond 2^53 in it are already rounded. Pass --legacy-ok only to load it knowingly, with no hash or row-count checks');
  if (!legacy && !KNOWN_FORMATS.includes(complete.format)) throw new Error(`refusing: dump format ${complete.format} is not known to this script (knows ${KNOWN_FORMATS.join(', ')})`);
  if (!existsSync(join(dir, 'schema.sql'))) throw new Error('refusing: no schema.sql in this folder');
  const schemaSql = readFileSync(join(dir, 'schema.sql'), 'utf8');
  if (!legacy) {
    if (sha256(schemaSql) !== complete.schemaSha256) throw new Error('refusing: schema.sql does not match its recorded SHA-256');
  }
  // Every table in the schema must be in the dump's table list, and the other way round: no silent empty table, no stray one.
  const inSchema = [...schemaSql.matchAll(/^CREATE TABLE (?:IF NOT EXISTS )?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*)/gm)].map((match) => match[1].replace(/^"|"$/g, '').replace(/""/g, '"'));
  if ([...inSchema].sort().join('\n') !== [...complete.tables].sort().join('\n')) throw new Error('refusing: the tables in schema.sql and the tables in complete.json differ');
  const tables = {};
  for (const table of complete.tables) {
    if (!/^[A-Za-z0-9_]+$/.test(table)) throw new Error(`refusing: odd table name in complete.json`);
    const count = complete.parts[table];
    const bodies = [];
    for (let part = 1; part <= count; part += 1) {
      const file = join(dir, 'tables', table, `part-${String(part).padStart(5, '0')}.ndjson`);
      if (!existsSync(file)) throw new Error(`refusing: missing part ${part} of table ${table}`);
      const body = readFileSync(file, 'utf8');
      if (!legacy && sha256(body) !== complete.partSha256[table][part - 1]) throw new Error(`refusing: part ${part} of table ${table} does not match its recorded SHA-256`);
      bodies.push(body);
    }
    const rows = bodies.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    if (!legacy) {
      if (complete.partSha256[table].length !== count) throw new Error(`refusing: table ${table} lists ${count} parts but ${complete.partSha256[table].length} hashes`);
      if (rows.length !== complete.rows[table]) throw new Error(`refusing: table ${table} has ${rows.length} rows, the dump recorded ${complete.rows[table]}`);
      if (sha256(complete.partSha256[table].join('\n')) !== complete.sha256[table]) throw new Error(`refusing: table ${table} does not match its recorded SHA-256`);
    }
    tables[table] = rows.map((row) => (legacy ? { v: row } : row));
  }
  return { complete, legacy, schemaSql, tables };
}

/** The SQL, in restorable order: schema before the marker, one INSERT per row, then the triggers. Statements carry no trailing semicolon. */
export function buildStatements(dump) {
  const parts = dump.schemaSql.split(/\n\n(?=CREATE |-- stanchion)/).map((part) => part.trim()).filter(Boolean);
  if (dump.legacy && !parts.some((part) => part.startsWith(MARKER))) {
    // The first dumps listed the schema by type name (indexes before their tables, triggers before the rows) with no marker line.
    // Put it in the order a restore needs. The sort is stable, so statements of one kind keep their order.
    const rank = (part) => {
      const kind = KIND.exec(part)?.[1].toUpperCase();
      if (!kind) throw new Error('refusing: schema.sql of this old dump holds a statement this script cannot put in order');
      return RANK[kind];
    };
    parts.sort((a, b) => rank(a) - rank(b));
    const firstTrigger = parts.findIndex((part) => rank(part) === RANK.TRIGGER);
    if (firstTrigger >= 0) parts.splice(firstTrigger, 0, MARKER);
  }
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
      if (dump.legacy && Object.values(row.v).some((value) => value !== null && typeof value === 'object')) throw new Error(`refusing: table ${table} of this old dump holds a BLOB, which it did not store in a form this script can load`);
      const statement = `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES (${columns.map((column) => sqlLiteral(row.v[column], kinds[column])).join(', ')})`;
      // D1 refuses a statement over 100 KB. Say so now, naming the table, rather than failing half way through a load.
      if (Buffer.byteLength(statement) > MAX_STATEMENT_BYTES) throw new Error(`refusing: a row of table ${table} is too large to load as one D1 statement (${Buffer.byteLength(statement)} bytes, limit about 100000); restore that table by another route`);
      inserts.push(statement);
    }
  }
  return { before, inserts, after };
}

// ---- command line -------------------------------------------------------------------------------------------------------

// No shell: run the repo's own wrangler with node and an argument list, so no name or path can be read as a command.
function wrangler(args) {
  const entry = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');
  const result = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(' ')} failed:\n${result.stderr || result.stdout}`);
  return result.stdout;
}

function query(db, sql) {
  const out = wrangler(['d1', 'execute', db, '--remote', '--json', `--command=${sql}`]);
  return JSON.parse(out.slice(out.lastIndexOf('\n[') >= 0 ? out.lastIndexOf('\n[') + 1 : out.indexOf('[')))[0].results;
}

export function main(argv) {
  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = get('--dir');
  const db = get('--db');
  const dryRun = argv.includes('--dry-run');
  if (!dir || !db) throw new Error('usage: node scripts/restore-d1.mjs --dir <dump folder> --db <new database name> [--legacy-ok] [--dry-run]');
  if (!SAFE_NAME.test(db)) throw new Error(`refusing: the database name "${db}" must look like stanchion-drill-<date>-scratch (start stanchion- or cmail-, then scratch, recovery, restore or drill, then a dash), so it can't be mistaken for production`);
  const dump = readDump(resolve(dir), { legacyOk: argv.includes('--legacy-ok') });
  const { before, inserts, after } = buildStatements(dump);
  console.log(`dump ${dump.complete.day}: ${dump.complete.tables.length} tables, ${inserts.length} rows, ${dump.legacy ? 'NOT verified (old dump: every part is present, but it recorded no counts or hashes)' : 'verified (format 2: counts and SHA-256)'}`);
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
  // The dump is taken table by table, not as one snapshot, so a row deleted while it ran can leave a child row without its parent.
  const orphans = query(db, 'PRAGMA foreign_key_check');
  if (orphans.length) console.error(`WARNING: ${orphans.length} rows point at a parent row that is not in the dump (the dump is not one snapshot). The tables listed are: ${[...new Set(orphans.map((row) => row.table))].join(', ')}`);
  console.log(`restore complete: every table count matches${orphans.length ? '' : ' and no row is missing its parent'}. ${dump.legacy ? 'This old dump had no hashes to check, and integers beyond 2^53 in it were already rounded.' : 'The dump hashes matched before loading.'} Content was not re-hashed after loading.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(1); }
}
