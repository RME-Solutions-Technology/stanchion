// Failure and stale-data alerting for the backup Worker.
//
// Each run records `state/status.json` in the BACKUP bucket (counts, class names and
// a table name only: no keys, content or addresses) and, if something is wrong, sends
// at most one mail per problem per day through an optional `EMAIL` send binding.
// With the binding or either address unset no mail is sent; the status file is still written.
// A send problem can never change the run result: every step here is best-effort.
import { BackupRefused, IDENTITY_KEY, type BackupEnv, type BackupSummary } from './backup';

export const STATUS_KEY = 'state/status.json';
export const STALE_AFTER_MS = 36 * 60 * 60 * 1000;
export const REALERT_AFTER_MS = 24 * 60 * 60 * 1000;
/** Copy failures retry by themselves, so only a streak this long counts as a problem. */
export const COPY_FAILURE_STREAK = 2;

/** The part of Cloudflare's send binding this Worker uses. */
export interface AlertMailer {
  send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

export interface AlertEnv extends BackupEnv {
  /** Optional native send binding. Unset means no alert mail is sent. */
  EMAIL?: AlertMailer;
  /** Operator address that receives alerts. Unset means no alert mail is sent. */
  BACKUP_ALERT_TO?: string;
  /** Sender address on a domain your Email Service sends for. Unset means no alert mail is sent. */
  BACKUP_ALERT_FROM?: string;
}

export interface BackupStatus {
  version: 1;
  firstRunAt: string;
  lastRunAt: string;
  lastOkAt: string | null;
  lastDumpDay: string | null;
  consecutiveFailures: number;
  copyFailureStreak: number;
  /** Stable problem keys from the latest run (class names and table names only). */
  lastProblem: string[];
  lastAlertAt: string | null;
  /** When each problem key was last mailed. Entries are kept through recovery and pruned after 24 hours. */
  alertedAt: Record<string, string>;
  /** True from a sent alert until the recovery mail was sent. */
  alertOpen: boolean;
}

/** What one run turned out to be: it returned a summary, or it threw. */
export type RunOutcome = { summary: BackupSummary } | { thrown: unknown };

export interface Problem {
  key: string;
  text: string;
}

const errorName = (caught: unknown) => (caught instanceof Error ? caught.name : 'UnknownError');

/** The stored status, or null when there is none or it is not valid JSON. A read error throws. */
async function readStatus(bucket: R2Bucket): Promise<BackupStatus | null> {
  const object = await bucket.get(STATUS_KEY);
  if (!object) return null;
  let parsed: Partial<BackupStatus> | null;
  try {
    parsed = JSON.parse(await object.text()) as Partial<BackupStatus> | null;
  } catch (caught) {
    if (caught instanceof SyntaxError) return null;
    throw caught;
  }
  if (!parsed || parsed.version !== 1 || typeof parsed.firstRunAt !== 'string') return null;
  const legacy = parsed as Partial<BackupStatus> & { lastAlertKey?: string | null };
  return {
    ...(parsed as BackupStatus),
    alertedAt: parsed.alertedAt && typeof parsed.alertedAt === 'object' ? parsed.alertedAt : {},
    alertOpen: typeof parsed.alertOpen === 'boolean' ? parsed.alertOpen : Boolean(legacy.lastAlertKey),
  };
}

/**
 * True when no complete database dump finished in the last 36 hours. Measured from the
 * bucket, not from the run: the dump day folders that can hold a dump this recent are
 * checked directly. With no dump at all, only a deployment older than 36 hours counts.
 */
export async function isDumpStale(bucket: R2Bucket, now: Date, firstRunAt: Date): Promise<boolean> {
  const cutoff = now.getTime() - STALE_AFTER_MS;
  const day = 24 * 60 * 60 * 1000;
  let sawAny = false;
  for (let at = new Date(cutoff).setUTCHours(0, 0, 0, 0); at <= now.getTime(); at += day) {
    const dayText = new Date(at).toISOString().slice(0, 10);
    const object = await bucket.get(`d1/${dayText}/complete.json`);
    if (!object) continue;
    sawAny = true;
    let completed = at; // fall back to the start of the day if the file is unreadable
    try {
      const parsed = JSON.parse(await object.text()) as { completedAt?: string };
      const time = parsed.completedAt ? Date.parse(parsed.completedAt) : NaN;
      if (Number.isFinite(time)) completed = time;
    } catch {
      // keep the fallback
    }
    if (completed >= cutoff) return false;
  }
  if (sawAny) return true;
  return firstRunAt.getTime() < cutoff;
}

/** The problems a run shows, from the run itself and the running streak. */
export function runProblems(outcome: RunOutcome, copyFailureStreak: number): Problem[] {
  if ('thrown' in outcome) {
    const name = errorName(outcome.thrown);
    if (outcome.thrown instanceof BackupRefused) {
      return [{ key: 'refused', text: 'The backup run was refused: check the SOURCE and BACKUP bindings; nothing was written.' }];
    }
    return [{ key: `run-failed:${name}`, text: `The backup run failed before finishing (${name}). Check the Worker's log.` }];
  }
  const { summary } = outcome;
  const problems: Problem[] = [];
  if (summary.paused) problems.push({ key: 'paused', text: 'The run paused: the mail bucket looks wrong or a large share of backed-up objects is missing from it. No mail objects were copied or deleted. The Worker log has the details and the acknowledgement code.' });
  if (summary.databaseError) {
    const table = summary.databaseFailedTable ? `, table ${summary.databaseFailedTable}` : '';
    problems.push({ key: `database:${summary.databaseError}`, text: `The database dump failed (${summary.databaseError}${table}).` });
  }
  if (copyFailureStreak >= COPY_FAILURE_STREAK) {
    problems.push({ key: 'copy-failures', text: `Object copies have failed on ${copyFailureStreak} runs in a row (${summary.copyFailures} this run).` });
  }
  return problems;
}

const validAddress = (value: unknown): value is string => typeof value === 'string' && /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(value.trim());

/** Best-effort send. Returns true only when the mail was handed to the binding. */
async function sendMail(env: AlertEnv, subject: string, lines: string[]): Promise<boolean> {
  if (!env.EMAIL) return false;
  if (!validAddress(env.BACKUP_ALERT_TO) || !validAddress(env.BACKUP_ALERT_FROM)) {
    // Only when alerts were switched on (EMAIL bound) but an address is missing or malformed; never log the value.
    if (env.BACKUP_ALERT_TO !== undefined || env.BACKUP_ALERT_FROM !== undefined) console.warn('cmail backup: BACKUP_ALERT_TO or BACKUP_ALERT_FROM is not a valid address; no alert mail sent');
    return false;
  }
  try {
    await env.EMAIL.send({ from: env.BACKUP_ALERT_FROM.trim(), to: env.BACKUP_ALERT_TO.trim(), subject, text: lines.join('\n') });
    return true;
  } catch (caught) {
    console.error('cmail backup: alert mail failed', { error: errorName(caught) });
    return false;
  }
}

const SUBJECT_PROBLEM = 'Stanchion backup needs attention';
const SUBJECT_RECOVERED = 'Stanchion backup recovered';

/**
 * Record this run in `state/status.json` and send an alert or recovery mail if due. Never
 * throws: the caller's own result (the run's success or failure) is not changed by it.
 */
export async function reportRun(env: AlertEnv, outcome: RunOutcome, now: Date): Promise<void> {
  try {
    const thrown = 'thrown' in outcome;
    const summary = 'summary' in outcome ? outcome.summary : undefined;
    const refused = 'thrown' in outcome && outcome.thrown instanceof BackupRefused;
    // A refused run means BACKUP may be the mail bucket, so the status file is never written there and
    // there is no state to rate-limit with: mail only on the first hourly run of the UTC day (this needs an hourly cron).
    // Any other failure writes only where this Worker's own identity file proves it is a backup bucket.
    let canKeepState = !refused;
    if (canKeepState && thrown) {
      try {
        canKeepState = Boolean(await env.BACKUP.head(IDENTITY_KEY));
      } catch {
        canKeepState = false;
      }
    }
    let previous: BackupStatus | null = null;
    if (canKeepState) {
      try {
        previous = await readStatus(env.BACKUP);
      } catch (caught) {
        // A read error is not "no status": do not rewrite history, and fall back to the once-a-day mail gate.
        console.error('cmail backup: status read failed', { error: errorName(caught) });
        canKeepState = false;
      }
    }
    const nowText = now.toISOString();

    const copyFailureStreak = summary
      ? (summary.copyFailures > 0 ? (previous?.copyFailureStreak ?? 0) + 1 : 0)
      : previous?.copyFailureStreak ?? 0;
    const problems = runProblems(outcome, copyFailureStreak);
    if (canKeepState && !problems.length) {
      let stale = false; // 'unknown' counts as not stale: it must never lose the status write
      try {
        stale = await isDumpStale(env.BACKUP, now, new Date(previous?.firstRunAt ?? nowText));
      } catch (caught) {
        console.error('cmail backup: stale check failed', { error: errorName(caught) });
      }
      if (stale) problems.push({ key: 'stale-dump', text: 'No complete database dump has finished in the last 36 hours.' });
    }
    // A clean run: no problem, no stale dump and no failed object copy (a first copy failure is not yet a problem).
    const runOk = !problems.length && !!summary && summary.copyFailures === 0;

    let lastAlertAt = previous?.lastAlertAt ?? null;
    let alertOpen = previous?.alertOpen ?? false;
    const alertedAt: Record<string, string> = {};
    for (const [problemKey, when] of Object.entries(previous?.alertedAt ?? {})) {
      if (now.getTime() - Date.parse(when) < REALERT_AFTER_MS) alertedAt[problemKey] = when;
    }
    const buildStatus = (): BackupStatus => ({
      version: 1,
      firstRunAt: previous?.firstRunAt ?? nowText,
      lastRunAt: nowText,
      lastOkAt: runOk ? nowText : previous?.lastOkAt ?? null,
      lastDumpDay: summary && summary.databaseTables !== null ? summary.day : previous?.lastDumpDay ?? null,
      consecutiveFailures: runOk ? 0 : (previous?.consecutiveFailures ?? 0) + 1,
      copyFailureStreak,
      lastProblem: problems.map((problem) => problem.key).sort(),
      lastAlertAt,
      alertedAt: { ...alertedAt },
      alertOpen,
    });
    const saveStatus = () => env.BACKUP.put(STATUS_KEY, JSON.stringify(buildStatus()), { httpMetadata: { contentType: 'application/json' } });

    if (problems.length) {
      let due = canKeepState
        ? problems.some((problem) => !alertedAt[problem.key])
        : now.getUTCHours() === 0;
      const oldLastAlertAt = lastAlertAt;
      const oldAlertOpen = alertOpen;
      const oldAlertedAt = { ...alertedAt };
      let saved = false;
      if (due && canKeepState) {
        // Record the alert BEFORE sending, so a bucket that can be read but not written cannot mail every hour.
        lastAlertAt = nowText;
        alertOpen = true;
        for (const problem of problems) alertedAt[problem.key] = nowText;
        try {
          await saveStatus();
          saved = true;
        } catch (caught) {
          console.error('cmail backup: status write failed', { error: errorName(caught) });
          canKeepState = false;
          lastAlertAt = oldLastAlertAt;
          alertOpen = oldAlertOpen;
          for (const key of Object.keys(alertedAt)) delete alertedAt[key];
          Object.assign(alertedAt, oldAlertedAt);
          due = now.getUTCHours() === 0;
        }
      }
      if (due) {
        const closing = canKeepState ? 'This mail repeats at most once a day while the problem lasts, and a recovery mail follows when it clears.' : 'This mail repeats at most once a day while the problem lasts.';
        const sent = await sendMail(env, SUBJECT_PROBLEM, [...problems.map((problem) => problem.text), '', closing]);
        if (sent) {
          lastAlertAt = nowText;
          alertOpen = true;
          for (const problem of problems) alertedAt[problem.key] = nowText;
        } else if (saved) {
          // The send failed: put the old values back so the next run retries. If this write fails too, ignore it.
          lastAlertAt = oldLastAlertAt;
          alertOpen = oldAlertOpen;
          for (const key of Object.keys(alertedAt)) delete alertedAt[key];
          Object.assign(alertedAt, oldAlertedAt);
          try {
            await saveStatus();
          } catch (caught) {
            console.error('cmail backup: status rollback failed', { error: errorName(caught) });
          }
        }
      }
    } else if (runOk && alertOpen) {
      // Only an alert that was really sent is followed by a recovery mail, and only after a clean run.
      if (await sendMail(env, SUBJECT_RECOVERED, ['The Stanchion backup is working again.'])) {
        lastAlertAt = null;
        alertOpen = false;
      }
    }

    if (!canKeepState) return;
    await saveStatus();
  } catch (caught) {
    console.error('cmail backup: status report failed', { error: errorName(caught) });
  }
}
