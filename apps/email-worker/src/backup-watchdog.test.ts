import { describe, expect, it, vi } from 'vitest';
import { assessStatus, runBackupWatchdog, type BackupWatchdogEnv } from './backup-watchdog';

const NOW = new Date('2026-10-31T03:17:00Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const statusText = (runHours: number, okHours: number | null) => JSON.stringify({ version: 1, lastRunAt: ago(runHours), lastOkAt: okHours === null ? null : ago(okHours) });

function setup(text: string | null | Error, extra: Partial<BackupWatchdogEnv> = {}) {
  const mails: Array<{ from: string; to: string; subject: string; text: string }> = [];
  const env: BackupWatchdogEnv = {
    BACKUP_STATUS: { get: (async () => { if (text instanceof Error) throw text; return text === null ? null : { text: async () => text }; }) as unknown as R2Bucket['get'] },
    EMAIL: { send: async (mail) => { mails.push(mail); } },
    BACKUP_ALERT_TO: 'ops@example.test',
    BACKUP_ALERT_FROM: 'backup@example.test',
    ...extra,
  };
  return { env, mails };
}

describe('backup watchdog', () => {
  it('is off, and reads nothing, without the BACKUP_STATUS binding', async () => {
    const { env, mails } = setup(null, { BACKUP_STATUS: undefined });
    expect(await runBackupWatchdog(env, NOW)).toEqual({ status: 'off' });
    expect(mails).toEqual([]);
  });

  it('stays quiet for a recent clean run', async () => {
    const { env, mails } = setup(statusText(0.5, 0.5));
    expect(await runBackupWatchdog(env, NOW)).toEqual({ status: 'ok' });
    expect(mails).toEqual([]);
  });

  it('mails when the backup Worker has stopped running (last run over 3 hours ago)', async () => {
    const { env, mails } = setup(statusText(5, 5));
    const result = await runBackupWatchdog(env, NOW);
    expect(result).toMatchObject({ status: 'problem', mailed: true });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'ops@example.test', from: 'backup@example.test' });
    expect(mails[0].text).toContain('has not run for about 5 hours');
  });

  it('treats 36 hours without a clean run as stale but 30 as fine', () => {
    expect(assessStatus(statusText(0.5, 30), NOW)).toEqual([]);
    expect(assessStatus(statusText(0.5, 40), NOW)).toEqual([expect.stringContaining('40 hours ago')]);
    expect(assessStatus(statusText(0.5, null), NOW)).toEqual([expect.stringContaining('no clean run')]);
  });

  it('reports a missing, invalid or unreadable-time status file', async () => {
    expect(assessStatus(null, NOW)[0]).toContain('missing');
    expect(assessStatus('{nope', NOW)[0]).toContain('not valid JSON');
    expect(assessStatus('{}', NOW)[0]).toContain('no readable last-run time');
    const { env, mails } = setup(null);
    expect(await runBackupWatchdog(env, NOW)).toMatchObject({ status: 'problem', mailed: true });
    expect(mails).toHaveLength(1);
  });

  it('sends nothing without the EMAIL binding or valid addresses, and never throws', async () => {
    const noBinding = setup(statusText(9, 9), { EMAIL: undefined });
    expect(await runBackupWatchdog(noBinding.env, NOW)).toMatchObject({ status: 'problem', mailed: false });
    const badAddress = setup(statusText(9, 9), { BACKUP_ALERT_TO: 'not-an-address' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await runBackupWatchdog(badAddress.env, NOW)).toMatchObject({ mailed: false });
    expect(badAddress.mails).toEqual([]);
  });

  it('survives a failing send and a failing read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failingSend = setup(statusText(9, 9), { EMAIL: { send: async () => { throw new Error('boom'); } } });
    expect(await runBackupWatchdog(failingSend.env, NOW)).toMatchObject({ status: 'problem', mailed: false });
    const failingRead = setup(new Error('r2 down'));
    expect(await runBackupWatchdog(failingRead.env, NOW)).toMatchObject({ status: 'problem', mailed: true });
    expect(failingRead.mails[0].text).not.toContain('r2 down');
    expect(failingRead.mails[0].subject).toContain('unreadable');
    expect(failingRead.mails[0].subject).not.toContain('stopped');
  });

  it('keeps addresses and keys out of the mail body', async () => {
    const { env, mails } = setup(statusText(9, 9));
    await runBackupWatchdog(env, NOW);
    expect(mails[0].text).not.toMatch(/@|objects\/|messages\//);
  });

  it('applies the 3 hour run limit exactly at the boundary', () => {
    expect(assessStatus(statusText(2.99, 0.5), NOW)).toEqual([]);
    expect(assessStatus(statusText(3, 0.5), NOW)).toEqual([]);
    expect(assessStatus(statusText(3.01, 0.5), NOW)).toEqual([expect.stringContaining('has not run for')]);
  });

  it('applies the 36 hour clean-run limit exactly at the boundary', () => {
    expect(assessStatus(statusText(0.5, 35.99), NOW)).toEqual([]);
    expect(assessStatus(statusText(0.5, 36), NOW)).toEqual([]);
    expect(assessStatus(statusText(0.5, 36.01), NOW)).toEqual([expect.stringContaining('clean backup run')]);
  });

  it('does not alert or throw for a lastRunAt in the future', async () => {
    const { env, mails } = setup(statusText(-2, -2));
    expect(await runBackupWatchdog(env, NOW)).toEqual({ status: 'ok' });
    expect(mails).toEqual([]);
  });
});
