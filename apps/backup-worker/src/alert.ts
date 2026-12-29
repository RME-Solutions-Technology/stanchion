// Failure and stale-data alerting for the backup Worker.
//
// Each run records `state/status.json` in the BACKUP bucket (counts, class names and
// a table name only: no keys, content or addresses) and, if something is wrong, sends
// at most one mail per problem per day through an optional `EMAIL` send binding.
// With the binding or either address unset nothing is sent and nothing else changes.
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
  /** The problem keys the last alert mail was sent for; null once recovery was mailed. */
  lastAlertKey: string | null;
}

/** What one run turned out to be: it returned a summary, or it threw. */
export type RunOutcome = { summary: BackupSummary } | { thrown: unknown };

export interface Problem {
  key: string;
  text: string;
}

const errorName = (caught: unknown) => (caught instanceof Error ? caught.name : 'UnknownError');

async function readStatus(bucket: R2Bucket): Promise<BackupStatus | null> {
  try {
    const object = await bucket.get(STATUS_KEY);
    if (!object) return null;
    const parsed = JSON.parse(await object.text()) as Partial<BackupStatus>;
    return parsed && parsed.version === 1 && typeof parsed.firstRunAt === 'string' ? (parsed as BackupStatus) : null;
  } catch {
    return null;
  }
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
    return [{ key: `run-failed:${name}`, text: `The backup run failed before finishing (${name}). Check the Worker's log; nothing was changed by the failed run.` }];
  }
  const { summary } = outcome;
  const problems: Problem[] = [];
  if (summary.paused) problems.push({ key: 'paused', text: 'The run paused: the mail bucket looks wrong or a large share of backed-up objects is missing from it. Nothing was copied or deleted. The Worker log has the details and the acknowledgement code.' });
  if (summary.databaseError) {
    const table = summary.databaseFailedTable ? `, table ${summary.databaseFailedTable}` : '';
    problems.push({ key: `database:${summary.databaseError}:${summary.databaseFailedTable ?? ''}`, text: `The database dump failed (${summary.databaseError}${table}).` });
  }
  if (copyFailureStreak >= COPY_FAILURE_STREAK) {
    problems.push({ key: 'copy-failures', text: `Object copies have failed on ${copyFailureStreak} runs in a row (${summary.copyFailures} this run).` });
  }
  return problems;
}

const validAddress = (value: unknown): value is string => typeof value === 'string' && /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(value.trim());

/** Best-effort send. Returns true only when the mail was handed to the binding. */
async function sendMail(env: AlertEnv, subject: string, lines: string[]): Promise<boolean> {
  if (!env.EMAIL || !validAddress(env.BACKUP_ALERT_TO) || !validAddress(env.BACKUP_ALERT_FROM)) return false;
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
    // there is no state to rate-limit with: mail only on the first hourly run of the UTC day.
    // Any other failure writes only where this Worker's own identity file proves it is a backup bucket.
    const canKeepState = !refused && (!thrown || Boolean(await env.BACKUP.head(IDENTITY_KEY)));
    const previous = canKeepState ? await readStatus(env.BACKUP) : null;
    const nowText = now.toISOString();

    const copyFailureStreak = summary
      ? (summary.copyFailures > 0 ? (previous?.copyFailureStreak ?? 0) + 1 : 0)
      : previous?.copyFailureStreak ?? 0;
    const problems = runProblems(outcome, copyFailureStreak);
    if (canKeepState && !problems.length && (await isDumpStale(env.BACKUP, now, new Date(previous?.firstRunAt ?? nowText)))) {
      problems.push({ key: 'stale-dump', text: 'No complete database dump has finished in the last 36 hours.' });
    }
    const key = problems.map((problem) => problem.key).sort().join('|');

    let lastAlertAt = previous?.lastAlertAt ?? null;
    let lastAlertKey = previous?.lastAlertKey ?? null;
    if (problems.length) {
      const due = canKeepState
        ? lastAlertKey !== key || !lastAlertAt || now.getTime() - Date.parse(lastAlertAt) >= REALERT_AFTER_MS
        : now.getUTCHours() === 0;
      if (due && (await sendMail(env, SUBJECT_PROBLEM, [...problems.map((problem) => problem.text), '', 'This mail repeats at most once a day while the problem lasts, and a recovery mail follows when it clears.']))) {
        lastAlertAt = nowText;
        lastAlertKey = key;
      }
    } else if (lastAlertKey) {
      // Only an alert that was really sent is followed by a recovery mail.
      if (await sendMail(env, SUBJECT_RECOVERED, ['The Stanchion backup is working again.'])) {
        lastAlertAt = null;
        lastAlertKey = null;
      }
    }

    if (!canKeepState) return;
    const status: BackupStatus = {
      version: 1,
      firstRunAt: previous?.firstRunAt ?? nowText,
      lastRunAt: nowText,
      lastOkAt: problems.length ? previous?.lastOkAt ?? null : nowText,
      lastDumpDay: summary && summary.databaseTables !== null ? summary.day : previous?.lastDumpDay ?? null,
      consecutiveFailures: problems.length ? (previous?.consecutiveFailures ?? 0) + 1 : 0,
      copyFailureStreak,
      lastProblem: problems.map((problem) => problem.key).sort(),
      lastAlertAt,
      lastAlertKey,
    };
    await env.BACKUP.put(STATUS_KEY, JSON.stringify(status), { httpMetadata: { contentType: 'application/json' } });
  } catch (caught) {
    console.error('cmail backup: status report failed', { error: errorName(caught) });
  }
}
