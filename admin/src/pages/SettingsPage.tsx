import { useEffect, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Heading, Text } from "@astryxdesign/core/Text";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Selector } from "@astryxdesign/core/Selector";
import { Table } from "@astryxdesign/core/Table";
import { TextInput } from "@astryxdesign/core/TextInput";
import { api } from "../api";

interface Recipient extends Record<string, unknown> {
  id: string;
  email: string;
  enabled: number;
}

const FIELDS = [
  ["schedule_hour", "每天运行小时（配置时区的整点）"],
  ["window_hours", "采集窗口小时数"],
  ["batch_size", "保留项。一次运行按来源各发一条采集链，不再用这个数字拆队列消息"],
  ["timezone", "时区"],
  ["email_from", "发件人邮箱"],
  ["email_from_name", "发件人名称"],
  ["app_base_url", "站点地址（邮件里的下载链接）"],
  ["allowed_admin_emails", "管理员邮箱，逗号分隔；留空则接受任何通过 Access 的用户"],
  ["ai_model", "DeepSeek 模型名"],
  ["translation_source_lang", "拉丁文字未标明语种时的源语言代码"],
  ["translation_target_lang", "翻译目标语言代码"],
  ["translation_fallback_model", "翻译备用对话模型（Workers AI）。DeepSeek 和 m2m100 都没有译成中文时使用。默认 @cf/zai-org/glm-4.7-flash。不要填写已停用的 @cf/google/gemma-3-12b-it"],
  ["finalize_deadline_minutes", "无进展保险分钟。采集还在进行时会顺延；到了下一次定时运行才强制收尾"],
  ["x_max_pages", "X 翻页上限。组合达到上限仍有下页时，拆为单词条各自检索，可能额外消耗积分"],
  ["x_qps", "TwexAPI 每秒请求数。试用账号使用 0.1（间隔 10 秒），其他账号按套餐限额调整"],
  ["queue_concurrency", "同时进行的来源链数，1 到 8。一次运行最多三条，默认 4 可以一起跑。超过上限的链会等 30 秒再继续"],
  ["gdelt_min_interval_sec", "GDELT 最小间隔秒数，默认 6。同一条来源链按这个间隔在调用里等待"],
  ["google_news_min_interval_sec", "Google News 最小间隔秒数，默认 1。0 表示不额外限速。同一条来源链在调用里等待"],
  ["subrequest_budget", "单次子请求预算，默认 40，范围 6–45。免费版每次调用最多 50 次外部子请求，用尽后这条来源链会暂停并稍后继续"],
  ["excel_key", "R2 中的 Excel 文件名"],
  ["min_text_length", "最短正文长度，0 表示不限制"],
  ["min_followers", "X 最少粉丝数，0 表示不限制；没有粉丝数时不因此排除"],
  ["min_account_age_days", "X 最少账号天数，0 表示不限制；没有注册时间时不因此排除"],
  ["relevance_threshold", "相关度阈值 0–100，低于此分数不进 Excel/邮件，0 表示不因分数排除"],
  ["exclude_words", "排除词，逗号或换行分隔"],
  ["blocked_accounts", "屏蔽账号或站点域名，逗号分隔"],
  ["record_retention_days", "有效记录保留天数（默认 3，0 表示不自动清理；每轮 Excel 仍保留在 R2 和邮件）"],
  ["noise_retention_days", "低相关度、时间不明与已删记录保留天数（默认 1，0 表示不单独提前清理）"],
  ["event_retention_days", "采集调试事件（run_events）保留天数（默认 2，0 表示随运行记录一起清理）"],
  ["log_retention_days", "运行摘要、批次、用量与发信记录保留天数（默认 30，0 表示不自动清理）"],
] as const;

