import { describe, expect, it } from 'vitest';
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

  it('sends one mail for a failing dump naming the table, not repeated within a day, again when the problem changes', async () => {
    const { env, mails, failing, run, status } = alertSetup();
    await expect(run(failing('mailboxes'), DAY)).rejects.toThrow('Stanchion backup: 0 copy failures, database Error');
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'ops@example.test', from: 'backup@example.test', subject: 'Stanchion backup needs attention' });
    expect(mails[0].text).toContain('mailboxes');
    expect(mails[0].text).not.toMatch(/messages\/|attachments\/|objects\/|@|D1_ERROR/);
    expect(status()).toMatchObject({ consecutiveFailures: 1, lastProblem: ['database:Error:mailboxes'], lastAlertKey: 'database:Error:mailboxes' });

    await expect(run(failing('mailboxes'), at(1))).rejects.toThrow();
    expect(mails).toHaveLength(1);
    expect(status().consecutiveFailures).toBe(2);

    await expect(run(failing('rate_limits'), at(2))).rejects.toThrow();
    expect(mails).toHaveLength(2);
    expect(mails[1].text).toContain('rate_limits');

    await expect(run(failing('rate_limits'), at(2 + 25))).rejects.toThrow();
    expect(mails).toHaveLength(3); // the same problem again after 24 hours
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
    backup.objects.set(STATUS_KEY, { body: JSON.stringify({ version: 1, firstRunAt: first.toISOString(), lastRunAt: at(39).toISOString(), lastOkAt: null, lastDumpDay: '2026-10-31', consecutiveFailures: 0, copyFailureStreak: 0, lastProblem: [], lastAlertAt: null, lastAlertKey: null }), etag: 's' });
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
    expect(status()).toMatchObject({ consecutiveFailures: 0, lastAlertKey: null, lastOkAt: at(1).toISOString() });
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
    expect(mails[0].text).toContain('failed before finishing');
    expect(backup.objects.has(STATUS_KEY)).toBe(false);
  });
});
