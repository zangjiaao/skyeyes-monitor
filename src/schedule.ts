import { loadSettings } from "./config/settings";
import { decideSchedule, rollingWindow } from "./domain/time";
import { log, logError } from "./log";
import { STUCK_BATCH_GRACE_MS } from "./pipeline/queue-batch";
import { runDueCollectJobs } from "./jobs/collect";
import { ActiveRunError, finalizeOverdue, requeueStuckBatches, startRun } from "./pipeline/run";
import { pruneExpiredData } from "./records/retention";

export async function handleScheduled(env: Env, scheduledTime: number): Promise<void> {
  const now = new Date(scheduledTime);
  const settings = await loadSettings(env.DB);
  const decision = decideSchedule(now, {
    timeZone: settings.timeZone,
    scheduleHour: settings.scheduleHour,
    windowHours: settings.windowHours,
  });
  await finalizeOverdue(env, now, { yieldToNextRun: decision.due });
  try {
    await requeueStuckBatches(env, { now, minAgeMs: STUCK_BATCH_GRACE_MS });
  } catch (error) {
    logError("requeue stuck batches failed", error);
  }
  console.log(JSON.stringify({
    message: "hourly cron",
    due: decision.due,
    slotKey: decision.slotKey,
    scheduleHour: settings.scheduleHour,
    timeZone: settings.timeZone,
  }));
  let scheduleError: unknown = null;
  if (decision.due) {
    try {
      await startRun(env, {
        trigger: "schedule",
        now,
        slotKey: decision.slotKey,
        windowStart: decision.start,
        windowEnd: decision.end,
      });
    } catch (error) {
      if (error instanceof ActiveRunError) {
        log("schedule skipped because a run is active", { activeRunId: error.activeRunId, slotKey: decision.slotKey });
      } else {
        logError("scheduled run failed", error, { slotKey: decision.slotKey });
        scheduleError = error;
      }
    }
  }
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
  if (scheduleError) throw scheduleError;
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
  const window = rollingWindow(now, settings.windowHours);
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
