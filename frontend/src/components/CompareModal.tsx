import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Columns2,
  GitCompare,
  Link2,
  Link2Off,
  RotateCcw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { api, formatTime } from "../api";
import { useI18n } from "../i18n";
import type { AssetDetail } from "../types";
import { diffPromptText } from "../utils/diff";

interface Props {
  assetIds: [number, number];
  onClose: () => void;
}

interface ViewTransform {
  scale: number;
  tx: number;
  ty: number;
}

const DEFAULT_VIEW: ViewTransform = { scale: 1, tx: 0, ty: 0 };
const MIN_SCALE = 1;
const MAX_SCALE = 12;

interface ZoomPanTileProps {
  src: string;
  alt: string;
  view: ViewTransform;
  onChangeView: (next: ViewTransform) => void;
}

const ZoomPanTile: React.FC<ZoomPanTileProps> = ({ src, alt, view, onChangeView }) => {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<ViewTransform>(view);
  viewRef.current = view;

  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    baseTx: number;
    baseTy: number;
  }>({ active: false, startX: 0, startY: 0, baseTx: 0, baseTy: 0 });
  const [dragging, setDragging] = useState(false);

  const clampTransform = useCallback((scale: number, tx: number, ty: number): ViewTransform => {
    const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
    if (s <= 1.001) {
      return { scale: 1, tx: 0, ty: 0 };
    }
    const el = containerRef.current;
    if (!el) return { scale: s, tx, ty };
    const maxX = (el.clientWidth * (s - 1)) / 2 + 80;
    const maxY = (el.clientHeight * (s - 1)) / 2 + 80;
    return {
      scale: s,
      tx: Math.min(maxX, Math.max(-maxX, tx)),
      ty: Math.min(maxY, Math.max(-maxY, ty)),
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = viewRef.current;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - (rect.left + rect.width / 2);
      const py = e.clientY - (rect.top + rect.height / 2);

      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, cur.scale * factor));
      if (Math.abs(nextScale - cur.scale) < 0.0001) return;

      const ratio = nextScale / cur.scale;
      const nextTx = px - (px - cur.tx) * ratio;
      const nextTy = py - (py - cur.ty) * ratio;
      onChangeView(clampTransform(nextScale, nextTx, nextTy));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [clampTransform, onChangeView]);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (viewRef.current.scale <= 1.001) return;
    e.preventDefault();
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      baseTx: viewRef.current.tx,
      baseTy: viewRef.current.ty,
    };
    setDragging(true);
  };

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current.active) return;
      const dx = e.clientX - dragRef.current.startX;
      const dy = e.clientY - dragRef.current.startY;
      const cur = viewRef.current;
      onChangeView(clampTransform(cur.scale, dragRef.current.baseTx + dx, dragRef.current.baseTy + dy));
    };
    const onUp = () => {
      dragRef.current.active = false;
      setDragging(false);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging, clampTransform, onChangeView]);

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const cur = viewRef.current;
    if (cur.scale > 1.05) {
      onChangeView(DEFAULT_VIEW);
      return;
    }
    const el = containerRef.current;
    if (!el) {
      onChangeView({ scale: 2.5, tx: 0, ty: 0 });
      return;
    }
    const rect = el.getBoundingClientRect();
    const px = e.clientX - (rect.left + rect.width / 2);
    const py = e.clientY - (rect.top + rect.height / 2);
    const targetScale = 2.5;
    onChangeView(clampTransform(targetScale, px - px * targetScale, py - py * targetScale));
  };

  const isZoomed = view.scale > 1.01;

  return (
    <div
      ref={containerRef}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
      className={`relative w-full overflow-hidden select-none bg-[#07090e] ${
        isZoomed ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in"
      }`}
      title={t(
        "滚轮缩放 · 左键拖拽平移 · 双击切换放大/还原",
        "Scroll to zoom · Left-drag to pan · Double-click to zoom/reset"
      )}
    >
      <img
        src={src}
        alt={alt}
        draggable={false}
        style={{
          transform: `translate3d(${view.tx}px, ${view.ty}px, 0) scale(${view.scale})`,
          transformOrigin: "center center",
          willChange: "transform",
        }}
        className="w-full h-auto block pointer-events-none select-none"
      />
      {isZoomed && (
        <div className="absolute bottom-2.5 right-2.5 px-2 py-0.5 rounded-md bg-black/75 border border-zinc-700/80 text-[11px] font-mono text-zinc-200 pointer-events-none">
          {Math.round(view.scale * 100)}%
        </div>
      )}
    </div>
  );
};

