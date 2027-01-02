// Read-only backup watchdog. The backup Worker writes `state/status.json` to its bucket on every run,
// but a Worker that has stopped running cannot report its own absence. This check runs on this Worker's
// existing daily cron, reads that file through an optional read-only R2 binding and, if the backup looks
// stopped or stale, sends one plain-text mail through the existing `EMAIL` binding.
// Opt-in: with no `BACKUP_STATUS` binding nothing is read; with no `EMAIL` binding or valid addresses
// nothing is sent. It never writes, never throws, and logs class names only (no keys, content or addresses).

/** The newest run must be this recent: the backup Worker is meant to run hourly. */
export const RUN_STALE_AFTER_MS = 3 * 60 * 60 * 1000;
/** The last clean run (which includes a fresh database dump) must be this recent. */
export const OK_STALE_AFTER_MS = 36 * 60 * 60 * 1000;
const SUBJECT_STOPPED = 'Stanchion backup watchdog: backup looks stopped';
const SUBJECT_UNREADABLE = 'Stanchion backup watchdog: backup status unreadable';
export const BACKUP_STATUS_KEY = 'state/status.json';

/** The part of Cloudflare's send binding this check uses. */
export interface WatchdogMailer {
  send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

export interface BackupWatchdogEnv {
  /** Optional read-only binding to the backup bucket. Unset means the watchdog is off. */
  BACKUP_STATUS?: Pick<R2Bucket, 'get'>;
  EMAIL?: WatchdogMailer;
  /** Same operator address the backup Worker alerts. Unset means no mail. */
  BACKUP_ALERT_TO?: string;
  BACKUP_ALERT_FROM?: string;
}

export type WatchdogResult =
  | { status: 'off' }
  | { status: 'ok' }
  | { status: 'problem'; problems: string[]; mailed: boolean };

const errorName = (caught: unknown) => (caught instanceof Error ? caught.name : 'UnknownError');
const validAddress = (value: unknown): value is string => typeof value === 'string' && /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(value.trim());

const hours = (ms: number) => Math.floor(ms / 3_600_000);

/** Problems found in the status text, or a problem saying it is missing or unreadable. Pure. */
export function assessStatus(text: string | null, now: Date): string[] {
  if (text === null) return ['The backup status file is missing: the backup Worker has never run against this bucket, or it was removed.'];
  let parsed: { lastRunAt?: unknown; lastOkAt?: unknown } | null;
  try {
    parsed = JSON.parse(text) as { lastRunAt?: unknown; lastOkAt?: unknown } | null;
  } catch {
    return ['The backup status file is not valid JSON.'];
  }
  const runAt = typeof parsed?.lastRunAt === 'string' ? Date.parse(parsed.lastRunAt) : NaN;
  if (!Number.isFinite(runAt)) return ['The backup status file has no readable last-run time.'];
  const problems: string[] = [];
  const sinceRun = now.getTime() - runAt;
  if (sinceRun > RUN_STALE_AFTER_MS) problems.push(`The backup Worker has not run for about ${hours(sinceRun)} hours (it should run hourly): check its Cron Trigger and deployment.`);
  const okAt = typeof parsed?.lastOkAt === 'string' ? Date.parse(parsed.lastOkAt) : NaN;
  if (!Number.isFinite(okAt)) problems.push('The backup has no clean run on record.');
  else if (now.getTime() - okAt > OK_STALE_AFTER_MS) problems.push(`The last clean backup run was about ${hours(now.getTime() - okAt)} hours ago (over 36).`);
  return problems;
}

export async function runBackupWatchdog(env: BackupWatchdogEnv, now: Date = new Date()): Promise<WatchdogResult> {
  if (!env.BACKUP_STATUS) return { status: 'off' };
  let text: string | null;
  try {
    const object = await env.BACKUP_STATUS.get(BACKUP_STATUS_KEY);
    text = object ? await object.text() : null;
  } catch (caught) {
    console.error('Backup watchdog could not read the status file', { error: errorName(caught) });
    // An unreadable bucket is itself worth a mail, but a read error here is not proof the backup is down.
    return { status: 'problem', problems: ['The backup status file could not be read.'], mailed: await mail(env, ['The backup status file could not be read.'], SUBJECT_UNREADABLE) };
  }
  const problems = assessStatus(text, now);
  if (!problems.length) return { status: 'ok' };
  return { status: 'problem', problems, mailed: await mail(env, problems, SUBJECT_STOPPED) };
}

async function mail(env: BackupWatchdogEnv, problems: string[], subject: string): Promise<boolean> {
  if (!env.EMAIL) return false;
  if (!validAddress(env.BACKUP_ALERT_TO) || !validAddress(env.BACKUP_ALERT_FROM)) {
    if (env.BACKUP_ALERT_TO !== undefined || env.BACKUP_ALERT_FROM !== undefined) console.warn('Backup watchdog: BACKUP_ALERT_TO or BACKUP_ALERT_FROM is not a valid address; no mail sent');
    return false;
  }
  try {
    await env.EMAIL.send({
      from: env.BACKUP_ALERT_FROM.trim(),
      to: env.BACKUP_ALERT_TO.trim(),
      subject,
      text: [...problems, '', 'This check runs once a day and repeats until the backup runs cleanly again.'].join('\n'),
    });
    return true;
  } catch (caught) {
    console.error('Backup watchdog mail failed', { error: errorName(caught) });
    return false;
  }
}
