import { describe, expect, it, vi } from 'vitest';
import { memoryBucket, setup } from './harness.node';
import worker from './index';
import { isDumpStale, reportRun, STATUS_KEY, type AlertEnv, type BackupStatus } from './alert';
import type { BackupSummary } from './backup';

const DAY = new Date('2026-10-31T03:23:00Z');
const HOUR = 3_600_000;
const at = (hours: number) => new Date(DAY.getTime() + hours * HOUR);

type Mail = { from: string; to: string; subject: string; text: string };

function alertSetup(options: { send?: (mail: Mail) => Promise<unknown>; withVars?: boolean; withBinding?: boolean } = {}) {
  const base = setup();
  const mails: Mail[] = [];
  const send = options.send ?? (async () => ({ messageId: 'm' }));
  const env = {
    ...base.env,
    ...(options.withBinding === false ? {} : { EMAIL: { send: async (mail: Mail) => { mails.push(mail); return send(mail); } } }),
    ...(options.withVars === false ? {} : { BACKUP_ALERT_TO: 'ops@example.test', BACKUP_ALERT_FROM: 'backup@example.test' }),
  } as unknown as AlertEnv;
  // A database that fails on one named table, so the failing table is known.
  const real = base.env.DB;
  const failing = (table: string): AlertEnv => ({
    ...env,
    DB: { prepare: (sql: string) => { if (sql.includes(`FROM "${table}"`)) throw new Error('D1_ERROR: overloaded'); return real.prepare(sql); } } as unknown as D1Database,
  });
  const run = (target: AlertEnv, when: Date) => worker.scheduled({ scheduledTime: when.getTime() } as ScheduledController, target);
  const status = () => JSON.parse(base.backup.objects.get(STATUS_KEY)!.body) as BackupStatus;
  return { ...base, env, mails, failing, run, status };
}

