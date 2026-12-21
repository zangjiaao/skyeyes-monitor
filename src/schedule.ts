import { loadSettings } from "./config/settings";
import { getZonedParts, rollingWindow } from "./domain/time";
import { log, logError } from "./log";
import { STUCK_BATCH_GRACE_MS } from "./pipeline/queue-batch";
import { hasDueCollectJobs, loadScheduleOverview, runDueCollectJobs } from "./jobs/collect";
import { finalizeOverdue, requeueStuckBatches, startRun } from "./pipeline/run";
import { pruneExpiredData } from "./records/retention";

export async function handleScheduled(env: Env, scheduledTime: number): Promise<void> {
  const now = new Date(scheduledTime);
  const settings = await loadSettings(env.DB);
  const due = await hasDueCollectJobs(env.DB, settings.timeZone, now);
  await finalizeOverdue(env, now, { yieldToNextRun: due });
  try {
    await requeueStuckBatches(env, { now, minAgeMs: STUCK_BATCH_GRACE_MS });
  } catch (error) {
    logError("requeue stuck batches failed", error);
  }
  const zoned = getZonedParts(now, settings.timeZone);
  console.log(JSON.stringify({
    message: "hourly cron",
    due,
    hour: zoned.hour,
    timeZone: settings.timeZone,
  }));
  try {
    await runDueCollectJobs(env, now);
  } catch (error) {
    logError("collect jobs failed", error);
  }
  try {
    const pruned = await pruneExpiredData(env.DB, settings, { now });
    const total = pruned.noiseRecords + pruned.expiredRecords + pruned.runs
      + pruned.batches + pruned.runEvents + pruned.apiUsage + pruned.rateEvents + pruned.emailLog;
    if (total > 0) {
      log("expired data pruned", { ...pruned });
    }
  } catch (error) {
    logError("prune expired data failed", error);
  }
}

export async function startManualRun(env: Env, now = new Date(), options: { confirm?: boolean; countryIds?: string[] } = {}): Promise<{
  runId: string;
  batches: number;
  enqueued: number;
  warning: string | null;
}> {
  try {
    if (options.countryIds === undefined) await requeueStuckBatches(env, { now, minAgeMs: STUCK_BATCH_GRACE_MS });
  } catch (error) {
    logError("requeue stuck batches failed", error);
  }
  const settings = await loadSettings(env.DB);
  const schedule = await loadScheduleOverview(env.DB, settings, now);
  const window = rollingWindow(now, schedule.windowHours);
  const started = await startRun(env, {
    trigger: "manual",
    now,
    slotKey: "",
    windowStart: window.start,
    windowEnd: window.end,
    confirm: options.confirm,
    countryIds: options.countryIds,
  });
  return {
    runId: started.runId,
    batches: started.batches,
    enqueued: started.enqueued,
    warning: started.warning,
  };
}
