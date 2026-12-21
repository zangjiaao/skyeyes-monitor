import { useEffect, useRef, useState } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Heading, Text } from "@astryxdesign/core/Text";
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from "@astryxdesign/core/Layout";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { Table, pixel, proportional } from "@astryxdesign/core/Table";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { api } from "../api";

interface Country {
  id: string;
  name: string;
  code: string;
  enabled: number;
  delivery: "email" | "none";
  recipient_ids: string[];
}

interface Recipient {
  id: string;
  email: string;
  enabled: number;
}

const DELIVERIES = [
  { value: "email", label: "邮件" },
  { value: "none", label: "不发送" },
];

interface Target extends Record<string, unknown> {
  id: string;
  country_id: string;
  kind: string;
  name: string;
  query: string;
  terms: string;
  exclude_terms: string;
  description: string;
  match_mode: "phrase" | "all_words" | "any_word" | "unfiltered";
  case_sensitive: number;
  enabled: number;
}

const KINDS = [
  { value: "person", label: "人物" },
  { value: "organization", label: "机构" },
  { value: "keyword", label: "关键词" },
  { value: "handle", label: "X 账号" },
];

const IMPORT_HELP = [
  ["目标ID", "留空则新建；填写导出的 ID 则覆盖该目标；删行不会删除数据库里的目标。"],
  ["分组代码", "必须是这里已经建好的分组代码。任意短且唯一，不必是 ISO 国家代码，例如 demo。旧表头「国家代码」和 country 仍可导入。"],
  ["类型", "person 人物、organization 机构、keyword 关键词、handle X 账号。也可以写中文。"],
  ["显示名", "日报里的名称。没有目标 ID 时，同一分组、类型、显示名的多行会合并。"],
  ["检索词", "必填。多条用 | 或单元格里的换行分开。账号不要带 @。带目标 ID 的行会按文件里的检索词整列覆盖。"],
  ["匹配方式", "phrase 连续短语；all_words 全部词同时出现；any_word 至少一个词；unfiltered 保留全部检索结果。多行任一命中即可。账号按作者匹配。"],
  ["排除词", "可选。规则与检索词相同，命中就丢掉整条。"],
  ["背景说明", "可选，最多 800 字。交给 DeepSeek 打相关度。背景为空时，分数主要看显示名和检索词。"],
  ["启用", "1 或 是 为启用，0 或 否 为停用。留空视为启用。"],
  ["英文短语区分大小写", "可选。1 或 是 时，更长的英文短语也区分大小写。缩写始终区分大小写。"],
];

const ACTION_LABEL = {
  create: "新建",
  update: "更新",
  unchanged: "无变化",
} as const;

interface ImportPreviewRow extends Record<string, unknown> {
  line: number;
  id: string;
  action: keyof typeof ACTION_LABEL;
  countryCode: string;
  kind: string;
  name: string;
  terms: string[];
  excludeTerms: string[];
  errors: string[];
  duplicateOf: number | null;
  matchMode?: "phrase" | "all_words" | "any_word" | "unfiltered";
}

function matchModeLabel(mode: string | undefined, empty = "连续短语"): string {
  if (mode === "all_words") return "全部词同时出现";
  if (mode === "any_word") return "至少一个词";
  if (mode === "unfiltered") return "保留全部检索结果";
  if (mode === "phrase") return "连续短语";
  return empty;
}

function termsHint(kind: string, matchMode: string): string {
  if (kind === "handle") return "一行一个账号，不要带 @。";
  if (matchMode === "all_words") return "一行一组词，组内用空格分隔，所有词都出现才命中。下一行可填另一组条件，例如 台湾 日本。";
  if (matchMode === "any_word") return "一行一组词，组内用空格分隔，出现其中一个词就入库。下一行是另一组条件。";
  if (matchMode === "unfiltered") return "一行一组检索词，仍按这些词去查。返回结果不再因为标题或摘要里缺少某个词而被丢掉。";
  return "一行一个连续短语。例如 BLA、Balochistan Liberation Army、俾路支解放军。";
}

interface ImportPreview {
  rows: ImportPreviewRow[];
  errorCount: number;
  duplicateCount: number;
}