export function SettingsPage() {
  const [values, setValues] = useState<Record<string, string>>({});
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [testOpen, setTestOpen] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState("");
  const [pruning, setPruning] = useState(false);

  function load() {
    return Promise.all([
      api<{ settings: Record<string, string> }>("/api/settings"),
      api<{ recipients: Recipient[] }>("/api/recipients"),
    ]).then(([settings, people]) => {
      setValues(settings.settings);
      setRecipients(people.recipients);
    });
  }

  useEffect(() => {
    load().catch((reason: Error) => setError(reason.message));
  }, []);

  function flag(key: string): boolean {
    return values[key] === "1" || values[key] === "true";
  }

  return (
    <VStack gap={4}>
      <VStack gap={1}>
        <Heading level={1}>配置</Heading>
        <Text type="body" color="secondary">
          修改后立即生效，不需要重新部署。Cron 每小时触发一次，到达这里设定的小时会采集全部启用分组。要按分组另定时，或随时开跑一次，用采集任务。密钥不会在这里显示。
        </Text>
      </VStack>
      {error ? <Banner status="error" title="保存失败" description={error} /> : null}
      {testError ? <Banner status="error" title="测试邮件失败" description={testError} isDismissable onDismiss={() => setTestError("")} /> : null}
      {notice ? <Banner status="success" title={notice} isDismissable onDismiss={() => setNotice("")} /> : null}
      <HStack gap={3}>
        <CheckboxInput label="启用 X（TwexAPI）" value={flag("x_enabled")} onChange={(checked) => setValues({ ...values, x_enabled: checked ? "1" : "0" })} />
        <CheckboxInput label="启用 Google News" value={flag("google_news_enabled")} onChange={(checked) => setValues({ ...values, google_news_enabled: checked ? "1" : "0" })} />
        <CheckboxInput label="启用 GDELT" value={flag("gdelt_enabled")} onChange={(checked) => setValues({ ...values, gdelt_enabled: checked ? "1" : "0" })} />
      </HStack>
      <CheckboxInput label="X 增量检索（完整覆盖的时段保留 30 分钟重叠，关闭后按指定窗口重查）" value={flag("x_incremental")} onChange={(checked) => setValues({ ...values, x_incremental: checked ? "1" : "0" })} />
      <CheckboxInput label="试用 X 组合检索（连续短语最多 5 条，共现最多 3 条，结果可能与逐词检索有差异）" value={flag("x_group_search")} onChange={(checked) => setValues({ ...values, x_group_search: checked ? "1" : "0" })} />
      <TextInput
        label="Google News 版本"
        value={values.google_news_editions ?? ""}
        onChange={(value) => setValues({ ...values, google_news_editions: value })}
        description="逗号或换行分隔。默认 en-US,zh-CN。可加 en-PK、ar、ar-EG。每个版本单独查询，不写参数并不是全部语言。"
      />
      <HStack gap={3}>
        <CheckboxInput label="翻译成中文" value={flag("translation_enabled")} onChange={(checked) => setValues({ ...values, translation_enabled: checked ? "1" : "0" })} />
        <CheckboxInput label="相关度评分" value={flag("relevance_enabled")} onChange={(checked) => setValues({ ...values, relevance_enabled: checked ? "1" : "0" })} />
        <CheckboxInput label="启用 AI 解读" value={flag("ai_enabled")} onChange={(checked) => setValues({ ...values, ai_enabled: checked ? "1" : "0" })} />
        <CheckboxInput label="发送每日邮件" value={flag("email_enabled")} onChange={(checked) => setValues({ ...values, email_enabled: checked ? "1" : "0" })} />
        <CheckboxInput label="排除转推" value={flag("exclude_retweets")} onChange={(checked) => setValues({ ...values, exclude_retweets: checked ? "1" : "0" })} />
        <CheckboxInput label="排除广告" value={flag("exclude_ads")} onChange={(checked) => setValues({ ...values, exclude_ads: checked ? "1" : "0" })} />
        <CheckboxInput label="低相关度不入库" value={flag("drop_low_relevance")} onChange={(checked) => setValues({ ...values, drop_low_relevance: checked ? "1" : "0" })} />
      </HStack>
      <Selector
        label="解读服务"
        value={values.ai_provider || "deepseek"}
        onChange={(value) => setValues({ ...values, ai_provider: value })}
        options={[
          { value: "deepseek", label: "DeepSeek" },
          { value: "workers", label: "Workers AI" },
        ]}
      />
      <Selector
        label="邮件服务"
        value={values.email_provider || "resend"}
        onChange={(value) => setValues({ ...values, email_provider: value })}
        options={[
          { value: "resend", label: "Resend" },
          { value: "cloudflare", label: "Cloudflare Email Service" },
        ]}
      />
      {FIELDS.map(([key, label]) => (
        <TextInput
          key={key}
          label={label}
          value={values[key] ?? ""}
          onChange={(value) => setValues({ ...values, [key]: value })}
        />
      ))}
      <HStack gap={2}>
        <Button
          label="保存配置"
          variant="primary"
          onClick={() => {
            setError("");
            api<{ excel?: boolean; excelError?: string | null }>("/api/settings", { method: "PUT", body: JSON.stringify(values) })
              .then((result) => {
                if (result.excelError) {
                  setError(`已保存，但 Excel 未重写：${result.excelError}`);
                  return;
                }
                setNotice(result.excel ? "已保存，并按新时区重新生成 Excel" : "已保存");
              })
              .catch((reason: Error) => setError(reason.message));
          }}
        />
        <Button
          label="立即清理过期数据"
          variant="secondary"
          isLoading={pruning}
          onClick={() => {
            setError("");
            setPruning(true);
            void (async () => {
              let noise = 0;
              let expired = 0;
              let logs = 0;
              let hasMore = false;
              try {
                for (let round = 0; round < 20; round += 1) {
                  const res = await api<{
                    noiseRecords: number;
                    expiredRecords: number;
                    runs: number;
                    batches: number;
                    runEvents: number;
                    apiUsage: number;
                    rateEvents: number;
                    emailLog: number;
                    hasMore: boolean;
                  }>("/api/maintenance/prune", { method: "POST" });
                  noise += res.noiseRecords;
                  expired += res.expiredRecords;
                  logs += res.runs + res.batches + res.runEvents + res.apiUsage + res.rateEvents + res.emailLog;
                  hasMore = res.hasMore;
                  if (!res.hasMore) break;
                }
                const total = noise + expired + logs;
                if (total === 0) {
                  setNotice("当前没有超过已保存保留天数的过期数据");
                } else {
                  const suffix = hasMore ? "（仍有剩余，可再次点击或等待每小时自动清理）" : "";
                  setNotice(`已物理清理 ${noise + expired} 条过期记录（噪音 ${noise}、超期 ${expired}）和 ${logs} 条历史日志${suffix}`);
                }
              } catch (reason) {
                setError(reason instanceof Error ? reason.message : "清理失败");
              } finally {
                setPruning(false);
              }
            })();
          }}
        />
      </HStack>
      <Heading level={2}>收件人</Heading>
      <Text type="supporting" color="secondary">这里是收件人地址簿。每个分组在监测目标页选择是否发信、以及发给哪些地址。每个人只会收到勾选了自己的分组。不发送的分组仍会采集。新地址不会自动加入已有分组。每日邮件总开关关闭时，所有分组都不发信。测试邮件使用已保存的发件人和邮件服务。</Text>
      <Button label="发送测试邮件" variant="secondary" onClick={() => { setTestError(""); setTestTo(""); setTestOpen(true); }} />
      <HStack gap={2}>
        <TextInput label="邮箱" type="email" value={email} onChange={setEmail} />
        <Button
          label="添加"
          variant="secondary"
          onClick={() => {
            api("/api/recipients", { method: "POST", body: JSON.stringify({ email }) })
              .then(async () => {
                setEmail("");
                await load();
              })
              .catch((reason: Error) => setError(reason.message));
          }}
        />
      </HStack>
      <Table
        density="compact"
        idKey="id"
        data={recipients}
        columns={[
          { key: "email", header: "邮箱" },
          { key: "enabled", header: "启用", renderCell: (row) => (row.enabled ? "是" : "否") },
          {
            key: "actions",
            header: "操作",
            renderCell: (row) => (
              <HStack gap={1}>
                <Button
                  label={row.enabled ? "停用" : "启用"}
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    api(`/api/recipients/${row.id}`, {
                      method: "PATCH",
                      body: JSON.stringify({ enabled: !row.enabled }),
                    }).then(load).catch((reason: Error) => setError(reason.message));
                  }}
                />
                <Button
                  label="删除"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    api(`/api/recipients/${row.id}`, { method: "DELETE" })
                      .then(load)
                      .catch((reason: Error) => setError(reason.message));
                  }}
                />
              </HStack>
            ),
          },
        ]}
      />
      <Dialog
        isOpen={testOpen}
        purpose="form"
        width={440}
        onOpenChange={(open) => {
          if (!open && !testing) setTestOpen(false);
        }}
      >
        <VStack gap={3}>
          <DialogHeader
            title="发送测试邮件"
            onOpenChange={(open) => {
              if (!open && !testing) setTestOpen(false);
            }}
          />
          <Text type="body">
            使用已保存的发件人、邮件服务和站点地址。每日邮件开关不影响这封信。收件人留空则发给全部已启用的地址；也可以只填一个地址。
          </Text>
          {testError ? <Banner status="error" title="测试邮件失败" description={testError} /> : null}
          <TextInput
            label="单个收件人（可选）"
            type="email"
            value={testTo}
            onChange={setTestTo}
          />
          <HStack gap={2}>
            <Button
              label="发送"
              variant="primary"
              isLoading={testing}
              onClick={() => {
                setTesting(true);
                setTestError("");
                const body = testTo.trim() ? { to: testTo.trim() } : {};
                api<{ to: string[]; attached: boolean; excelError: string | null }>("/api/email/test", {
                  method: "POST",
                  body: JSON.stringify(body),
                }).then((result) => {
                  const who = result.to.join("、");
                  const attachment = result.attached
                    ? "已附上最近一次运行的新增 Excel。"
                    : result.excelError
                      ? `没有附上 Excel：${result.excelError}`
                      : "没有附上 Excel，正文里会说明原因。";
                  setNotice(`测试邮件已发给 ${who}。${attachment}`);
                  setTestOpen(false);
                  setTestTo("");
                }).catch((reason: Error) => {
                  setTestError(reason.message);
                }).finally(() => setTesting(false));
              }}
            />
            <Button
              label="取消"
              variant="secondary"
              isDisabled={testing}
              onClick={() => setTestOpen(false)}
            />
          </HStack>
        </VStack>
      </Dialog>
    </VStack>
  );
}
