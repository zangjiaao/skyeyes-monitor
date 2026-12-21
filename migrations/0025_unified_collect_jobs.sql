-- 将原有的全局每日定时采集迁移为 collect_jobs 中的标准定时任务，统一由采集任务页管理与调度。
INSERT OR IGNORE INTO collect_jobs (
  id, name, kind, enabled, schedule_hour, window_hours, country_ids, created_at, updated_at
)
SELECT
  'default-daily',
  '每日全量采集',
  'schedule',
  1,
  COALESCE(CAST((SELECT value FROM settings WHERE key = 'schedule_hour') AS INTEGER), 10),
  COALESCE(CAST((SELECT value FROM settings WHERE key = 'window_hours') AS INTEGER), 24),
  '[]',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM collect_jobs WHERE kind = 'schedule');
