import React, { useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, Plus, Save, Search, Sparkles, Star, Zap } from "lucide-react";
import { api, formatTime } from "../api";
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
  savedOk: boolean;
  err: string;
}

export const LoraMatrixView: React.FC<Props> = ({ onSelectLora, onSelectAssetId }) => {
  const { t } = useI18n();
  const [rows, setRows] = useState<LoraMatrixRow[]>([]);
  const [allInstalledLoras, setAllInstalledLoras] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [drafts, setDrafts] = useState<Record<string, DraftCfg>>({});
  const [addLoraName, setAddLoraName] = useState("");
  const [addingLora, setAddingLora] = useState(false);

  const loadData = () => {
    setLoading(true);
    Promise.all([
      api.getLoraMatrix(),
      api.listComfyLoras().catch(() => ({ items: [] as string[], ranges: {} })),
    ])
      .then(([mat, installed]) => {
        setRows(mat.items || []);
        setAllInstalledLoras(installed.items || []);
        setDrafts((prev) => {
          const next: Record<string, DraftCfg> = { ...prev };
          for (const r of mat.items || []) {
            if (!next[r.lora_name] || !next[r.lora_name].dirty) {
              next[r.lora_name] = {
                trigger_words: r.trigger_words || "",
                min_str: r.config_min !== null && r.config_min !== undefined ? String(r.config_min) : "",
                max_str: r.config_max !== null && r.config_max !== undefined ? String(r.config_max) : "",
                dirty: false,
                saving: false,
                savedOk: false,
                err: "",
              };
            }
          }
          return next;
        });
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    loadData();
  }, []);

  const unconfiguredInstalledLoras = useMemo(() => {
    const existingNorms = new Set<string>();
    for (const r of rows) {
      const n = r.lora_name.replace(/\\/g, "/").toLowerCase();
      existingNorms.add(n);
      existingNorms.add(n.split("/").pop() || n);
    }
    return allInstalledLoras.filter((name) => {
      const n = name.replace(/\\/g, "/").toLowerCase();
      return !existingNorms.has(n) && !existingNorms.has(n.split("/").pop() || n);
    });
  }, [rows, allInstalledLoras]);

  const updateDraft = (loraName: string, patch: Partial<DraftCfg>) => {
    setDrafts((prev) => {
      const cur = prev[loraName] || {
        trigger_words: "",
        min_str: "",
        max_str: "",
        dirty: false,
        saving: false,
        savedOk: false,
        err: "",
      };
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
    if (minVal !== null && maxVal !== null && maxVal <= minVal) {
      updateDraft(loraName, { err: t("权重上限必须大于下限", "Max weight must be greater than Min") });
      return;
    }
    updateDraft(loraName, { saving: true, err: "", savedOk: false });
    try {
      await api.saveLoraConfig({
        lora_name: loraName,
        trigger_words: d.trigger_words.trim(),
        min_strength: minVal,
        max_strength: maxVal,
      });
      setRows((prev) =>
        prev.map((r) =>
          r.lora_name === loraName
            ? {
                ...r,
                trigger_words: d.trigger_words.trim(),
                config_min: minVal,
                config_max: maxVal,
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

  const handleAddInstalledLora = async () => {
    if (!addLoraName.trim()) return;
    setAddingLora(true);
    try {
      await api.saveLoraConfig({
        lora_name: addLoraName.trim(),
        trigger_words: "",
        min_strength: null,
        max_strength: null,
      });
      setAddLoraName("");
      loadData();
    } finally {
      setAddingLora(false);
    }
  };

  const filtered = rows.filter((r) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      r.lora_name.toLowerCase().includes(q) ||
      (r.trigger_words || "").toLowerCase().includes(q)
    );
  });

  return (
    <div className="flex-1 h-full overflow-y-auto p-6 bg-[#0b0d12]">
      <div className="max-w-7xl mx-auto space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-bold text-white flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-purple-400" />
              {t("LoRA 档案与触发词管理", "LoRA Archive & Trigger Manager")}
            </h1>
            <p className="text-xs text-zinc-400 mt-0.5">
              {t(
                "为任意 LoRA 配置触发词与推荐权重上下限（持久化入库）；启用该 LoRA 执行工作流时自动将触发词插入到 ------ 之后，无需手动粘贴",
                "Configure trigger words & weight bounds per LoRA in DB; enabled LoRAs auto-inject triggers right after ------ at execution time"
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {unconfiguredInstalledLoras.length > 0 && (
              <div className="flex items-center gap-1.5">
                <select
                  value={addLoraName}
                  onChange={(e) => setAddLoraName(e.target.value)}
                  className="h-9 max-w-[260px] px-2.5 rounded-lg bg-[#141722] border border-zinc-800 text-xs text-zinc-200 focus:outline-none focus:border-purple-500"
                >
                  <option value="">{t("添加本地未配置 LoRA...", "Add installed LoRA to configure...")}</option>
                  {unconfiguredInstalledLoras.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!addLoraName || addingLora}
                  onClick={handleAddInstalledLora}
                  className="h-9 px-3 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-xs font-medium text-white flex items-center gap-1 shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {t("添加配置", "Add")}
                </button>
              </div>
            )}
            <div className="relative w-64">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("筛选 LoRA 名称 / 触发词...", "Filter LoRA name / trigger...")}
                className="w-full h-9 pl-8 pr-3 rounded-lg bg-[#141722] border border-zinc-800 text-xs text-zinc-100 focus:outline-none focus:border-purple-500"
              />
            </div>
          </div>
        </div>

        {loading ? (
          <div className="py-16 text-center text-zinc-500 text-sm">{t("正在聚合 LoRA 档案...", "Aggregating LoRA archive...")}</div>
        ) : filtered.length === 0 ? (
          <div className="py-16 text-center text-zinc-500 text-sm">
            {t("暂无 LoRA 使用记录（可在右上角直接添加本地 LoRA 进行配置）", "No LoRA records yet (add any installed LoRA above)")}
          </div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {filtered.map((row) => {
              const short = row.lora_name.split(/[\\/]/).pop() || row.lora_name;
              const draft = drafts[row.lora_name] || {
                trigger_words: row.trigger_words || "",
                min_str: row.config_min !== null && row.config_min !== undefined ? String(row.config_min) : "",
                max_str: row.config_max !== null && row.config_max !== undefined ? String(row.config_max) : "",
                dirty: false,
                saving: false,
                savedOk: false,
                err: "",
              };
              const hasManagedTrigger = Boolean((row.trigger_words || "").trim());

              return (
                <div
                  key={row.lora_name}
                  className="p-4 rounded-2xl bg-[#131722] border border-zinc-800/90 hover:border-purple-500/40 transition-colors space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-purple-200 truncate flex items-center gap-2" title={row.lora_name}>
                        <span className="truncate">{short}</span>
                        {hasManagedTrigger && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-300 text-[10px] font-medium flex items-center gap-0.5 shrink-0">
                            <Zap className="w-2.5 h-2.5" />
                            {t("自动触发词", "Auto-Trigger")}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-zinc-500 truncate">{row.lora_name}</div>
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
                      <div className="flex-1 min-w-[180px] space-y-1">
                        <label className="text-[10px] text-zinc-400 flex items-center gap-1">
                          <Zap className="w-3 h-3 text-amber-400" />
                          {t("自动注入触发词（启用该 LoRA 时自动插在 ------ 之后）", "Auto Trigger Words (injected after ------ when enabled)")}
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
                        disabled={draft.saving || (!draft.dirty && !draft.err)}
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
                        {row.pick_rate}% ({row.pick_count})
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
                      {row.samples.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => onSelectAssetId(s.id)}
                          className="group relative aspect-square rounded-lg overflow-hidden bg-[#0a0c12] border border-zinc-800 hover:border-indigo-400"
                          title={t(`${s.filename} | 权重: ${s.strength_model}`, `${s.filename} | Weight: ${s.strength_model}`)}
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
    </div>
  );
};
