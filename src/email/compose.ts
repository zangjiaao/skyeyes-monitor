import { calendarKey, formatInZone, utcOffsetLabel } from "../domain/time";

export interface DigestCountry {
  name: string;
  added: number;
  bySource: Record<string, number>;
}

export interface DigestInput {
  incomplete: boolean;
  reportWindowX?: boolean;
  windowStart: string;
  windowEnd: string;
  timeZone: string;
  countries: DigestCountry[];
  failedBatches: number;
  downloadUrl: string | null;
  attached: boolean;
  /** 附件放不进邮件，且不能附上会带上其他分组的下载链接。 */
  attachmentOmitted?: boolean;
  /** 同一轮有多封邮件时，用来区分这封信包含哪些分组。 */
  scopeLabel?: string;
  notes: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const SOURCE_LABEL: Record<string, string> = {
  x: "X",
  google_news: "Google News",
  gdelt: "GDELT",
};

const SOURCE_SUMMARY_LIMIT = 80;

function sourceSuffix(bySource: Record<string, number>): string {
  const parts = Object.entries(bySource)
    .map(([source, count]) => `${SOURCE_LABEL[source] ?? source} ${count}`)
    .join("，");
  if (!parts || parts.length > SOURCE_SUMMARY_LIMIT) return "";
  return `（${parts}）`;
}

export const MISSING_SITE_URL_LINE =
  "本轮新增未放入附件。请打开配置页，填写「站点地址」并保存。文件仍在 R2。";

function excelLine(input: DigestInput): string {
  const total = input.countries.reduce((sum, country) => sum + country.added, 0);
  if (total === 0) return input.reportWindowX ? "本轮窗口内没有可投递记录，因此没有附件。" : "本轮时间窗口内没有新增，因此没有附件。";
  const label = input.reportWindowX ? "本轮记录" : "本轮新增";
  if (input.attached) return `${label}在附件 Excel 里。`;
  if (input.downloadUrl) return `${label}请下载: ${input.downloadUrl}`;
  if (input.attachmentOmitted) return `${label}超过邮件附件上限，未附上文件。请到管理后台的数据页按分组查看。`;
  return MISSING_SITE_URL_LINE.replace("本轮新增", label);
}

function formatWindowInstant(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return formatInZone(date, timeZone);
}

export function buildDigest(input: DigestInput): { subject: string; text: string; html: string } {
  const total = input.countries.reduce((sum, country) => sum + country.added, 0);
  const end = new Date(input.windowEnd);
  const day = Number.isNaN(end.getTime()) ? input.windowEnd.slice(0, 10) : calendarKey(end, input.timeZone);
  const zoneLabel = Number.isNaN(end.getTime())
    ? input.timeZone
    : `${input.timeZone}, ${utcOffsetLabel(end, input.timeZone)}`;
  const base = input.incomplete
    ? `SkyEyes 每日监测 ${day}（部分批次未完成）`
    : `SkyEyes 每日监测 ${day}`;
  const subject = input.scopeLabel ? `${base} · ${input.scopeLabel}` : base;
  const lines = [
    `SkyEyes 每日监测`,
    `时区: ${input.timeZone}`,
    `窗口: ${formatWindowInstant(input.windowStart, input.timeZone)} 至 ${formatWindowInstant(input.windowEnd, input.timeZone)}（${zoneLabel}）`,
    `窗口内实际发布且通过过滤: ${total}`,
    "",
    ...input.countries.map((country) => `- ${country.name}: ${input.reportWindowX ? "共" : "新增"} ${country.added}${sourceSuffix(country.bySource)}`),
    "",
    `失败批次: ${input.failedBatches}`,
    input.incomplete ? "本轮仍有批次未完成，已发送目前收集到的内容。" : "本轮批次已全部结束。",
    ...(input.reportWindowX ? ["X 包含窗口内提前采集的记录，其他来源只计本轮新增。"] : []),
    excelLine(input),
  ];
  if (input.notes) lines.push("", input.notes);
  const text = lines.join("\n");
  const html = `<div style="font-family:sans-serif;line-height:1.5">${lines
    .map((line) => `<p>${escapeHtml(line) || "&nbsp;"}</p>`)
    .join("")}</div>`;
  return { subject, text, html };
}
