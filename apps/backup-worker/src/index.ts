// Stanchion backup Worker: scheduled only. It has no fetch handler, so nothing is
// reachable over HTTP; it runs on its cron trigger and logs counts only.
import { reportRun, type AlertEnv } from './alert';
import { runBackup, type BackupSummary } from './backup';

export default {
  async scheduled(controller: ScheduledController, env: AlertEnv): Promise<void> {
    const now = new Date(controller.scheduledTime);
    let summary: BackupSummary;
    try {
      summary = await runBackup(env, now);
    } catch (caught) {
      // A BackupRefused (wrong or shared bucket) throws before anything is written; any other error may leave a partial run.
      // Both show as failed in Cron history.
      await reportRun(env, { thrown: caught }, now);
      throw caught;
    }
    console.log('cmail backup run', summary);
    // Best-effort: records the status file and sends an alert mail if one is due. It cannot change the result below.
    await reportRun(env, { summary }, now);
    if (summary.copyFailures > 0 || summary.databaseError || summary.paused) {
      // Throwing marks the run as failed, so it shows in Cron history; the next run retries.
      throw new Error(`Stanchion backup: ${summary.copyFailures} copy failures, database ${summary.databaseError ?? 'ok'}, ${summary.paused ? `paused (${summary.paused})` : 'not paused'}`);
    }
  },
};