describe('backup failure alert', () => {
  it('writes the status file on a clean run and sends nothing', async () => {
    const { env, mails, run, status } = alertSetup();
    await run(env, DAY);
    expect(mails).toEqual([]);
    expect(status()).toMatchObject({ version: 1, lastRunAt: DAY.toISOString(), lastOkAt: DAY.toISOString(), lastDumpDay: '2026-10-31', consecutiveFailures: 0, lastProblem: [], lastAlertAt: null });
  });

  it('sends one mail for a failing dump naming the table, not repeated within a day, even when the table changes', async () => {
    const { env, mails, failing, run, status } = alertSetup();
    await expect(run(failing('mailboxes'), DAY)).rejects.toThrow('Stanchion backup: 0 copy failures, database Error');
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'ops@example.test', from: 'backup@example.test', subject: 'Stanchion backup needs attention' });
    expect(mails[0].text).toContain('mailboxes');
    expect(mails[0].text).not.toMatch(/messages\/|attachments\/|objects\/|@|D1_ERROR/);
    expect(status()).toMatchObject({ consecutiveFailures: 1, lastProblem: ['database:Error'], alertOpen: true, alertedAt: { 'database:Error': DAY.toISOString() } });

    await expect(run(failing('mailboxes'), at(1))).rejects.toThrow();
    expect(mails).toHaveLength(1);
    expect(status().consecutiveFailures).toBe(2);

    await expect(run(failing('rate_limits'), at(2))).rejects.toThrow();
    await expect(run(failing('mailboxes'), at(3))).rejects.toThrow();
    expect(mails).toHaveLength(1); // alternating tables are one problem, still once a day

    await expect(run(failing('rate_limits'), at(2 + 25))).rejects.toThrow();
    expect(mails).toHaveLength(2); // the same problem again after 24 hours
    expect(mails[1].text).toContain('rate_limits');
    expect(env.BACKUP).toBeDefined();
  });

  it('alerts for a paused run without printing keys or the acknowledgement code', async () => {
    const keys = Array.from({ length: 100 }, (_, index) => `messages/${index}/body`);
    const { backup, source, env, mails, run, status } = alertSetup();
    for (const key of keys) source.objects.set(key, { body: key, etag: `e-${key}` });
    await run(env, DAY);
    for (const key of keys.slice(0, 40)) source.objects.delete(key);
    await expect(run(env, at(24))).rejects.toThrow('paused');
    expect(mails).toHaveLength(1);
    const code = JSON.parse(backup.objects.get('state/pending-acknowledgement.json')!.body).token as string;
    expect(code).toMatch(/^\d+:[0-9a-f]{8}$/);
    expect(mails[0].text).toContain('paused');
    expect(mails[0].text).not.toContain(code);
    expect(mails[0].text).not.toContain('messages/');
    expect(status().lastProblem).toEqual(['paused']);
  });

  it('treats a dump older than 36 hours as stale and one under 36 hours as fine', async () => {
    const { backup, env, mails } = alertSetup();
    backup.objects.set('d1/2026-10-31/complete.json', { body: JSON.stringify({ completedAt: DAY.toISOString() }), etag: 'c' });
    const first = new Date('2026-10-01T00:00:00Z');
    expect(await isDumpStale(backup as unknown as R2Bucket, at(40), first)).toBe(true);
    expect(await isDumpStale(backup as unknown as R2Bucket, at(30), first)).toBe(false);
    expect(await isDumpStale(backup as unknown as R2Bucket, at(35.9), first)).toBe(false);
    // No dump at all: only a deployment older than 36 hours is stale.
    expect(await isDumpStale(memoryBucket() as unknown as R2Bucket, at(1), at(0))).toBe(false);
    expect(await isDumpStale(memoryBucket() as unknown as R2Bucket, at(40), at(0))).toBe(true);

    // And reportRun mails for it, from a run that looks clean.
    const clean: BackupSummary = { day: '2026-11-01', sourceObjects: 2, copied: 0, copyFailures: 0, pendingCopies: 0, markedMissing: 0, pruned: 0, manifestComplete: true, paused: null, databaseTables: null, databaseError: null, databaseFailedTable: null };
    backup.objects.set(STATUS_KEY, { body: JSON.stringify({ version: 1, firstRunAt: first.toISOString(), lastRunAt: at(39).toISOString(), lastOkAt: null, lastDumpDay: '2026-10-31', consecutiveFailures: 0, copyFailureStreak: 0, lastProblem: [], lastAlertAt: null, alertedAt: {}, alertOpen: false }), etag: 's' });
    await reportRun(env, { summary: clean }, at(30));
    expect(mails).toHaveLength(0);
    await reportRun(env, { summary: clean }, at(40));
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain('36 hours');
  });

  it('does not alert on a one-off copy failure, but does on two runs in a row', async () => {
    const { env, source, mails, run, status } = alertSetup();
    const flaky = memoryBucket({ failGet: (key) => key === 'attachments/a/1' });
    for (const [key, value] of source.objects) flaky.objects.set(key, value);
    const target = { ...env, SOURCE: flaky } as unknown as AlertEnv;
    await expect(run(target, DAY)).rejects.toThrow('1 copy failures');
    expect(mails).toHaveLength(0);
    expect(status().copyFailureStreak).toBe(1);
    await expect(run(target, at(1))).rejects.toThrow('1 copy failures');
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain('2 runs in a row');
  });

  it('sends a single recovery mail when the problem clears', async () => {
    const { env, mails, failing, run, status } = alertSetup();
    await expect(run(failing('mailboxes'), DAY)).rejects.toThrow();
    await run(env, at(1));
    expect(mails.map((mail) => mail.subject)).toEqual(['Stanchion backup needs attention', 'Stanchion backup recovered']);
    expect(status()).toMatchObject({ consecutiveFailures: 0, alertOpen: false, lastOkAt: at(1).toISOString() });
    await run(env, at(2));
    expect(mails).toHaveLength(2);
  });

  it('sends nothing, and does not throw, when the binding or the addresses are unset', async () => {
    for (const options of [{ withBinding: false }, { withVars: false }]) {
      const { mails, failing, env, run, status } = alertSetup(options);
      await expect(run(failing('mailboxes'), DAY)).rejects.toThrow('Stanchion backup: 0 copy failures, database Error');
      expect(mails).toHaveLength(0);
      expect(status().lastAlertAt).toBeNull();
      await run(env, at(1)); // and a clean run still works
    }
  });

  it('keeps the run result when the send fails, and retries on the next run', async () => {
    let fail = true;
    const { mails, failing, run, status } = alertSetup({ send: async () => { if (fail) throw new Error('send refused'); return {}; } });
    await expect(run(failing('mailboxes'), DAY)).rejects.toThrow('Stanchion backup: 0 copy failures, database Error');
    expect(mails).toHaveLength(1);
    expect(status()).toMatchObject({ lastAlertAt: null, consecutiveFailures: 1 });
    fail = false;
    await expect(run(failing('mailboxes'), at(1))).rejects.toThrow();
    expect(mails).toHaveLength(2);
    expect(status().lastAlertAt).toBe(at(1).toISOString());
  });

  it('never writes the status file into a bucket a run refused, and mails only on the first run of the UTC day', async () => {
    const { backup, source, env, mails, run } = alertSetup();
    backup.objects.set('messages/mail-bucket-key', { body: 'x', etag: 'x' });
    source.objects.set('messages/a/body', { body: 'x', etag: 'y' });
    await expect(run(env, at(5))).rejects.toThrow('non-backup keys');
    expect(backup.objects.has(STATUS_KEY)).toBe(false);
    expect(mails).toHaveLength(0);
    await expect(run(env, new Date('2026-11-01T00:23:00Z'))).rejects.toThrow('non-backup keys');
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain('refused: check the SOURCE and BACKUP bindings; nothing was written');
    expect(mails[0].text).not.toContain('recovery mail follows');
    expect(backup.objects.has(STATUS_KEY)).toBe(false);
  });

  it('a first copy failure after a failed dump is not a recovery and does not reset lastOkAt', async () => {
    const { env, source, mails, failing, run, status } = alertSetup();
    await run(env, DAY); // clean: lastOkAt = DAY
    await expect(run(failing('mailboxes'), at(21))).rejects.toThrow();
    expect(mails).toHaveLength(1);
    const flaky = memoryBucket({ failGet: (key) => key === 'attachments/a/1' });
    for (const [key, value] of source.objects) flaky.objects.set(key, value);
    flaky.objects.delete('attachments/a/1');
    flaky.objects.set('attachments/new/1', { body: 'x', etag: 'n' });
    await expect(run({ ...env, SOURCE: { ...flaky, get: async (key: string) => { if (key === 'attachments/new/1') throw new Error('R2 get failed'); return flaky.get(key); } } } as unknown as AlertEnv, at(22))).rejects.toThrow('1 copy failures');
    expect(mails.map((mail) => mail.subject)).toEqual(['Stanchion backup needs attention']);
    expect(status().lastOkAt).toBe(DAY.toISOString());
    expect(status().alertOpen).toBe(true);
    expect(status().consecutiveFailures).toBe(2);
  });

  it('keeps once-a-day through fail, ok, fail within 24 hours', async () => {
    const { env, mails, failing, run } = alertSetup();
    await expect(run(failing('mailboxes'), DAY)).rejects.toThrow();
    await run(env, at(1));
    await expect(run(failing('rate_limits'), at(23))).rejects.toThrow();
    expect(mails.map((mail) => mail.subject)).toEqual(['Stanchion backup needs attention', 'Stanchion backup recovered']);
  });

  it('still tries a mail at hour 0 when BACKUP head, list and put all throw, and rethrows the original error', async () => {
    const { backup, env, mails, run } = alertSetup();
    const broken = { ...backup, head: async () => { throw new Error('head down'); }, list: async () => { throw new Error('list down'); }, put: async () => { throw new Error('put down'); }, get: async () => { throw new Error('get down'); } };
    const target = { ...env, BACKUP: broken } as unknown as AlertEnv;
    await expect(run(target, new Date('2026-11-01T00:23:00Z'))).rejects.toThrow('down');
    expect(mails).toHaveLength(1);
    await expect(run(target, new Date('2026-11-01T05:23:00Z'))).rejects.toThrow('down');
    expect(mails).toHaveLength(1);
  });

  it('mails once, not hourly, when BACKUP can be read but not written', async () => {
    const { backup, env, mails, run } = alertSetup();
    const target = { ...env, BACKUP: { ...backup, put: async () => { throw new Error('put down'); } } } as unknown as AlertEnv;
    for (const hour of [0, 1, 2]) {
      await expect(run(target, new Date(`2026-11-01T0${hour}:23:00Z`))).rejects.toThrow('put down');
    }
    expect(mails).toHaveLength(1);
  });

  it('migrates an old status file with lastAlertKey: alert open, nothing recorded, at most one extra mail', async () => {
    const { backup, failing, mails, run, status } = alertSetup();
    const old = { version: 1, firstRunAt: DAY.toISOString(), lastRunAt: DAY.toISOString(), lastOkAt: null, lastDumpDay: null, consecutiveFailures: 1, copyFailureStreak: 0, lastProblem: ['database:Error'], lastAlertAt: DAY.toISOString(), lastAlertKey: 'database:Error' };
    await backup.put(STATUS_KEY, JSON.stringify(old));
    await expect(run(failing('mailboxes'), at(1))).rejects.toThrow();
    await expect(run(failing('mailboxes'), at(2))).rejects.toThrow();
    expect(mails.length).toBeLessThanOrEqual(1);
    expect(status().alertOpen).toBe(true);
    expect(Object.keys(status().alertedAt).length).toBeGreaterThan(0);
  });

  it('does not reset history or write status when the status read fails', async () => {
    const { backup, env, run } = alertSetup();
    await run(env, DAY);
    const before = backup.objects.get(STATUS_KEY)!.body;
    const target = { ...env, BACKUP: { ...backup, get: async (key: string) => { if (key === STATUS_KEY) throw new Error('read down'); return backup.get(key); } } } as unknown as AlertEnv;
    await run(target, at(1));
    expect(backup.objects.get(STATUS_KEY)!.body).toBe(before);
  });

  it('warns without the value when EMAIL is bound but an address is malformed', async () => {
    const { failing, env, run } = alertSetup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(run(failing('mailboxes'), DAY)).rejects.toThrow();
    expect(warn).not.toHaveBeenCalled();
    const bad = { ...failing('mailboxes'), BACKUP_ALERT_TO: 'not-an-address-secret' } as AlertEnv;
    await expect(run(bad, at(30))).rejects.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
    warn.mockRestore();
    expect(env).toBeDefined();
  });
});