export function TargetsPage() {
  const [countries, setCountries] = useState<Country[]>([]);
  const [targets, setTargets] = useState<Target[]>([]);
  const [countryId, setCountryId] = useState("");
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [groupOpen, setGroupOpen] = useState(false);
  const [editingCountryId, setEditingCountryId] = useState("");
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [delivery, setDelivery] = useState("email");
  const [recipientIds, setRecipientIds] = useState<string[]>([]);
  const [savingGroup, setSavingGroup] = useState(false);
  const [groupError, setGroupError] = useState("");
  const [targetOpen, setTargetOpen] = useState(false);
  const [targetName, setTargetName] = useState("");
  const [terms, setTerms] = useState("");
  const [excludeTerms, setExcludeTerms] = useState("");
  const [description, setDescription] = useState("");
  const [matchMode, setMatchMode] = useState("phrase");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [kind, setKind] = useState("keyword");
  const [editingId, setEditingId] = useState("");
  const [savingTarget, setSavingTarget] = useState(false);
  const [targetError, setTargetError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [importing, setImporting] = useState(false);
  const [exportCurrentCountry, setExportCurrentCountry] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  function resetTargetForm() {
    setEditingId("");
    setTargetName("");
    setTerms("");
    setExcludeTerms("");
    setDescription("");
    setCaseSensitive(false);
    setMatchMode("phrase");
    setKind("keyword");
    setTargetError("");
  }

  function openCreateGroup() {
    setEditingCountryId("");
    setName("");
    setCode("");
    setDelivery("email");
    setRecipientIds(recipients.filter((person) => person.enabled).map((person) => person.id));
    setGroupError("");
    setGroupOpen(true);
  }

  function openEditGroup(row: Country) {
    setEditingCountryId(row.id);
    setName(row.name);
    setCode(row.code);
    setDelivery(row.delivery === "none" ? "none" : "email");
    setRecipientIds(row.recipient_ids ?? []);
    setGroupError("");
    setGroupOpen(true);
  }

  function closeGroupDialog() {
    if (savingGroup) return;
    setGroupOpen(false);
    setGroupError("");
  }

  function openCreateTarget() {
    resetTargetForm();
    setTargetOpen(true);
  }

  function openEditTarget(row: Target) {
    setEditingId(row.id);
    setCountryId(row.country_id);
    setKind(row.kind);
    setTargetName(row.name);
    setTerms(row.terms || row.query);
    setExcludeTerms(row.exclude_terms || "");
    setDescription(row.description || "");
    setCaseSensitive(row.case_sensitive === 1);
    setMatchMode(row.match_mode ?? "phrase");
    setTargetError("");
    setTargetOpen(true);
  }

  function closeTargetDialog() {
    if (savingTarget) return;
    setTargetOpen(false);
    resetTargetForm();
  }

  function recipientOptions(people: Recipient[]) {
    return people.map((person) => ({
      value: person.id,
      label: person.enabled ? person.email : `${person.email}（已停用）`,
    }));
  }

  function deliveryText(row: Country): string {
    if (row.delivery === "none") return "不发送";
    const count = row.recipient_ids?.length ?? 0;
    return count > 0 ? `邮件 · ${count} 人` : "邮件 · 未选收件人";
  }

  function saveGroup() {
    setGroupError("");
    setSavingGroup(true);
    const request = editingCountryId
      ? api(`/api/countries/${editingCountryId}`, {
        method: "PATCH",
        body: JSON.stringify({ name, delivery, recipientIds }),
      })
      : api("/api/countries", {
        method: "POST",
        body: JSON.stringify({ name, code, delivery, recipientIds }),
      });
    request
      .then(async () => {
        setGroupOpen(false);
        setNotice(editingCountryId ? "已保存分组" : "已添加分组");
        await reload();
      })
      .catch((reason: Error) => setGroupError(reason.message))
      .finally(() => setSavingGroup(false));
  }

  function saveTarget() {
    setTargetError("");
    if (!countryId) {
      setTargetError("请选择分组");
      return;
    }
    setSavingTarget(true);
    const body = JSON.stringify({
      countryId,
      kind,
      name: targetName,
      terms,
      excludeTerms,
      description,
      caseSensitive,
      matchMode: kind === "handle" ? "phrase" : matchMode,
    });
    const request = editingId
      ? api(`/api/targets/${editingId}`, { method: "PATCH", body })
      : api("/api/targets", { method: "POST", body });
    request
      .then(async () => {
        setNotice(editingId ? "已保存目标" : "已添加目标");
        setTargetOpen(false);
        resetTargetForm();
        await reload();
      })
      .catch((reason: Error) => setTargetError(reason.message))
      .finally(() => setSavingTarget(false));
  }

  async function reload() {
    const [payload, people] = await Promise.all([
      api<{ countries: Country[] }>("/api/countries"),
      api<{ recipients: Recipient[] }>("/api/recipients"),
    ]);
    setRecipients(people.recipients);
    setCountries(payload.countries);
    const selected = countryId || payload.countries[0]?.id || "";
    if (!countryId && selected) setCountryId(selected);
    const targetPayload = await api<{ targets: Target[] }>(
      selected ? `/api/targets?countryId=${encodeURIComponent(selected)}` : "/api/targets",
    );
    setTargets(targetPayload.targets);
  }

  async function downloadTemplate(format: "csv" | "xlsx") {
    setError("");
    const response = await fetch(`/api/targets/template.${format}`);
    if (!response.ok) {
      setError("模板下载失败");
      return;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = format === "csv" ? "skyeyes-targets-template.csv" : "skyeyes-targets-template.xlsx";
    link.click();
    URL.revokeObjectURL(url);
  }

  async function downloadExport(format: "csv" | "xlsx") {
    setError("");
    const params = exportCurrentCountry && countryId ? `?countryId=${encodeURIComponent(countryId)}` : "";
    const response = await fetch(`/api/targets/export.${format}${params}`);
    if (!response.ok) {
      setError("导出失败");
      return;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = format === "csv" ? "skyeyes-targets.csv" : "skyeyes-targets.xlsx";
    link.click();
    URL.revokeObjectURL(url);
  }

  async function loadPreview(file: File) {
    setImportFile(file);
    setPreview(null);
    setPreviewError("");
    setImporting(true);
    try {
      const form = new FormData();
      form.set("file", file);
      const result = await api<ImportPreview>("/api/targets/import/preview", { method: "POST", body: form });
      setPreview(result);
    } catch (reason) {
      setPreviewError(reason instanceof Error ? reason.message : "无法预览");
    } finally {
      setImporting(false);
    }
  }

  async function commitImport() {
    if (!importFile || !preview || preview.errorCount > 0) return;
    setImporting(true);
    setPreviewError("");
    try {
      const form = new FormData();
      form.set("file", importFile);
      const result = await api<{ created: number; updated: number; unchanged: number }>("/api/targets/import", { method: "POST", body: form });
      setImportOpen(false);
      setImportFile(null);
      setPreview(null);
      setNotice(`新建 ${result.created} 条，更新 ${result.updated} 条，无变化 ${result.unchanged} 条`);
      await reload();
    } catch (reason) {
      setPreviewError(reason instanceof Error ? reason.message : "导入失败");
    } finally {
      setImporting(false);
    }
  }

  useEffect(() => {
    reload().catch((reason: Error) => setError(reason.message));
    // 首次进入页面加载名单。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!countryId) return;
    api<{ targets: Target[] }>(`/api/targets?countryId=${encodeURIComponent(countryId)}`)
      .then((payload) => setTargets(payload.targets))
      .catch((reason: Error) => setError(reason.message));
  }, [countryId]);

  return (
    <VStack gap={4}>
      <VStack gap={1}>
        <Heading level={1}>监测目标</Heading>
        <Text type="body" color="secondary">
          分组和目标只存在数据库里。种子数据是占位示例，上线前请删掉并导入真实名单。
        </Text>
      </VStack>
      {error ? <Banner status="error" title="操作失败" description={error} /> : null}
      {notice ? <Banner status="success" title={notice} isDismissable onDismiss={() => setNotice("")} /> : null}
      <HStack gap={2}>
        <Heading level={2}>分组</Heading>
        <Button label="添加分组" variant="primary" onClick={openCreateGroup} />
      </HStack>
      <Text type="body" color="secondary">
        每个分组都会按计划采集。邮件只发给勾选的收件人；不发送的分组只采集，可在数据页查看。
      </Text>
      <Table
        density="compact"
        idKey="id"
        data={countries as Array<Country & Record<string, unknown>>}
        columns={[
          { key: "name", header: "名称", width: proportional(3, { minWidth: 140 }) },
          { key: "code", header: "分组代码", width: proportional(2, { minWidth: 110 }) },
          { key: "enabled", header: "启用", width: pixel(64), renderCell: (row) => (row.enabled ? "是" : "否") },
          { key: "delivery", header: "推送", width: proportional(3, { minWidth: 160 }), renderCell: (row) => deliveryText(row) },
          {
            key: "actions",
            header: "操作",
            width: pixel(204),
            renderCell: (row) => (
              <HStack gap={1}>
                <Button
                  label="编辑"
                  variant="secondary"
                  size="sm"
                  onClick={() => openEditGroup(row)}
                />
                <Button
                  label={row.enabled ? "停用" : "启用"}
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    api(`/api/countries/${row.id}`, {
                      method: "PATCH",
                      body: JSON.stringify({ enabled: !row.enabled }),
                    }).then(reload).catch((reason: Error) => setError(reason.message));
                  }}
                />
                <Button
                  label="删除"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    api(`/api/countries/${row.id}`, { method: "DELETE" })
                      .then(reload)
                      .catch((reason: Error) => setError(reason.message));
                  }}
                />
              </HStack>
            ),
          },
        ]}
      />
      <HStack gap={2}>
        <Heading level={2}>目标</Heading>
        <Button label="添加目标" variant="primary" onClick={openCreateTarget} isDisabled={countries.length === 0} />
      </HStack>
      <Text type="body" color="secondary">
        先选分组，再管理这个分组里的目标。检索词一行一条，命中都记在同一个显示名上。
      </Text>
      <Selector
        label="当前分组"
        value={countryId}
        onChange={setCountryId}
        options={countries.map((country) => ({ value: country.id, label: `${country.name} (${country.code})` }))}
        placeholder="选择分组"
      />
      <HStack gap={2}>
        <Button label="导出 CSV" variant="secondary" onClick={() => { void downloadExport("csv"); }} />
        <Button label="导出 Excel" variant="secondary" onClick={() => { void downloadExport("xlsx"); }} />
        <CheckboxInput
          label="只导出当前分组"
          value={exportCurrentCountry}
          onChange={setExportCurrentCountry}
        />
        <Button label="导入 CSV / Excel" variant="secondary" onClick={() => setImportOpen(true)} />
      </HStack>
      <Table
        density="compact"
        idKey="id"
        data={targets}
        columns={[
          { key: "kind", header: "类型", width: pixel(108) },
          { key: "name", header: "显示名", width: proportional(6, { minWidth: 120 }) },
          {
            key: "terms",
            header: "检索词",
            width: proportional(13, { minWidth: 200 }),
            renderCell: (row) => (row.terms || row.query).split(/\r?\n/).filter(Boolean).join(" · "),
          },
          {
            key: "exclude_terms",
            header: "排除词",
            width: proportional(5, { minWidth: 96 }),
            renderCell: (row) => row.exclude_terms?.split(/\r?\n/).filter(Boolean).join(" · ") || "—",
          },
          { key: "match_mode", header: "匹配方式", width: pixel(140), renderCell: (row) => row.kind === "handle" ? "作者账号" : matchModeLabel(row.match_mode) },
          { key: "case_sensitive", header: "区分大小写", width: pixel(100), renderCell: (row) => (row.case_sensitive ? "是" : "否") },
          { key: "enabled", header: "启用", width: pixel(64), renderCell: (row) => (row.enabled ? "是" : "否") },
          {
            key: "actions",
            header: "操作",
            width: pixel(204),
            renderCell: (row) => (
              <HStack gap={1}>
                <Button
                  label="编辑"
                  variant="secondary"
                  size="sm"
                  onClick={() => openEditTarget(row)}
                />
                <Button
                  label={row.enabled ? "停用" : "启用"}
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    api(`/api/targets/${row.id}`, {
                      method: "PATCH",
                      body: JSON.stringify({ enabled: !row.enabled }),
                    }).then(reload).catch((reason: Error) => setError(reason.message));
                  }}
                />
                <Button
                  label="删除"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    api(`/api/targets/${row.id}`, { method: "DELETE" })
                      .then(reload)
                      .catch((reason: Error) => setError(reason.message));
                  }}
                />
              </HStack>
            ),
          },
        ]}
      />
      <Dialog
        isOpen={groupOpen}
        purpose="form"
        width={480}
        onOpenChange={(open) => {
          if (!open) closeGroupDialog();
        }}
      >
        <VStack gap={3}>
          <DialogHeader
            title={editingCountryId ? "编辑分组" : "添加分组"}
            onOpenChange={(open) => {
              if (!open) closeGroupDialog();
            }}
          />
          <Text type="body" color="secondary">
            不发送时，这个分组仍会定时采集，只是不出现在邮件里。分组代码创建后不能修改。
          </Text>
          {groupError ? <Banner status="error" title="无法保存分组" description={groupError} /> : null}
          <TextInput label="名称" value={name} onChange={setName} isDisabled={savingGroup} />
          <TextInput
            label="分组代码"
            value={code}
            onChange={setCode}
            description="任意短且唯一的代码，不必是 ISO 国家代码。小写字母、数字和连字符。"
            isDisabled={Boolean(editingCountryId) || savingGroup}
          />
          <Selector label="推送方式" value={delivery} onChange={setDelivery} options={DELIVERIES} isDisabled={savingGroup} />
          <MultiSelector
            label="收件人"
            placeholder={delivery === "none" ? "不发送" : "选择收件人"}
            value={recipientIds}
            onChange={setRecipientIds}
            options={recipientOptions(recipients)}
            hasSearch
            hasClear
            triggerDisplay="labels"
            emptyText="还没有收件人，请先到配置页添加"
            isDisabled={delivery === "none" || savingGroup}
          />
          <HStack gap={2}>
            <Button label={editingCountryId ? "保存修改" : "添加分组"} variant="primary" isLoading={savingGroup} onClick={saveGroup} />
            <Button label="取消" variant="secondary" isDisabled={savingGroup} onClick={closeGroupDialog} />
          </HStack>
        </VStack>
      </Dialog>
      <Dialog
        isOpen={targetOpen}
        purpose="form"
        width={560}
        maxHeight="80vh"
        onOpenChange={(open) => {
          if (!open) closeTargetDialog();
        }}
      >
        <Layout
          header={(
            <DialogHeader
              title={editingId ? "编辑目标" : "添加目标"}
              onOpenChange={(open) => {
                if (!open) closeTargetDialog();
              }}
            />
          )}
          content={(
            <LayoutContent>
              <VStack gap={3}>
                <Selector
                  label="分组"
                  value={countryId}
                  onChange={setCountryId}
                  options={countries.map((country) => ({ value: country.id, label: `${country.name} (${country.code})` }))}
                  placeholder="选择分组"
                  isDisabled={Boolean(editingId) || savingTarget}
                />
                <HStack gap={2}>
                  <Selector label="类型" value={kind} onChange={setKind} options={KINDS} isDisabled={savingTarget} />
                  <TextInput label="显示名" value={targetName} onChange={setTargetName} description="日报里看到的名称" isDisabled={savingTarget} />
                </HStack>
                <RadioList
                  label="匹配方式"
                  value={matchMode}
                  onChange={setMatchMode}
                  isDisabled={kind === "handle" || savingTarget}
                  disabledMessage="X 账号目标按作者账号匹配"
                  description="每行是一条条件，多行之间任一条件命中即可。新闻按接口返回的标题、摘要校验。"
                >
                  <RadioListItem
                    value="phrase"
                    label="连续短语"
                    description="例如 Taiwan Japan，要求两个词按此顺序连续出现。适合人名、机构全称。"
                  />
                  <RadioListItem
                    value="all_words"
                    label="全部词同时出现"
                    description="同一行用空格分隔词。例如 Taiwan Japan 可命中 Japan strengthens ties with Taiwan。"
                  />
                  <RadioListItem
                    value="any_word"
                    label="至少一个词"
                    description="例如 Taiwan Japan，出现 Taiwan 或 Japan 即入库。适合先多留线索，再交给相关度筛。"
                  />
                  <RadioListItem
                    value="unfiltered"
                    label="保留全部检索结果"
                    description="仍用这些词去检索，但不再按标题或摘要丢掉结果。搜索引擎返回的都会入库，再由相关度判断。"
                  />
                </RadioList>
                <TextArea
                  label="检索词"
                  rows={5}
                  value={terms}
                  onChange={setTerms}
                  isDisabled={savingTarget}
                  description={termsHint(kind, matchMode)}
                />
                <TextArea
                  label="排除词"
                  rows={3}
                  value={excludeTerms}
                  onChange={setExcludeTerms}
                  isDisabled={savingTarget}
                  description="可选，一行一条。命中则丢弃，例如 Biologics License、bla bla。"
                />
                <TextArea
                  label="背景说明"
                  rows={3}
                  value={description}
                  onChange={setDescription}
                  isDisabled={savingTarget}
                  description="可选，最多 800 字。DeepSeek 打分时会读这段说明。背景为空时，分数主要看显示名和检索词，分组名称不参与。"
                />
                <CheckboxInput
                  label="英文短语区分大小写"
                  value={caseSensitive}
                  onChange={setCaseSensitive}
                  isDisabled={savingTarget}
                  description="2 到 5 个字母的缩写始终区分大小写。这个开关作用于更长的英文短语。"
                />
              </VStack>
            </LayoutContent>
          )}
          footer={(
            <LayoutFooter hasDivider>
              <VStack gap={3}>
                {targetError ? <Banner status="error" title="无法保存目标" description={targetError} /> : null}
                <HStack gap={2}>
                  <Button label={editingId ? "保存修改" : "添加目标"} variant="primary" isLoading={savingTarget} onClick={saveTarget} />
                  <Button label="取消" variant="secondary" isDisabled={savingTarget} onClick={closeTargetDialog} />
                </HStack>
              </VStack>
            </LayoutFooter>
          )}
        />
      </Dialog>
      <Dialog
        isOpen={importOpen}
        purpose="form"
        width={760}
        onOpenChange={(open) => {
          if (!open && !importing) {
            setImportOpen(false);
            setPreview(null);
            setImportFile(null);
            setPreviewError("");
          }
        }}
      >
        <VStack gap={3}>
          <DialogHeader
            title="导入目标"
            onOpenChange={(open) => {
              if (!open && !importing) setImportOpen(false);
            }}
          />
          <Text type="body">
            导出的表格和模板列相同，改完可以再导入。目标 ID 留空会新建；填写导出的 ID 会覆盖该目标。文件里没有的目标会保留，只有页面上的删除才会删掉目标。
          </Text>
          <VStack gap={1}>
            {IMPORT_HELP.map(([label, help]) => (
              <Text key={label} type="supporting" color="secondary">{`${label}：${help}`}</Text>
            ))}
          </VStack>
          <HStack gap={2}>
            <Button label="下载 CSV 模板" variant="secondary" onClick={() => { void downloadTemplate("csv"); }} />
            <Button label="下载 Excel 模板" variant="secondary" onClick={() => { void downloadTemplate("xlsx"); }} />
            <Button label="选择文件" variant="primary" onClick={() => fileRef.current?.click()} />
          </HStack>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.xlsx,text/csv"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void loadPreview(file);
            }}
          />
          {importFile ? <Text type="supporting">{`已选 ${importFile.name}`}</Text> : null}
          {previewError ? <Banner status="error" title="无法导入" description={previewError} /> : null}
          {preview && preview.duplicateCount > 0 ? (
            <Banner status="warning" title={`${preview.duplicateCount} 行与前面的目标重复，确认后会合并检索词和排除词`} />
          ) : null}
          {preview && preview.errorCount > 0 ? (
            <Banner status="error" title={`${preview.errorCount} 行有错误，改正文件后再导入`} />
          ) : null}
          {preview ? (
            <Text type="supporting">
              {`新建 ${preview.rows.filter((row) => row.errors.length === 0 && row.action === "create").length}，更新 ${preview.rows.filter((row) => row.errors.length === 0 && row.action === "update").length}，无变化 ${preview.rows.filter((row) => row.errors.length === 0 && row.action === "unchanged").length}。文件中没有的目标不会删除。`}
            </Text>
          ) : null}
          {preview ? (
            <Table
              density="compact"
              idKey="line"
              textOverflow="truncate"
              data={preview.rows}
              columns={[
                { key: "line", header: "行" },
                { key: "countryCode", header: "分组代码" },
                { key: "kind", header: "类型" },
                { key: "name", header: "显示名" },
                { key: "terms", header: "检索词", renderCell: (row) => row.terms.join(" | ") || "—" },
                { key: "matchMode", header: "匹配方式", renderCell: (row) => matchModeLabel(row.matchMode, "保留原设置；新建默认连续短语") },
                {
                  key: "errors",
                  header: "检查",
                  renderCell: (row) => {
                    const notes = [...row.errors];
                    if (row.duplicateOf) notes.push(`与第 ${row.duplicateOf} 行重复，将合并`);
                    if (notes.length > 0) return notes.join("；");
                    return ACTION_LABEL[row.action];
                  },
                },
              ]}
            />
          ) : null}
          <HStack gap={2}>
            <Button
              label="确认导入"
              variant="primary"
              isLoading={importing}
              isDisabled={!preview || preview.errorCount > 0 || preview.rows.length === 0}
              onClick={() => { void commitImport(); }}
            />
            <Button
              label="取消"
              variant="secondary"
              isDisabled={importing}
              onClick={() => {
                setImportOpen(false);
                setPreview(null);
                setImportFile(null);
                setPreviewError("");
              }}
            />
          </HStack>
        </VStack>
      </Dialog>
    </VStack>
  );
}
