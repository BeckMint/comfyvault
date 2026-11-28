import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Globe,
  HardDrive,
  Loader2,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Square,
  Star,
  X,
  Zap,
} from "lucide-react";
import { api, formatBytes, formatTime } from "../api";
import { useI18n } from "../i18n";
import type { LoraMatrixRow } from "../types";

interface Props {
  onSelectLora: (loraName: string) => void;
  onSelectAssetId: (assetId: number) => void;
}

interface DraftCfg {
  trigger_words: string;
  min_str: string;
  max_str: string;
  dirty: boolean;
  saving: boolean;
  lookingUp: boolean;
  savedOk: boolean;
  infoMsg: string;
  infoUrl: string;
  err: string;
}

type StatusFilter = "all" | "on_disk" | "unused" | "has_trigger" | "unconfigured";
type SortMode = "most_used" | "recent_used" | "newest_file" | "pick_rate" | "name_asc" | "size_desc";

export const LoraMatrixView: React.FC<Props> = ({ onSelectLora, onSelectAssetId }) => {
  const { t } = useI18n();
  const [rows, setRows] = useState<LoraMatrixRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [folderFilter, setFolderFilter] = useState<string>("__all__");
  const [sortBy, setSortBy] = useState<SortMode>("most_used");
  const [drafts, setDrafts] = useState<Record<string, DraftCfg>>({});

  // Batch online lookup state
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchDone, setBatchDone] = useState(0);
  const [batchTotal, setBatchTotal] = useState(0);
  const [batchMatched, setBatchMatched] = useState(0);
  const batchCancelRef = useRef(false);

  // Full-res original preview modal for sample thumbnails (double-click)
  const [previewState, setPreviewState] = useState<{
    loraName: string;
    samples: LoraMatrixRow["samples"];
    index: number;
  } | null>(null);
  const clickTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!previewState) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPreviewState(null);
      } else if (e.key === "ArrowLeft") {
        setPreviewState((prev) =>
          prev ? { ...prev, index: (prev.index - 1 + prev.samples.length) % prev.samples.length } : null
        );
      } else if (e.key === "ArrowRight") {
        setPreviewState((prev) =>
          prev ? { ...prev, index: (prev.index + 1) % prev.samples.length } : null
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewState]);

  const makeDefaultDraft = (r?: LoraMatrixRow): DraftCfg => ({
    trigger_words: r?.trigger_words || "",
    min_str: r && r.config_min !== null && r.config_min !== undefined ? String(r.config_min) : "",
    max_str: r && r.config_max !== null && r.config_max !== undefined ? String(r.config_max) : "",
    dirty: false,
    saving: false,
    lookingUp: false,
    savedOk: false,
    infoMsg: "",
    infoUrl: r?.config_notes && r.config_notes.startsWith("http") ? r.config_notes : "",
    err: "",
  });

  const loadData = () => {
    setLoading(true);
    api
      .getLoraMatrix()
      .then((mat) => {
        const items = mat.items || [];
        setRows(items);
        setDrafts((prev) => {
          const next: Record<string, DraftCfg> = { ...prev };
          for (const r of items) {
            if (!next[r.lora_name] || !next[r.lora_name].dirty) {
              next[r.lora_name] = makeDefaultDraft(r);
            }
          }
          return next;
        });
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    loadData();
    return () => {
      batchCancelRef.current = true;
    };
  }, []);

  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) {
      const f = (r.folder || "").trim();
      set.add(f || "__root__");
    }
    return Array.from(set).sort((a, b) => {
      if (a === "__root__") return -1;
      if (b === "__root__") return 1;
      return a.localeCompare(b, undefined, { sensitivity: "base" });
    });
  }, [rows]);

  const counts = useMemo(() => {
    let onDisk = 0;
    let unused = 0;
    let hasTrigger = 0;
    let unconfigured = 0;
    for (const r of rows) {
      if (r.on_disk) onDisk++;
      if (r.total_count === 0) unused++;
      if ((r.trigger_words || "").trim()) hasTrigger++;
      const hasCfg =
        Boolean((r.trigger_words || "").trim()) ||
        (r.config_min !== null && r.config_min !== undefined) ||
        (r.config_max !== null && r.config_max !== undefined);
      if (!hasCfg) unconfigured++;
    }
    return { total: rows.length, onDisk, unused, hasTrigger, unconfigured };
  }, [rows]);

  const updateDraft = (loraName: string, patch: Partial<DraftCfg>) => {
    setDrafts((prev) => {
      const cur = prev[loraName] || makeDefaultDraft();
      return {
        ...prev,
        [loraName]: { ...cur, ...patch },
      };
    });
  };

  const handleSaveConfig = async (loraName: string) => {
    const d = drafts[loraName];
    if (!d) return;
    const minVal = d.min_str.trim() === "" ? null : Number(d.min_str.trim());
    const maxVal = d.max_str.trim() === "" ? null : Number(d.max_str.trim());
    if ((minVal !== null && Number.isNaN(minVal)) || (maxVal !== null && Number.isNaN(maxVal))) {
      updateDraft(loraName, { err: t("上下限必须为有效数字", "Min/Max must be valid numbers") });
      return;
    }
    if (minVal !== null && maxVal !== null && maxVal < minVal) {
      updateDraft(loraName, { err: t("权重上限不能小于下限", "Max weight cannot be less than Min") });
      return;
    }
    updateDraft(loraName, { saving: true, err: "", savedOk: false });
    try {
      await api.saveLoraConfig({
        lora_name: loraName,
        trigger_words: d.trigger_words.trim(),
        min_strength: minVal,
        max_strength: maxVal,
        notes: d.infoUrl || "",
      });
      setRows((prev) =>
        prev.map((r) =>
          r.lora_name === loraName
            ? {
                ...r,
                trigger_words: d.trigger_words.trim(),
                config_min: minVal,
                config_max: maxVal,
                config_notes: d.infoUrl || r.config_notes,
              }
            : r
        )
      );
      updateDraft(loraName, { saving: false, dirty: false, savedOk: true, err: "" });
      window.setTimeout(() => updateDraft(loraName, { savedOk: false }), 2200);
    } catch (e: any) {
      updateDraft(loraName, { saving: false, err: e?.message || t("保存失败", "Save failed") });
    }
  };

  const handleLookupOnline = async (loraName: string): Promise<boolean> => {
    updateDraft(loraName, { lookingUp: true, err: "", infoMsg: "" });
    try {
      const res = await api.lookupLoraOnline(loraName, true);
      if (!res.found) {
        updateDraft(loraName, {
          lookingUp: false,
          infoMsg: t("未在网上匹配到该 LoRA（可能是自训或私有模型）", "No online match found (possibly self-trained/private)"),
        });
        return false;
      }
      const nextTrig = res.trigger_words || drafts[loraName]?.trigger_words || "";
      const nextMin =
        res.min_strength !== null && res.min_strength !== undefined
          ? String(res.min_strength)
          : drafts[loraName]?.min_str || "";
      const nextMax =
        res.max_strength !== null && res.max_strength !== undefined
          ? String(res.max_strength)
          : drafts[loraName]?.max_str || "";
      const parts: string[] = [];
      if (res.model_name) parts.push(res.model_name);
      if (res.trigger_words) parts.push(t(`触发词: ${res.trigger_words}`, `Trigger: ${res.trigger_words}`));
      if (res.min_strength !== null && res.max_strength !== null) {
        parts.push(t(`范围: ${res.min_strength}~${res.max_strength}`, `Range: ${res.min_strength}~${res.max_strength}`));
      } else if (!res.trigger_words) {
        parts.push(t("官方确认无需触发词", "No trigger word required"));
      }
      setRows((prev) =>
        prev.map((r) =>
          r.lora_name === loraName
            ? {
                ...r,
                trigger_words: nextTrig,
                config_min: nextMin !== "" ? Number(nextMin) : r.config_min,
                config_max: nextMax !== "" ? Number(nextMax) : r.config_max,
                config_notes: res.civitai_url || r.config_notes,
              }
            : r
        )
      );
      updateDraft(loraName, {
        trigger_words: nextTrig,
        min_str: nextMin,
        max_str: nextMax,
        dirty: false,
        lookingUp: false,
        savedOk: true,
        infoMsg: parts.join(" · "),
        infoUrl: res.civitai_url || drafts[loraName]?.infoUrl || "",
        err: "",
      });
      window.setTimeout(() => updateDraft(loraName, { savedOk: false }), 2500);
      return true;
    } catch (e: any) {
      updateDraft(loraName, {
        lookingUp: false,
        err: e?.message || t("联网检索失败", "Online lookup failed"),
      });
      return false;
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rows.filter((r) => {
      if (folderFilter !== "__all__") {
        const f = (r.folder || "").trim() || "__root__";
        if (f !== folderFilter) return false;
      }
      if (statusFilter === "on_disk" && !r.on_disk) return false;
      if (statusFilter === "unused" && r.total_count > 0) return false;
      if (statusFilter === "has_trigger" && !(r.trigger_words || "").trim()) return false;
      if (statusFilter === "unconfigured") {
        const hasCfg =
          Boolean((r.trigger_words || "").trim()) ||
          (r.config_min !== null && r.config_min !== undefined) ||
          (r.config_max !== null && r.config_max !== undefined);
        if (hasCfg) return false;
      }
      if (!q) return true;
      return (
        r.lora_name.toLowerCase().includes(q) ||
        (r.folder || "").toLowerCase().includes(q) ||
        (r.trigger_words || "").toLowerCase().includes(q)
      );
    });
    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === "recent_used") {
        const diff = (b.last_used || 0) - (a.last_used || 0);
        if (diff !== 0) return diff;
        return b.total_count - a.total_count;
      }
      if (sortBy === "newest_file") {
        const diff = (b.file_mtime || 0) - (a.file_mtime || 0);
        if (diff !== 0) return diff;
        return (b.last_used || 0) - (a.last_used || 0);
      }
      if (sortBy === "pick_rate") {
        const diff = (b.pick_rate || 0) - (a.pick_rate || 0);
        if (diff !== 0) return diff;
        return (b.pick_count || 0) - (a.pick_count || 0) || b.total_count - a.total_count;
      }
      if (sortBy === "name_asc") {
        const na = (a.lora_name.split(/[\\/]/).pop() || a.lora_name).toLowerCase();
        const nb = (b.lora_name.split(/[\\/]/).pop() || b.lora_name).toLowerCase();
        return na.localeCompare(nb, undefined, { numeric: true });
      }
      if (sortBy === "size_desc") {
        const diff = (b.file_size || 0) - (a.file_size || 0);
        if (diff !== 0) return diff;
        return b.total_count - a.total_count;
      }
      // default: most_used
      const diff = b.total_count - a.total_count;
      if (diff !== 0) return diff;
      return (b.file_mtime || 0) - (a.file_mtime || 0);
    });
    return sorted;
  }, [rows, search, statusFilter, folderFilter, sortBy]);

  const batchTargets = useMemo(() => {
    return filtered.filter((r) => {
      if (!r.on_disk) return false;
      const low = r.lora_name.toLowerCase();
      if (low.startsWith("selftrainning/") || low.startsWith("celebrity/")) return false;
      const hasCfg =
        Boolean((r.trigger_words || "").trim()) ||
        (r.config_min !== null && r.config_min !== undefined) ||
        (r.config_max !== null && r.config_max !== undefined);
      return !hasCfg;
    });
  }, [filtered]);

  const handleBatchLookup = async () => {
    if (batchRunning || batchTargets.length === 0) return;
    batchCancelRef.current = false;
    setBatchRunning(true);
    setBatchDone(0);
    setBatchMatched(0);
    setBatchTotal(batchTargets.length);

    let matched = 0;
    for (let i = 0; i < batchTargets.length; i++) {
      if (batchCancelRef.current) break;
      const ok = await handleLookupOnline(batchTargets[i].lora_name);
      if (ok) {
        matched++;
        setBatchMatched(matched);
      }
      setBatchDone(i + 1);
    }
    setBatchRunning(false);
  };

  return (
    <div className="flex-1 h-full overflow-y-auto p-6 bg-[#0b0d12]">
      <div className="max-w-7xl mx-auto space-y-4">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-bold text-white flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-purple-400" />
              {t("LoRA 档案与触发词管理", "LoRA Archive & Trigger Manager")}
              <span className="px-2 py-0.5 rounded-full bg-purple-500/15 border border-purple-500/30 text-purple-300 text-xs font-mono font-normal">
                {filtered.length} / {counts.total}
              </span>
            </h1>
            <p className="text-xs text-zinc-400 mt-0.5">
              {t(
                "自动扫描全部本地 LoRA（含尚未使用的新模型），支持一键联网检索 Civitai 触发词与推荐权重上下限；启用后自动插在 ------ 之后",
                "Auto-scans all local LoRAs (including unused ones) with 1-click Civitai lookup for trigger words & weight bounds"
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {batchRunning ? (
              <button
                type="button"
                onClick={() => {
                  batchCancelRef.current = true;
                }}
                className="h-9 px-3 rounded-lg bg-rose-600/25 hover:bg-rose-600/40 border border-rose-500/40 text-xs font-medium text-rose-200 flex items-center gap-1.5"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {t(
                  `检索中 ${batchDone}/${batchTotal}（命中 ${batchMatched}）`,
                  `Looking up ${batchDone}/${batchTotal} (${batchMatched} matched)`
                )}
                <Square className="w-3 h-3 fill-current ml-1" />
              </button>
            ) : (
              <button
                type="button"
                disabled={loading || batchTargets.length === 0}
                onClick={handleBatchLookup}
                title={t(
                  "自动通过 SHA256 与关键词检索当前列表中未配置的本地 LoRA（自动跳过自训与名人目录）",
                  "Auto-lookup unconfigured local LoRAs online via SHA256 & keywords (skips self-trained/celebrity folders)"
                )}
                className="h-9 px-3 rounded-lg bg-sky-600/20 hover:bg-sky-600/35 border border-sky-500/40 disabled:opacity-40 text-xs font-medium text-sky-200 flex items-center gap-1.5 transition-colors"
              >
                <Globe className="w-3.5 h-3.5" />
                {t(`批量联网检索未配置 (${batchTargets.length})`, `Batch Online Lookup (${batchTargets.length})`)}
              </button>
            )}

            <button
              type="button"
              disabled={loading}
              onClick={loadData}
              title={t("重新扫描本地 LoRA 目录", "Rescan local LoRA directories")}
              className="h-9 px-3 rounded-lg bg-[#141722] hover:bg-zinc-800 border border-zinc-800 text-xs text-zinc-200 flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              {t("重新扫描", "Rescan")}
            </button>

            <div className="relative w-64">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("搜索全部 LoRA 名称 / 目录 / 触发词...", "Search all LoRA names / folders / triggers...")}
                className="w-full h-9 pl-8 pr-3 rounded-lg bg-[#141722] border border-zinc-800 text-xs text-zinc-100 focus:outline-none focus:border-purple-500"
              />
            </div>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["all", t(`全部 (${counts.total})`, `All (${counts.total})`)],
                ["on_disk", t(`本地文件 (${counts.onDisk})`, `On Disk (${counts.onDisk})`)],
                ["unused", t(`未出过图 (${counts.unused})`, `Unused (${counts.unused})`)],
                ["has_trigger", t(`已配触发词 (${counts.hasTrigger})`, `With Triggers (${counts.hasTrigger})`)],
                ["unconfigured", t(`待配置 (${counts.unconfigured})`, `Unconfigured (${counts.unconfigured})`)],
              ] as Array<[StatusFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`px-2.5 py-1 rounded-lg text-xs border transition-colors ${
                  statusFilter === key
                    ? "bg-purple-600/25 border-purple-500/60 text-purple-200 font-medium"
                    : "bg-[#131722] border-zinc-800 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-zinc-500">{t("排序：", "Sort:")}</span>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortMode)}
              className="h-8 px-2.5 rounded-lg bg-[#141722] border border-zinc-800 text-xs text-zinc-200 focus:outline-none focus:border-purple-500"
            >
              <option value="most_used">{t("最多作品", "Most Used")}</option>
              <option value="recent_used">{t("最近使用", "Recently Used")}</option>
              <option value="newest_file">{t("最新下载", "Newest File")}</option>
              <option value="pick_rate">{t("精选率最高", "Highest Pick Rate")}</option>
              <option value="name_asc">{t("名称 A → Z", "Name A → Z")}</option>
              <option value="size_desc">{t("文件体积从大到小", "Largest File Size")}</option>
            </select>

            <span className="text-[11px] text-zinc-500 ml-1">{t("目录：", "Folder:")}</span>
            <select
              value={folderFilter}
              onChange={(e) => setFolderFilter(e.target.value)}
              className="h-8 px-2.5 rounded-lg bg-[#141722] border border-zinc-800 text-xs text-zinc-200 focus:outline-none focus:border-purple-500"
            >
              <option value="__all__">{t("全部目录", "All Folders")}</option>
              {folders.map((f) => (
                <option key={f} value={f}>
                  {f === "__root__" ? t("根目录", "Root") : f}
                </option>
              ))}
            </select>
          </div>
        </div>

        {loading ? (
          <div className="py-16 text-center text-zinc-500 text-sm">{t("正在扫描全部本地 LoRA 与资产记录...", "Scanning all local LoRAs & asset records...")}</div>
        ) : filtered.length === 0 ? (
          <div className="py-16 text-center text-zinc-500 text-sm">
            {t("没有符合条件的 LoRA（可清空搜索词或切换筛选条件）", "No matching LoRAs (try clearing search or filter)")}
          </div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {filtered.map((row) => {
              const short = row.lora_name.split(/[\\/]/).pop() || row.lora_name;
              const draft = drafts[row.lora_name] || makeDefaultDraft(row);
              const hasManagedTrigger = Boolean((row.trigger_words || "").trim());

              return (
                <div
                  key={row.lora_name}
                  className="p-4 rounded-2xl bg-[#131722] border border-zinc-800/90 hover:border-purple-500/40 transition-colors space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-purple-200 truncate flex items-center gap-1.5 flex-wrap" title={row.lora_name}>
                        <span className="truncate max-w-[300px]">{short}</span>
                        {hasManagedTrigger && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-300 text-[10px] font-medium flex items-center gap-0.5 shrink-0">
                            <Zap className="w-2.5 h-2.5" />
                            {t("自动触发词", "Auto-Trigger")}
                          </span>
                        )}
                        {row.total_count === 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-700 text-zinc-400 text-[10px] font-normal shrink-0">
                            {t("未出图", "Unused")}
                          </span>
                        )}
                        {row.on_disk && (row.file_size || 0) > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-sky-500/10 border border-sky-500/25 text-sky-300/80 text-[10px] font-mono font-normal flex items-center gap-0.5 shrink-0">
                            <HardDrive className="w-2.5 h-2.5" />
                            {formatBytes(row.file_size || 0)}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-zinc-500 truncate flex items-center gap-2 mt-0.5">
                        <span className="truncate">{row.lora_name}</span>
                        {draft.infoUrl && (
                          <a
                            href={draft.infoUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="text-sky-400/80 hover:text-sky-300 inline-flex items-center gap-0.5 shrink-0"
                            title={draft.infoUrl}
                          >
                            Civitai <ExternalLink className="w-2.5 h-2.5" />
                          </a>
                        )}
                      </div>
                    </div>
                    {row.total_count > 0 && (
                      <button
                        type="button"
                        onClick={() => onSelectLora(row.lora_name)}
                        className="px-2.5 py-1 rounded-lg bg-purple-600/20 hover:bg-purple-600/40 border border-purple-500/30 text-[11px] text-purple-200 flex items-center gap-1 shrink-0"
                      >
                        {t("查看全部", "View All")} ({row.total_count}) <ArrowRight className="w-3 h-3" />
                      </button>
                    )}
                  </div>

                  {/* Trigger Words & Weight Bounds Config Panel */}
                  <div className="p-3 rounded-xl bg-[#0c101a] border border-zinc-800/90 space-y-2">
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="flex-1 min-w-[160px] space-y-1">
                        <label className="text-[10px] text-zinc-400 flex items-center gap-1 whitespace-nowrap">
                          <Zap className="w-3 h-3 text-amber-400 shrink-0" />
                          {t("自动注入触发词（启用时自动插在 ------ 之后）", "Auto Trigger Words (inserted after ------)")}
                        </label>
                        <input
                          type="text"
                          value={draft.trigger_words}
                          onChange={(e) => updateDraft(row.lora_name, { trigger_words: e.target.value, dirty: true, err: "" })}
                          placeholder={t("例如：ghibli style, hand-painted anime", "e.g. ghibli style, hand-painted anime")}
                          className="w-full h-8 px-2.5 rounded-lg bg-[#141826] border border-zinc-700/90 focus:border-amber-400 focus:outline-none text-xs text-zinc-100"
                        />
                      </div>

                      <div className="w-16 space-y-1">
                        <label className="text-[10px] text-zinc-400 block">{t("下限", "Min")}</label>
                        <input
                          type="number"
                          step="0.1"
                          value={draft.min_str}
                          onChange={(e) => updateDraft(row.lora_name, { min_str: e.target.value, dirty: true, err: "" })}
                          placeholder="-0.5"
                          className="w-full h-8 px-2 rounded-lg bg-[#141826] border border-zinc-700/90 focus:border-purple-400 focus:outline-none text-xs font-mono text-zinc-100"
                        />
                      </div>

                      <div className="w-16 space-y-1">
                        <label className="text-[10px] text-zinc-400 block">{t("上限", "Max")}</label>
                        <input
                          type="number"
                          step="0.1"
                          value={draft.max_str}
                          onChange={(e) => updateDraft(row.lora_name, { max_str: e.target.value, dirty: true, err: "" })}
                          placeholder="2.0"
                          className="w-full h-8 px-2 rounded-lg bg-[#141826] border border-zinc-700/90 focus:border-purple-400 focus:outline-none text-xs font-mono text-zinc-100"
                        />
                      </div>

                      <button
                        type="button"
                        disabled={draft.lookingUp || draft.saving}
                        onClick={() => handleLookupOnline(row.lora_name)}
                        title={t(
                          "通过 SHA256 哈希与关键词联网检索 Civitai 上的触发词和推荐权重上下限，并自动保存",
                          "Lookup trigger words & recommended strength bounds on Civitai via SHA256 & keywords, then auto-save"
                        )}
                        className="h-8 px-2.5 rounded-lg bg-sky-600/20 hover:bg-sky-600/35 border border-sky-500/40 disabled:opacity-40 text-xs font-medium text-sky-200 flex items-center gap-1 shrink-0 transition-colors"
                      >
                        {draft.lookingUp ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Globe className="w-3.5 h-3.5" />
                        )}
                        {draft.lookingUp ? t("检索中", "Finding") : t("联网检索", "Lookup")}
                      </button>

                      <button
                        type="button"
                        disabled={draft.saving || draft.lookingUp || (!draft.dirty && !draft.err)}
                        onClick={() => handleSaveConfig(row.lora_name)}
                        className={`h-8 px-3 rounded-lg text-xs font-semibold flex items-center gap-1 shrink-0 transition-colors ${
                          draft.savedOk
                            ? "bg-emerald-600/30 border border-emerald-500/50 text-emerald-200"
                            : draft.dirty
                            ? "bg-indigo-600 hover:bg-indigo-500 text-white"
                            : "bg-zinc-800/80 border border-zinc-700/70 text-zinc-400 opacity-60"
                        }`}
                      >
                        {draft.savedOk ? <Check className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
                        {draft.saving ? t("保存中", "Saving") : draft.savedOk ? t("已保存", "Saved") : t("保存", "Save")}
                      </button>
                    </div>
                    {draft.infoMsg && (
                      <div className="text-[11px] text-sky-300/90 flex items-center gap-1.5">
                        <span>{draft.infoMsg}</span>
                      </div>
                    )}
                    {draft.err && <div className="text-[11px] text-rose-400">{draft.err}</div>}
                  </div>

                  {/* Stats Row */}
                  <div className="grid grid-cols-4 gap-2 text-[11px]">
                    <div className="px-2.5 py-1.5 rounded-lg bg-[#0c0f17] border border-zinc-800/80">
                      <div className="text-zinc-500">{t("总出图", "Total")}</div>
                      <div className="text-zinc-100 font-mono font-semibold">{row.total_count}</div>
                    </div>
                    <div className="px-2.5 py-1.5 rounded-lg bg-[#0c0f17] border border-zinc-800/80">
                      <div className="text-zinc-500">{t("精选率", "Pick Rate")}</div>
                      <div className="text-emerald-300 font-mono font-semibold">
                        {row.total_count > 0 ? `${row.pick_rate}% (${row.pick_count})` : "-"}
                      </div>
                    </div>
                    <div className="px-2.5 py-1.5 rounded-lg bg-[#0c0f17] border border-zinc-800/80">
                      <div className="text-zinc-500">{t("历史权重", "Hist Weight")}</div>
                      <div className="text-purple-300 font-mono font-semibold">
                        {row.total_count > 0 ? `${row.min_strength} ~ ${row.max_strength}` : "-"}
                      </div>
                    </div>
                    <div className="px-2.5 py-1.5 rounded-lg bg-[#0c0f17] border border-zinc-800/80">
                      <div className="text-zinc-500">{t("最近使用", "Last Used")}</div>
                      <div className="text-zinc-300 font-mono truncate">
                        {row.last_used ? formatTime(row.last_used).slice(5, 16) : "-"}
                      </div>
                    </div>
                  </div>

                  {/* Top Samples */}
                  {row.samples.length > 0 && (
                    <div className="grid grid-cols-6 gap-2">
                      {row.samples.map((s, sIdx) => (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => {
                            if (clickTimerRef.current) window.clearTimeout(clickTimerRef.current);
                            clickTimerRef.current = window.setTimeout(() => {
                              clickTimerRef.current = null;
                              onSelectAssetId(s.id);
                            }, 220);
                          }}
                          onDoubleClick={(e) => {
                            e.preventDefault();
                            if (clickTimerRef.current) {
                              window.clearTimeout(clickTimerRef.current);
                              clickTimerRef.current = null;
                            }
                            setPreviewState({
                              loraName: row.lora_name,
                              samples: row.samples,
                              index: sIdx,
                            });
                          }}
                          className="group relative aspect-square rounded-lg overflow-hidden bg-[#0a0c12] border border-zinc-800 hover:border-indigo-400"
                          title={t(
                            `${s.filename} | 权重: ${s.strength_model}（双击查看原图，单击跳转资产库）`,
                            `${s.filename} | Weight: ${s.strength_model} (Double-click for original, click to locate in Gallery)`
                          )}
                        >
                          <img src={s.thumb_url} alt={s.filename} loading="lazy" className="w-full h-full object-cover" />
                          <span className="absolute bottom-0.5 left-0.5 px-1 rounded bg-black/75 text-[9px] font-mono text-purple-200">
                            {s.strength_model}
                          </span>
                          {s.rating > 0 && (
                            <span className="absolute top-0.5 right-0.5 px-1 rounded bg-black/75 text-[9px] text-amber-400 flex items-center">
                              <Star className="w-2.5 h-2.5 fill-amber-400" />
                              {s.rating}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Full-Resolution Original Preview Modal */}
      {previewState && (() => {
        const cur = previewState.samples[previewState.index];
        if (!cur) return null;
        const mediaUrl = `/api/media/${cur.id}`;
        const hasMulti = previewState.samples.length > 1;
        return (
          <div
            className="fixed inset-0 z-50 bg-black/90 flex flex-col"
            onClick={() => setPreviewState(null)}
          >
            <div
              className="h-12 px-4 border-b border-zinc-800/80 bg-[#0d1018]/90 flex items-center justify-between gap-3 shrink-0"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center gap-2.5 min-w-0 text-xs">
                <span className="font-semibold text-zinc-100 truncate">{cur.filename}</span>
                <span className="px-2 py-0.5 rounded bg-purple-500/20 border border-purple-500/35 text-purple-200 font-mono text-[11px] shrink-0">
                  {previewState.loraName.split(/[\\/]/).pop()} · {cur.strength_model}
                </span>
                {hasMulti && (
                  <span className="text-zinc-500 font-mono shrink-0">
                    {previewState.index + 1} / {previewState.samples.length}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const id = cur.id;
                    setPreviewState(null);
                    onSelectAssetId(id);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-indigo-600/25 hover:bg-indigo-600/45 border border-indigo-500/40 text-xs text-indigo-200 flex items-center gap-1"
                >
                  {t("在资产库中查看详情", "Inspect in Gallery")}
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewState(null)}
                  className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 relative flex items-center justify-center p-4">
              {hasMulti && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPreviewState((prev) =>
                      prev ? { ...prev, index: (prev.index - 1 + prev.samples.length) % prev.samples.length } : null
                    );
                  }}
                  className="absolute left-4 z-10 p-2.5 rounded-full bg-black/65 hover:bg-indigo-600/80 border border-zinc-700 text-white transition-colors"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}

              {cur.media_type === "video" ? (
                <video
                  key={mediaUrl}
                  src={mediaUrl}
                  controls
                  autoPlay
                  playsInline
                  onClick={(e) => e.stopPropagation()}
                  className="max-w-full max-h-full rounded-xl shadow-2xl object-contain"
                />
              ) : (
                <img
                  key={mediaUrl}
                  src={mediaUrl}
                  alt={cur.filename}
                  onClick={(e) => e.stopPropagation()}
                  className="max-w-full max-h-full rounded-xl shadow-2xl object-contain select-none"
                />
              )}

              {hasMulti && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPreviewState((prev) =>
                      prev ? { ...prev, index: (prev.index + 1) % prev.samples.length } : null
                    );
                  }}
                  className="absolute right-4 z-10 p-2.5 rounded-full bg-black/65 hover:bg-indigo-600/80 border border-zinc-700 text-white transition-colors"
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
};