export const CompareModal: React.FC<Props> = ({ assetIds, onClose }) => {
  const { t } = useI18n();
  const [a, setA] = useState<AssetDetail | null>(null);
  const [b, setB] = useState<AssetDetail | null>(null);
  const [mode, setMode] = useState<"side" | "slider">("side");
  const [splitPct, setSplitPct] = useState(50);
  const [syncZoom, setSyncZoom] = useState(true);
  const [views, setViews] = useState<Record<string, ViewTransform>>({});

  useEffect(() => {
    window.dispatchEvent(new CustomEvent("comfyvault:pause-bg-videos"));
    setViews({});
    Promise.all([api.getAssetDetail(assetIds[0]), api.getAssetDetail(assetIds[1])]).then(([da, db]) => {
      setA(da);
      setB(db);
    });
  }, [assetIds[0], assetIds[1]]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const getView = useCallback(
    (key: string): ViewTransform => {
      if (syncZoom) return views.__sync__ || DEFAULT_VIEW;
      return views[key] || DEFAULT_VIEW;
    },
    [syncZoom, views]
  );

  const setViewFor = useCallback(
    (key: string, next: ViewTransform) => {
      if (syncZoom) {
        setViews((prev) => ({ ...prev, __sync__: next }));
      } else {
        setViews((prev) => ({ ...prev, [key]: next }));
      }
    },
    [syncZoom]
  );

  const hasAnyZoom = useMemo(
    () => Object.values(views).some((v) => v && v.scale > 1.01),
    [views]
  );

  const promptDiff = useMemo(() => {
    if (!a || !b) return [];
    const textA = a.prompts.map((p) => `[${p.node_title}] ${p.text}`).join("\n");
    const textB = b.prompts.map((p) => `[${p.node_title}] ${p.text}`).join("\n");
    return diffPromptText(textA, textB);
  }, [a, b]);

  const loraDiffRows = useMemo(() => {
    if (!a || !b) return [];
    const mapA = new Map(a.loras.map((l) => [l.name, l]));
    const mapB = new Map(b.loras.map((l) => [l.name, l]));
    const allNames = Array.from(new Set([...mapA.keys(), ...mapB.keys()]));
    return allNames.map((name) => {
      const la = mapA.get(name);
      const lb = mapB.get(name);
      const valA = la ? (la.enabled ? `${la.strength_model}` : t("关闭", "Off")) : t("未使用", "Unused");
      const valB = lb ? (lb.enabled ? `${lb.strength_model}` : t("关闭", "Off")) : t("未使用", "Unused");
      return { name, valA, valB, changed: valA !== valB };
    });
  }, [a, b, t]);

  const paramRows = useMemo(() => {
    if (!a || !b) return [];
    const rows: Array<[string, string, string]> = [
      [t("生成时间", "Created"), formatTime(a.created_at), formatTime(b.created_at)],
      [t("底模", "Base Model"), a.base_model?.split("/").pop() || "-", b.base_model?.split("/").pop() || "-"],
      [t("工作流", "Workflow"), a.workflow_name || "-", b.workflow_name || "-"],
      [t("ComfyUI 版本", "ComfyUI Version"), a.comfy_version || "-", b.comfy_version || "-"],
      [t("分辨率", "Resolution"), `${a.width}×${a.height}`, `${b.width}×${b.height}`],
      ["Seed", String(a.params.seed ?? "-"), String(b.params.seed ?? "-")],
      ["Steps", String(a.params.steps ?? "-"), String(b.params.steps ?? "-")],
      ["CFG / Guidance", String(a.params.cfg ?? a.params.guidance ?? "-"), String(b.params.cfg ?? b.params.guidance ?? "-")],
      ["Sampler", String(a.params.sampler ?? "-"), String(b.params.sampler ?? "-")],
      ["Scheduler", String(a.params.scheduler ?? "-"), String(b.params.scheduler ?? "-")],
    ];
    return rows;
  }, [a, b, t]);

  if (!a || !b) {
    return (
      <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center text-zinc-300 text-sm">
        {t("正在加载 A/B 对比数据...", "Loading A/B comparison data...")}
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-3"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-[96vw] max-w-[1720px] h-[94vh] bg-[#10131c] border border-zinc-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3 border-b border-zinc-800 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5">
            <GitCompare className="w-4 h-4 text-indigo-400" />
            <span className="text-sm font-semibold text-white">
              {t("A/B 视觉对比 & 参数/提示词 Diff", "A/B Visual Compare & Params/Prompt Diff")}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {a.media_type === "image" && b.media_type === "image" && (
              <div className="flex bg-zinc-900 p-0.5 rounded-lg border border-zinc-800 text-xs">
                <button
                  type="button"
                  onClick={() => setMode("side")}
                  className={`px-2.5 py-1 rounded flex items-center gap-1 ${
                    mode === "side" ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-100"
                  }`}
                >
                  <Columns2 className="w-3.5 h-3.5" /> {t("并排对比", "Side by Side")}
                </button>
                <button
                  type="button"
                  onClick={() => setMode("slider")}
                  className={`px-2.5 py-1 rounded flex items-center gap-1 ${
                    mode === "slider" ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-100"
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" /> {t("卷帘滑块", "Split Slider")}
                </button>
              </div>
            )}

            {mode === "side" && a.media_type === "image" && b.media_type === "image" && (
              <>
                <button
                  type="button"
                  onClick={() => setSyncZoom((v) => !v)}
                  title={
                    syncZoom
                      ? t("当前为双图同步缩放平移（点击切换为独立缩放）", "Synced zoom & pan active (click for independent)")
                      : t("当前为各图独立缩放平移（点击开启双图同步缩放）", "Independent zoom & pan (click to sync both panes)")
                  }
                  className={`px-2.5 py-1.5 rounded-lg border text-xs flex items-center gap-1 transition-colors ${
                    syncZoom
                      ? "bg-emerald-600/25 border-emerald-500/50 text-emerald-200"
                      : "bg-zinc-800 hover:bg-zinc-700 border-zinc-700 text-zinc-200"
                  }`}
                >
                  {syncZoom ? <Link2 className="w-3.5 h-3.5" /> : <Link2Off className="w-3.5 h-3.5" />}
                  {syncZoom ? t("同步缩放", "Synced") : t("独立缩放", "Independent")}
                </button>
                {hasAnyZoom && (
                  <button
                    type="button"
                    onClick={() => setViews({})}
                    className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-xs text-zinc-200 flex items-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    {t("还原缩放", "Reset")}
                  </button>
                )}
              </>
            )}

            <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {/* Visual Comparison */}
          {mode === "side" ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
              {[
                { key: "side-a", label: t("A (基准)", "A (Base)"), item: a, badge: "bg-rose-500/20 text-rose-300 border-rose-500/40" },
                { key: "side-b", label: t("B (对照)", "B (Compare)"), item: b, badge: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40" },
              ].map(({ key, label, item, badge }) => (
                <div key={item.id} className="rounded-xl bg-[#090b10] border border-zinc-800 overflow-hidden flex flex-col">
                  <div className="px-3 py-1.5 bg-[#151926] border-b border-zinc-800 flex items-center justify-between gap-2 text-xs shrink-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`px-2 py-0.5 rounded border text-[11px] font-medium shrink-0 ${badge}`}>{label}</span>
                      <span className="text-zinc-300 truncate" title={item.filename}>{item.filename}</span>
                    </div>
                    <span className="text-zinc-500 font-mono text-[11px] shrink-0">
                      {item.width}×{item.height}
                    </span>
                  </div>
                  {item.media_type === "video" ? (
                    <video src={item.media_url} controls autoPlay muted playsInline className="w-full h-auto block" />
                  ) : (
                    <ZoomPanTile
                      src={item.media_url}
                      alt={item.filename}
                      view={getView(key)}
                      onChangeView={(next) => setViewFor(key, next)}
                    />
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3">
              <div className="relative w-full max-w-[1000px] bg-[#090b10] rounded-xl overflow-hidden border border-zinc-800 select-none">
                <img src={b.media_url} alt={b.filename} className="w-full h-auto block pointer-events-none" />
                <div
                  className="absolute inset-0 overflow-hidden pointer-events-none"
                  style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                >
                  <img src={a.media_url} alt={a.filename} className="w-full h-full object-contain block" />
                </div>
                <div
                  className="absolute top-0 bottom-0 w-0.5 bg-indigo-400 shadow-[0_0_8px_#818cf8] pointer-events-none"
                  style={{ left: `${splitPct}%` }}
                >
                  <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-indigo-600 border-2 border-white text-white flex items-center justify-center shadow-lg text-[10px] font-bold">
                    ⇄
                  </div>
                </div>
                <span className="absolute top-2.5 left-2.5 px-2 py-0.5 rounded bg-black/75 text-[11px] text-rose-300 pointer-events-none">
                  A: {a.filename}
                </span>
                <span className="absolute top-2.5 right-2.5 px-2 py-0.5 rounded bg-black/75 text-[11px] text-emerald-300 pointer-events-none">
                  B: {b.filename}
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={splitPct}
                  onChange={(e) => setSplitPct(Number(e.target.value))}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-ew-resize"
                  aria-label="Compare slider"
                />
              </div>
              <div className="text-[11px] text-zinc-400">
                {t("直接在画面上左右拖动即可实时对比 A / B 差异", "Drag horizontally across the image to compare A vs B")}
              </div>
            </div>
          )}

          {/* Prompt Diff */}
          <div className="rounded-xl bg-[#141824] border border-zinc-800 overflow-hidden">
            <div className="px-4 py-2 bg-[#191e2d] border-b border-zinc-800 flex items-center justify-between text-xs">
              <span className="font-semibold text-zinc-200">{t("提示词差异高亮 (A → B)", "Prompt Diff Highlight (A → B)")}</span>
              <div className="flex items-center gap-3 text-[11px]">
                <span className="text-rose-300 bg-rose-500/20 px-1.5 py-0.5 rounded line-through">{t("A 中有 / B 删除", "Removed in B")}</span>
                <span className="text-emerald-300 bg-emerald-500/20 px-1.5 py-0.5 rounded">{t("B 中新增", "Added in B")}</span>
              </div>
            </div>
            <div className="p-4 text-xs leading-relaxed whitespace-pre-wrap break-words font-sans max-h-56 overflow-y-auto">
              {promptDiff.map((tok, i) => {
                if (tok.type === "added") {
                  return (
                    <span key={i} className="bg-emerald-500/25 text-emerald-200 px-0.5 rounded">
                      {tok.text}
                    </span>
                  );
                }
                if (tok.type === "removed") {
                  return (
                    <span key={i} className="bg-rose-500/25 text-rose-200 line-through px-0.5 rounded">
                      {tok.text}
                    </span>
                  );
                }
                return (
                  <span key={i} className="text-zinc-400">
                    {tok.text}
                  </span>
                );
              })}
            </div>
          </div>

          {/* LoRA & Param Diff Tables */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-xl bg-[#141824] border border-zinc-800 overflow-hidden">
              <div className="px-4 py-2 bg-[#191e2d] border-b border-zinc-800 text-xs font-semibold text-purple-300">
                {t("LoRA 权重对比", "LoRA Weight Comparison")}
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-zinc-500 border-b border-zinc-800 text-left">
                    <th className="py-2 px-3">LoRA</th>
                    <th className="py-2 px-3">A</th>
                    <th className="py-2 px-3">B</th>
                  </tr>
                </thead>
                <tbody>
                  {loraDiffRows.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-4 text-center text-zinc-500">
                        {t("两者均未挂载 LoRA", "Neither asset uses any LoRA")}
                      </td>
                    </tr>
                  ) : (
                    loraDiffRows.map((r) => (
                      <tr
                        key={r.name}
                        className={`border-b border-zinc-800/60 ${r.changed ? "bg-amber-500/10" : ""}`}
                      >
                        <td className="py-1.5 px-3 text-zinc-200 truncate max-w-[200px]" title={r.name}>
                          {r.name.split("/").pop()}
                        </td>
                        <td className="py-1.5 px-3 font-mono text-rose-200">{r.valA}</td>
                        <td className="py-1.5 px-3 font-mono text-emerald-200">{r.valB}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="rounded-xl bg-[#141824] border border-zinc-800 overflow-hidden">
              <div className="px-4 py-2 bg-[#191e2d] border-b border-zinc-800 text-xs font-semibold text-sky-300">
                {t("核心参数对比", "Core Parameters Comparison")}
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-zinc-500 border-b border-zinc-800 text-left">
                    <th className="py-2 px-3">{t("参数项", "Parameter")}</th>
                    <th className="py-2 px-3">A</th>
                    <th className="py-2 px-3">B</th>
                  </tr>
                </thead>
                <tbody>
                  {paramRows.map(([k, va, vb]) => {
                    const diff = va !== vb;
                    return (
                      <tr key={k} className={`border-b border-zinc-800/60 ${diff ? "bg-amber-500/10" : ""}`}>
                        <td className="py-1.5 px-3 text-zinc-400">{k}</td>
                        <td className="py-1.5 px-3 font-mono text-zinc-200 truncate max-w-[160px]" title={va}>
                          {va}
                        </td>
                        <td className="py-1.5 px-3 font-mono text-zinc-200 truncate max-w-[160px]" title={vb}>
                          {vb}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
