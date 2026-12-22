import { useEffect, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { Section } from "@astryxdesign/core/Section";
import { Selector } from "@astryxdesign/core/Selector";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Table, pixel, proportional } from "@astryxdesign/core/Table";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { api } from "../api";

interface Recipient extends Record<string, unknown> {
  id: string;
  email: string;
  enabled: number;
}

type SettingsTab = "sources" | "filtering" | "email" | "maintenance";

export function SettingsPage() {
  const [tab, setTab] = useState<SettingsTab>("sources");
  const [values, setValues] = useState<Record<string, string>>({});
  const [savedValues, setSavedValues] = useState<Record<string, string>>({});
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [email, setEmail] = useState("");
  const [saving, setSaving] = useState(false);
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
      setSavedValues(settings.settings);
      setRecipients(people.recipients);
    });
  }

  useEffect(() => {
    load().catch((reason: Error) => setError(reason.message));
  }, []);

  function flag(key: string): boolean {
    return values[key] === "1" || values[key] === "true";
  }

  function setField(key: string, value: string) {
    setValues((prev) => ({ ...prev, [key]: value }));
  }

  function setFlag(key: string, checked: boolean) {
    setValues((prev) => ({ ...prev, [key]: checked ? "1" : "0" }));
  }

  const dirty = Object.keys(values).some((key) => values[key] !== savedValues[key]);

  async function saveSettings() {
    setError("");
    setSaving(true);
    try {
      const result = await api<{ excel?: boolean; excelError?: string | null }>("/api/settings", {
        method: "PUT",
        body: JSON.stringify(values),
      });
      setSavedValues({ ...values });
      if (result.excelError) {
        setError(`已保存，但 Excel 未重写：${result.excelError}`);
        return;
      }
      setNotice(result.excel ? "已保存，并按新时区重新生成 Excel" : "配置已保存");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function runPrune() {
    setError("");
    setPruning(true);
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
  }

  const aiProvider = values.ai_provider || "deepseek";
  const xProvider = values.x_provider === "apify" ? "apify" : "twexapi";

  return (
    <VStack gap={4}>
      <HStack justify="between" align="center" wrap="wrap" gap={3}>
        <VStack gap={1}>
          <Heading level={1}>配置</Heading>
          <Text type="body" color="secondary">
            修改后立即生效，无需重新部署。定时与手动采集计划请在「采集任务」页管理。密钥不在页面显示。
          </Text>
        </VStack>
        <HStack gap={2} align="center">
          {dirty ? <Text type="supporting" color="secondary">有未保存的修改</Text> : null}
          {dirty ? (
            <Button
              label="还原"
              variant="ghost"
              isDisabled={saving}
              onClick={() => setValues({ ...savedValues })}
            />
          ) : null}
          <Button
            label="保存配置"
            variant="primary"
            isLoading={saving}
            onClick={() => { void saveSettings(); }}
          />
        </HStack>
      </HStack>

      {error ? <Banner status="error" title="操作失败" description={error} isDismissable onDismiss={() => setError("")} /> : null}
      {testError ? <Banner status="error" title="测试邮件失败" description={testError} isDismissable onDismiss={() => setTestError("")} /> : null}
      {notice ? <Banner status="success" title={notice} isDismissable onDismiss={() => setNotice("")} /> : null}

      <TabList
        value={tab}
        onChange={(next) => setTab(next as SettingsTab)}
        hasDivider
        role="tablist"
      >
        <Tab value="sources" label="采集与来源" />
        <Tab value="filtering" label="筛选与 AI" />
        <Tab value="email" label="邮件与收件人" />
        <Tab value="maintenance" label="数据与高级" />
      </TabList>

      {tab === "sources" ? (
        <VStack gap={4}>
          <Section padding={4}>
            <VStack gap={3}>
              <Heading level={2}>数据来源</Heading>
              <HStack gap={4} wrap="wrap">
                <CheckboxInput label="启用 X" value={flag("x_enabled")} onChange={(checked) => setFlag("x_enabled", checked)} />
                <CheckboxInput label="启用 Google News" value={flag("google_news_enabled")} onChange={(checked) => setFlag("google_news_enabled", checked)} />
                <CheckboxInput label="启用 GDELT" value={flag("gdelt_enabled")} onChange={(checked) => setFlag("gdelt_enabled", checked)} />
              </HStack>
              {flag("x_enabled") ? (
                <VStack gap={3}>
                  <Selector
                    label="X 接口供应商"
                    value={xProvider}
                    onChange={(value) => setField("x_provider", value)}
                    options={[
                      { value: "apify", label: "Apify（推荐，稳定且支持按条计费）" },
                      { value: "twexapi", label: "TwexAPI" },
                    ]}
                  />
                  {xProvider === "apify" ? (
                    <VStack gap={3}>
                      <Selector
                        label="Apify Actor"
                        value={values.apify_actor || "danek/twitter-scraper"}
                        onChange={(value) => setField("apify_actor", value)}
                        options={[
                          { value: "danek/twitter-scraper", label: "danek/twitter-scraper（推荐：$0.0003/条，无按次费）" },
                          { value: "apidojo/twitter-scraper-lite", label: "apidojo/twitter-scraper-lite（$0.016/次 + 按条）" },
                        ]}
                      />
                      <TextInput
                        label="单次检索最大条数"
                        value={values.apify_max_posts ?? "50"}
                        onChange={(value) => setField("apify_max_posts", value)}
                        description="范围 5–200，默认 50。用于控制单条热门词的拉取上限和费用。"
                      />
                    </VStack>
                  ) : (
                    <TextInput
                      label="TwexAPI 每秒请求数"
                      value={values.x_qps ?? ""}
                      onChange={(value) => setField("x_qps", value)}
                      description="试用账号保持 0.1（每 10 秒 1 次）；付费套餐可按限额调高（最高 20）。"
                    />
                  )}
                  <CheckboxInput
                    label="X 增量检索"
                    value={flag("x_incremental")}
                    onChange={(checked) => setFlag("x_incremental", checked)}
                    description="已完整覆盖的时段保留 30 分钟重叠，避免重复抓取。"
                  />
                  <CheckboxInput
                    label="X 组合检索（OR 合并词条）"
                    value={flag("x_group_search")}
                    onChange={(checked) => setFlag("x_group_search", checked)}
                    description="将多个词条合并成一条 OR 查询，大幅减少请求次数与耗时；Apify 场景强烈建议开启。"
                  />
                </VStack>
              ) : null}
              {flag("google_news_enabled") ? (
                <TextInput
                  label="Google News 版本"
                  value={values.google_news_editions ?? ""}
                  onChange={(value) => setField("google_news_editions", value)}
                  description="逗号分隔，默认 en-US,zh-CN，可添加 en-PK、ar、ar-EG。每个版本单独查询。"
                />
              ) : null}
            </VStack>
          </Section>
          <Section padding={4}>
            <VStack gap={3}>
              <Heading level={2}>基础设置</Heading>
              <TextInput
                label="系统时区"
                value={values.timezone ?? ""}
                onChange={(value) => setField("timezone", value)}
                description="用于定时任务整点判定、数据列表时间与日报窗口，例如 Asia/Shanghai。"
              />
            </VStack>
          </Section>
        </VStack>
      ) : null}

      {tab === "filtering" ? (
        <VStack gap={4}>
          <Section padding={4}>
            <VStack gap={3}>
              <Heading level={2}>AI 解读与翻译</Heading>
              <HStack gap={4} wrap="wrap">
                <CheckboxInput label="翻译成中文" value={flag("translation_enabled")} onChange={(checked) => setFlag("translation_enabled", checked)} />
                <CheckboxInput label="相关度评分" value={flag("relevance_enabled")} onChange={(checked) => setFlag("relevance_enabled", checked)} />
                <CheckboxInput label="启用 AI 解读" value={flag("ai_enabled")} onChange={(checked) => setFlag("ai_enabled", checked)} />
                <CheckboxInput label="低相关度不入库" value={flag("drop_low_relevance")} onChange={(checked) => setFlag("drop_low_relevance", checked)} />
              </HStack>
              <Selector
                label="解读服务"
                value={aiProvider}
                onChange={(value) => setField("ai_provider", value)}
                options={[
                  { value: "deepseek", label: "DeepSeek" },
                  { value: "workers", label: "Workers AI" },
                ]}
              />
              {aiProvider === "deepseek" ? (
                <TextInput
                  label="DeepSeek 模型名"
                  value={values.ai_model ?? ""}
                  onChange={(value) => setField("ai_model", value)}
                  description="默认 deepseek-chat。"
                />
              ) : null}
              {flag("relevance_enabled") ? (
                <TextInput
                  label="相关度阈值（0–100）"
                  value={values.relevance_threshold ?? ""}
                  onChange={(value) => setField("relevance_threshold", value)}
                  description="低于此分数不进入日报和 Excel；填 0 表示不因分数排除。开启「低相关度不入库」后会直接丢弃。"
                />
              ) : null}
            </VStack>
          </Section>

          <Section padding={4}>
            <VStack gap={3}>
              <Heading level={2}>内容过滤规则</Heading>
              <HStack gap={4} wrap="wrap">
                <CheckboxInput label="排除转推" value={flag("exclude_retweets")} onChange={(checked) => setFlag("exclude_retweets", checked)} />
                <CheckboxInput label="排除广告" value={flag("exclude_ads")} onChange={(checked) => setFlag("exclude_ads", checked)} />
              </HStack>
              <TextInput
                label="排除词"
                value={values.exclude_words ?? ""}
                onChange={(value) => setField("exclude_words", value)}
                description="正文命中任意排除词时直接丢弃，逗号或换行分隔。"
              />
              <TextInput
                label="屏蔽账号或域名"
                value={values.blocked_accounts ?? ""}
                onChange={(value) => setField("blocked_accounts", value)}
                description="来自这些账号或站点的内容直接丢弃，逗号分隔。"
              />
              <Collapsible
                defaultIsOpen={false}
                chevronPosition="start"
                trigger="更多过滤门槛（正文长度、X 粉丝数与账号天数）"
              >
                <VStack gap={3} paddingBlockStart={2}>
                  <TextInput
                    label="最短正文长度"
                    value={values.min_text_length ?? ""}
                    onChange={(value) => setField("min_text_length", value)}
                    description="短于此字数直接丢弃，0 表示不限制。"
                  />
                  <TextInput
                    label="X 最少粉丝数"
                    value={values.min_followers ?? ""}
                    onChange={(value) => setField("min_followers", value)}
                    description="0 表示不限制；接口未返回粉丝数时不因此排除。"
                  />
                  <TextInput
                    label="X 最少账号天数"
                    value={values.min_account_age_days ?? ""}
                    onChange={(value) => setField("min_account_age_days", value)}
                    description="0 表示不限制；接口未返回注册时间时不因此排除。"
                  />
                </VStack>
              </Collapsible>
            </VStack>
          </Section>
        </VStack>
      ) : null}

      {tab === "email" ? (
        <VStack gap={4}>
          <Section padding={4}>
            <VStack gap={3}>
              <HStack justify="between" align="center" wrap="wrap" gap={2}>
                <Heading level={2}>每日日报发信</Heading>
                <Button
                  label="发送测试邮件"
                  variant="secondary"
                  onClick={() => {
                    setTestError("");
                    setTestTo("");
                    setTestOpen(true);
                  }}
                />
              </HStack>
              <CheckboxInput
                label="发送每日邮件"
                value={flag("email_enabled")}
                onChange={(checked) => setFlag("email_enabled", checked)}
                description="每日邮件总开关；关闭后所有分组都不会发信（仍正常采集）。"
              />
              <Selector
                label="邮件服务"
                value={values.email_provider || "resend"}
                onChange={(value) => setField("email_provider", value)}
                options={[
                  { value: "resend", label: "Resend" },
                  { value: "cloudflare", label: "Cloudflare Email Service" },
                ]}
              />
              <TextInput
                label="发件人邮箱"
                value={values.email_from ?? ""}
                onChange={(value) => setField("email_from", value)}
              />
              <TextInput
                label="发件人名称"
                value={values.email_from_name ?? ""}
                onChange={(value) => setField("email_from_name", value)}
              />
              <TextInput
                label="站点地址"
                value={values.app_base_url ?? ""}
                onChange={(value) => setField("app_base_url", value)}
                description="用于在日报邮件里生成 Excel 下载链接，例如 https://monitor.example.com。"
              />
            </VStack>
          </Section>

          <Section padding={4}>
            <VStack gap={3}>
              <VStack gap={1}>
                <Heading level={2}>收件人地址簿</Heading>
                <Text type="supporting" color="secondary">
                  每个分组在「监测目标」页单独勾选要发给哪些收件人；新增地址不会自动加入已有分组。
                </Text>
              </VStack>
              <HStack gap={2} align="end">
                <TextInput label="新增邮箱" type="email" value={email} onChange={setEmail} />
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
                  { key: "email", header: "邮箱", width: proportional(3, { minWidth: 220 }) },
                  { key: "enabled", header: "启用", width: pixel(72), renderCell: (row) => (row.enabled ? "是" : "否") },
                  {
                    key: "actions",
                    header: "操作",
                    width: pixel(148),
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
            </VStack>
          </Section>
        </VStack>
      ) : null}

      {tab === "maintenance" ? (
        <VStack gap={4}>
          <Section padding={4}>
            <VStack gap={3}>
              <HStack justify="between" align="center" wrap="wrap" gap={2}>
                <VStack gap={1}>
                  <Heading level={2}>数据保留与自动清理</Heading>
                  <Text type="supporting" color="secondary">
                    系统每小时自动分批物理清理过期数据，避免 D1 膨胀。填 0 表示关闭对应项的自动清理；每日 Excel 仍保留在 R2 和邮件中。
                  </Text>
                </VStack>
                <Button
                  label="立即清理过期数据"
                  variant="secondary"
                  isLoading={pruning}
                  onClick={() => { void runPrune(); }}
                />
              </HStack>
              <TextInput
                label="有效记录保留天数"
                value={values.record_retention_days ?? ""}
                onChange={(value) => setField("record_retention_days", value)}
                description="默认 3 天，用于「今日/昨日」视图和失败重发。"
              />
              <TextInput
                label="噪音与已删记录保留天数"
                value={values.noise_retention_days ?? ""}
                onChange={(value) => setField("noise_retention_days", value)}
                description="默认 1 天，含低相关度、时间不明、垃圾及人工软删除记录。"
              />
              <TextInput
                label="采集调试事件保留天数"
                value={values.event_retention_days ?? ""}
                onChange={(value) => setField("event_retention_days", value)}
                description="默认 2 天，仅清理高频的 run_events 明细，不影响运行摘要。"
              />
              <TextInput
                label="运行摘要与发信日志保留天数"
                value={values.log_retention_days ?? ""}
                onChange={(value) => setField("log_retention_days", value)}
                description="默认 30 天，含 runs、batches、api_usage、rate_events 与 email_log。"
              />
            </VStack>
          </Section>

          <Section padding={4}>
            <Collapsible
              defaultIsOpen={false}
              chevronPosition="start"
              trigger="高级运行与底层参数（一般无需修改）"
            >
              <VStack gap={3} paddingBlockStart={3}>
                <TextInput
                  label="X 翻页上限"
                  value={values.x_max_pages ?? ""}
                  onChange={(value) => setField("x_max_pages", value)}
                  description="范围 1–10，默认 5。组合查询触顶时拆为单词条继续检索，可能多耗积分。"
                />
                <TextInput
                  label="并发来源链数"
                  value={values.queue_concurrency ?? ""}
                  onChange={(value) => setField("queue_concurrency", value)}
                  description="范围 1–8，默认 4。"
                />
                <TextInput
                  label="单次子请求预算"
                  value={values.subrequest_budget ?? ""}
                  onChange={(value) => setField("subrequest_budget", value)}
                  description="范围 6–45，默认 40。免费版单次调用上限 50 次外部请求，用尽后自动接续。"
                />
                <TextInput
                  label="无进展超时分钟"
                  value={values.finalize_deadline_minutes ?? ""}
                  onChange={(value) => setField("finalize_deadline_minutes", value)}
                  description="范围 15–180，默认 60。采集有进展会自动顺延。"
                />
                <TextInput
                  label="Google News 最小间隔秒数"
                  value={values.google_news_min_interval_sec ?? ""}
                  onChange={(value) => setField("google_news_min_interval_sec", value)}
                  description="范围 0–60，默认 1，0 表示不限速。"
                />
                <TextInput
                  label="GDELT 最小间隔秒数"
                  value={values.gdelt_min_interval_sec ?? ""}
                  onChange={(value) => setField("gdelt_min_interval_sec", value)}
                  description="范围 1–300，默认 6。"
                />
                <TextInput
                  label="翻译备用模型（Workers AI）"
                  value={values.translation_fallback_model ?? ""}
                  onChange={(value) => setField("translation_fallback_model", value)}
                  description="DeepSeek 与 m2m100 未译成中文时使用，默认 @cf/zai-org/glm-4.7-flash。"
                />
                <TextInput
                  label="默认源语言代码"
                  value={values.translation_source_lang ?? ""}
                  onChange={(value) => setField("translation_source_lang", value)}
                  description="拉丁文字未标明语种时的回退语言，默认 en。"
                />
                <TextInput
                  label="翻译目标语言代码"
                  value={values.translation_target_lang ?? ""}
                  onChange={(value) => setField("translation_target_lang", value)}
                  description="默认 zh。"
                />
                <TextInput
                  label="管理员邮箱白名单"
                  value={values.allowed_admin_emails ?? ""}
                  onChange={(value) => setField("allowed_admin_emails", value)}
                  description="逗号分隔；留空则接受所有通过 Cloudflare Access 的用户。"
                />
                <TextInput
                  label="R2 汇总 Excel 文件名"
                  value={values.excel_key ?? ""}
                  onChange={(value) => setField("excel_key", value)}
                  description="默认 skyeyes.xlsx。"
                />
              </VStack>
            </Collapsible>
          </Section>
        </VStack>
      ) : null}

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
            使用已保存的发件人、邮件服务和站点地址。每日邮件总开关不影响测试信；收件人留空则发给全部已启用地址。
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
