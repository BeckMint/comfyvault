import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Columns2,
  LayoutGrid,
  Link2,
  Link2Off,
  RotateCcw,
  SlidersHorizontal,
  Wand2,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import type { AssetDetail, AssetListItem, ReferenceImageEntry } from "../types";

interface Props {
  detail: AssetDetail | AssetListItem;
  onClose: () => void;
  onOpenRemix?: () => void;
}

interface ViewTransform {
  scale: number;
  tx: number;
  ty: number;
}

const DEFAULT_VIEW: ViewTransform = { scale: 1, tx: 0, ty: 0 };
const MIN_SCALE = 1;
const MAX_SCALE = 12;

interface ZoomPanImageProps {
  src: string;
  alt: string;
  view: ViewTransform;
  onChangeView: (next: ViewTransform) => void;
  onImageLoad?: (el: HTMLImageElement) => void;
}

const ZoomPanImage: React.FC<ZoomPanImageProps> = ({
  src,
  alt,
  view,
  onChangeView,
  onImageLoad,
}) => {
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

  // Non-passive wheel listener for smooth cursor-anchored zoom
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = viewRef.current;
      const rect = el.getBoundingClientRect();
      // Pointer offset relative to viewport center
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
    const nextTx = px - px * targetScale;
    const nextTy = py - py * targetScale;
    onChangeView(clampTransform(targetScale, nextTx, nextTy));
  };

  const isZoomed = view.scale > 1.01;

  return (
    <div
      ref={containerRef}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
      className={`relative flex-1 min-h-0 flex items-center justify-center p-2 overflow-hidden select-none ${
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
        onLoad={(e) => onImageLoad?.(e.currentTarget)}
        style={{
          transform: `translate3d(${view.tx}px, ${view.ty}px, 0) scale(${view.scale})`,
          transformOrigin: "center center",
          willChange: "transform",
        }}
        className="max-w-full max-h-full object-contain rounded-lg pointer-events-none select-none"
      />
      {isZoomed && (
        <div className="absolute bottom-2.5 right-2.5 px-2 py-0.5 rounded-md bg-black/75 border border-zinc-700/80 text-[11px] font-mono text-zinc-200 pointer-events-none">
          {Math.round(view.scale * 100)}%
        </div>
      )}
    </div>
  );
};

export const RefCompareModal: React.FC<Props> = ({ detail, onClose, onOpenRemix }) => {
  const { t } = useI18n();

  const refList = useMemo<ReferenceImageEntry[]>(() => {
    if (detail.reference_images && detail.reference_images.length > 0) {
      return detail.reference_images;
    }
    if (detail.reference_image_url) {
      return [
        {
          url: detail.reference_image_url,
          label: t("反推参考原图", "Reference Image"),
          source: "reverse_prompt",
          filename: detail.reference_image || "",
        },
      ];
    }
    return [];
  }, [detail.reference_images, detail.reference_image_url, detail.reference_image, t]);

  const isMulti = refList.length > 1;
  const [mode, setMode] = useState<"grid" | "split" | "slider">(isMulti ? "grid" : "split");
  const [activeRefIdx, setActiveRefIdx] = useState(0);
  const [sliderPos, setSliderPos] = useState(50);
  const [syncZoom, setSyncZoom] = useState(false);
  const [views, setViews] = useState<Record<string, ViewTransform>>({});
  const [refDimsMap, setRefDimsMap] = useState<Record<string, { w: number; h: number }>>({});

  useEffect(() => {
    setMode(refList.length > 1 ? "grid" : "split");
    setActiveRefIdx(0);
    setViews({});
  }, [detail.id, refList.length]);

  useEffect(() => {
    window.dispatchEvent(new CustomEvent("comfyvault:pause-bg-videos"));
  }, [detail.id]);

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

  const resetAllViews = useCallback(() => {
    setViews({});
  }, []);

  if (refList.length === 0) return null;

  const activeRef = refList[Math.min(activeRefIdx, refList.length - 1)] || refList[0];
  const activeRefDims = refDimsMap[activeRef.url] || null;
  const totalGridTiles = refList.length + 1;

  const gridColsClass =
    totalGridTiles <= 2
      ? "grid-cols-1 md:grid-cols-2"
      : totalGridTiles === 3
      ? "grid-cols-1 md:grid-cols-3"
      : totalGridTiles === 4
      ? "grid-cols-1 sm:grid-cols-2"
      : totalGridTiles <= 6
      ? "grid-cols-2 lg:grid-cols-3"
      : "grid-cols-2 md:grid-cols-3 lg:grid-cols-4";

  const recordRefDims = (url: string, el: HTMLImageElement) => {
    if (el.naturalWidth > 0 && el.naturalHeight > 0) {
      setRefDimsMap((prev) => {
        const cur = prev[url];
        if (cur && cur.w === el.naturalWidth && cur.h === el.naturalHeight) return prev;
        return { ...prev, [url]: { w: el.naturalWidth, h: el.naturalHeight } };
      });
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-3"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-[96vw] max-w-[1720px] h-[92vh] bg-[#0e111a] border border-zinc-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-2.5 border-b border-zinc-800 flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[#111521]">
          <div className="flex items-center gap-2.5 min-w-0">
            {isMulti ? (
              <LayoutGrid className="w-4 h-4 text-amber-400 shrink-0" />
            ) : (
              <Columns2 className="w-4 h-4 text-indigo-400 shrink-0" />
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <div className="text-xs font-semibold text-zinc-100 truncate">
                  {isMulti
                    ? t(
                        `多参考图 vs 生成成品 · ${totalGridTiles} 宫格对比（${refList.length} 张参考图 + 1 张成品）`,
                        `Multi-Reference vs Output · ${totalGridTiles}-Tile Grid (${refList.length} refs + output)`
                      )
                    : t("参考原图 vs 生成成品 分屏对比", "Reference vs Generated Split Comparison")}
                </div>
                {detail.openpose_info?.used ? (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-fuchsia-500/20 border border-fuchsia-400/50 text-fuchsia-200 text-[10px] font-semibold shrink-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-fuchsia-400" />
                    {t("已启用 OpenPose 骨架控姿", "OpenPose Control")}
                    {detail.openpose_info.strength != null && (
                      <span className="font-mono text-fuchsia-300">
                        · {detail.openpose_info.strength.toFixed(2)}
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-zinc-800/80 border border-zinc-700/80 text-zinc-400 text-[10px] shrink-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-zinc-500" />
                    {t("未启用骨架控姿", "No OpenPose Control")}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-zinc-400 truncate">
                {detail.filename}
                {detail.workflow_name ? ` · ${detail.workflow_name}` : ""}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Reference picker when in 1v1 mode with multiple references */}
            {isMulti && mode !== "grid" && (
              <div className="flex items-center gap-1 rounded-lg bg-[#0a0d14] border border-zinc-800 p-0.5 text-[11px]">
                {refList.map((r, idx) => (
                  <button
                    key={r.url}
                    type="button"
                    onClick={() => setActiveRefIdx(idx)}
                    title={r.label || r.filename}
                    className={`px-2 py-1 rounded-md font-medium transition-colors ${
                      idx === activeRefIdx ? "bg-amber-500/85 text-black" : "text-zinc-400 hover:text-zinc-100"
                    }`}
                  >
                    {t(`参考${idx + 1}`, `Ref ${idx + 1}`)}
                  </button>
                ))}
              </div>
            )}

            {/* Mode Switcher */}
            <div className="flex items-center rounded-lg bg-[#0a0d14] border border-zinc-800 p-0.5 text-[11px]">
              {isMulti && (
                <button
                  type="button"
                  onClick={() => setMode("grid")}
                  className={`px-2.5 py-1 rounded-md flex items-center gap-1 font-medium transition-colors ${
                    mode === "grid" ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-100"
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5" />
                  {t(`${totalGridTiles}宫格`, `${totalGridTiles}-Grid`)}
                </button>
              )}
              <button
                type="button"
                onClick={() => setMode("split")}
                className={`px-2.5 py-1 rounded-md flex items-center gap-1 font-medium transition-colors ${
                  mode === "split" ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-100"
                }`}
              >
                <Columns2 className="w-3.5 h-3.5" />
                {t("左右分屏", "Side-by-Side")}
              </button>
              {detail.media_type !== "video" && (
                <button
                  type="button"
                  onClick={() => setMode("slider")}
                  className={`px-2.5 py-1 rounded-md flex items-center gap-1 font-medium transition-colors ${
                    mode === "slider" ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-100"
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  {t("滑块叠加", "Overlay Slider")}
                </button>
              )}
            </div>

            {mode !== "slider" && (
              <>
                <button
                  type="button"
                  onClick={() => setSyncZoom((v) => !v)}
                  title={
                    syncZoom
                      ? t("当前为同步缩放平移（点击切换为各图独立缩放）", "Synced zoom & pan active (click for independent zoom)")
                      : t("当前为各图独立滚轮缩放平移（点击开启双图同步缩放）", "Independent zoom & pan (click to sync all panes)")
                  }
                  className={`px-2.5 py-1.5 rounded-lg border text-[11px] flex items-center gap-1 transition-colors ${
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
                    onClick={resetAllViews}
                    className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-[11px] text-zinc-200 flex items-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    {t("还原缩放", "Reset")}
                  </button>
                )}
              </>
            )}

            {onOpenRemix && ("has_raw_prompt" in detail ? detail.has_raw_prompt : true) && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenRemix();
                }}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-[11px] font-semibold text-white flex items-center gap-1.5"
              >
                <Wand2 className="w-3.5 h-3.5" />
                {t("微调此图", "Remix Output")}
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white"
              title="Esc"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Comparison Viewport */}
        {mode === "grid" ? (
          /* N-Grid Mode: Ref 1 .. Ref K, Output Last */
          <div
            className={`flex-1 min-h-0 overflow-y-auto p-3 grid ${gridColsClass} gap-3 bg-[#07090e] auto-rows-[minmax(260px,1fr)]`}
          >
            {refList.map((refItem, idx) => {
              const dims = refDimsMap[refItem.url];
              const paneKey = `grid-ref-${idx}`;
              return (
                <div
                  key={`${refItem.url}-${idx}`}
                  className="rounded-xl border border-zinc-800 bg-[#0d111a] flex flex-col min-h-0 overflow-hidden"
                >
                  <div className="px-3 py-1.5 bg-[#121725] border-b border-zinc-800/80 flex items-center justify-between gap-2 text-[11px] shrink-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`px-2 py-0.5 rounded font-semibold shrink-0 border ${
                          refItem.source === "openpose"
                            ? "bg-fuchsia-500/20 border-fuchsia-400/50 text-fuchsia-200"
                            : "bg-amber-500/15 border-amber-500/40 text-amber-200"
                        }`}
                      >
                        {refItem.source === "openpose"
                          ? t("OpenPose 骨架", "OpenPose")
                          : t(`参考图 ${idx + 1}`, `Ref ${idx + 1}`)}
                      </span>
                      <span className="text-zinc-300 truncate" title={refItem.label || refItem.filename}>
                        {refItem.label || refItem.filename}
                      </span>
                    </div>
                    {dims && (
                      <span className="text-zinc-400 font-mono shrink-0">
                        {dims.w}×{dims.h}
                      </span>
                    )}
                  </div>
                  <div className="flex-1 min-h-0 flex bg-[#07090e]">
                    <ZoomPanImage
                      src={refItem.url}
                      alt={refItem.label || `Reference ${idx + 1}`}
                      view={getView(paneKey)}
                      onChangeView={(next) => setViewFor(paneKey, next)}
                      onImageLoad={(el) => recordRefDims(refItem.url, el)}
                    />
                  </div>
                </div>
              );
            })}

            {/* Last tile: Generated Output */}
            <div className="rounded-xl border border-indigo-500/60 ring-1 ring-indigo-500/30 bg-[#0d111a] flex flex-col min-h-0 overflow-hidden">
              <div className="px-3 py-1.5 bg-indigo-950/50 border-b border-indigo-500/30 flex items-center justify-between gap-2 text-[11px] shrink-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="px-2 py-0.5 rounded bg-indigo-500/25 border border-indigo-400/50 text-indigo-100 font-semibold shrink-0">
                    {t("成品图", "Output")}
                  </span>
                  <span className="text-zinc-200 truncate" title={detail.filename}>
                    {detail.filename}
                  </span>
                </div>
                <span className="text-indigo-200/80 font-mono shrink-0">
                  {detail.width}×{detail.height}
                </span>
              </div>
              <div className="flex-1 min-h-0 flex bg-[#07090e]">
                {detail.media_type === "video" ? (
                  <div className="flex-1 min-h-0 flex items-center justify-center p-2 overflow-hidden">
                    <video
                      src={detail.media_url}
                      controls
                      autoPlay
                      playsInline
                      className="max-w-full max-h-full object-contain rounded-lg"
                    />
                  </div>
                ) : (
                  <ZoomPanImage
                    src={detail.media_url}
                    alt={detail.filename}
                    view={getView("grid-out")}
                    onChangeView={(next) => setViewFor("grid-out", next)}
                  />
                )}
              </div>
            </div>
          </div>
        ) : mode === "split" ? (
          /* Side-by-Side Split Mode */
          <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-zinc-800 bg-[#07090e]">
            {/* Left: Reference Image */}
            <div className="relative flex flex-col min-h-0 overflow-hidden">
              <div className="px-3 py-1.5 bg-[#0d111a]/90 border-b border-zinc-800/80 flex items-center justify-between gap-2 text-[11px] shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-200 font-semibold shrink-0">
                    {isMulti
                      ? t(`左 · 参考图 ${activeRefIdx + 1}`, `Left · Ref ${activeRefIdx + 1}`)
                      : t("左 · 参考原图", "Left · Reference Image")}
                  </span>
                  {activeRef.label && (
                    <span className="text-zinc-400 truncate" title={activeRef.label}>
                      {activeRef.label}
                    </span>
                  )}
                </div>
                {activeRefDims && (
                  <span className="text-zinc-400 font-mono shrink-0">
                    {activeRefDims.w}×{activeRefDims.h}
                  </span>
                )}
              </div>
              <ZoomPanImage
                src={activeRef.url}
                alt={activeRef.label || "Reference"}
                view={getView("split-left")}
                onChangeView={(next) => setViewFor("split-left", next)}
                onImageLoad={(el) => recordRefDims(activeRef.url, el)}
              />
            </div>

            {/* Right: Generated Image */}
            <div className="relative flex flex-col min-h-0 overflow-hidden">
              <div className="px-3 py-1.5 bg-[#0d111a]/90 border-b border-zinc-800/80 flex items-center justify-between text-[11px] shrink-0">
                <span className="px-2 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/45 text-indigo-200 font-semibold">
                  {t("右 · 生成成品图", "Right · Generated Output")}
                </span>
                <span className="text-zinc-400 font-mono">
                  {detail.width}×{detail.height}
                </span>
              </div>
              {detail.media_type === "video" ? (
                <div className="flex-1 min-h-0 flex items-center justify-center p-2 overflow-hidden">
                  <video
                    src={detail.media_url}
                    controls
                    autoPlay
                    playsInline
                    className="max-w-full max-h-full object-contain rounded-lg"
                  />
                </div>
              ) : (
                <ZoomPanImage
                  src={detail.media_url}
                  alt={detail.filename}
                  view={getView("split-right")}
                  onChangeView={(next) => setViewFor("split-right", next)}
                />
              )}
            </div>
          </div>
        ) : (
          /* Interactive Overlay Slider Mode */
          <div className="flex-1 min-h-0 flex flex-col items-center justify-center bg-[#07090e] p-4 overflow-hidden">
            <div className="relative max-w-full max-h-full flex items-center justify-center select-none overflow-hidden rounded-xl border border-zinc-800">
              {/* Base: Generated Image */}
              <img
                src={detail.media_url}
                alt={detail.filename}
                className="max-w-[88vw] max-h-[76vh] object-contain block pointer-events-none"
              />
              {/* Clipped Overlay: Reference Image */}
              <div
                className="absolute inset-0 overflow-hidden pointer-events-none"
                style={{ clipPath: `inset(0 ${100 - sliderPos}% 0 0)` }}
              >
                <img
                  src={activeRef.url}
                  alt={activeRef.label || "Reference"}
                  onLoad={(e) => recordRefDims(activeRef.url, e.currentTarget)}
                  className="w-full h-full object-contain block"
                />
              </div>
              {/* Divider Line */}
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-white/90 shadow-[0_0_10px_rgba(0,0,0,0.9)] pointer-events-none"
                style={{ left: `${sliderPos}%` }}
              >
                <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-indigo-600 border-2 border-white text-white flex items-center justify-center shadow-lg text-[10px] font-bold">
                  ⇄
                </div>
              </div>
              <span className="absolute top-3 left-3 px-2 py-0.5 rounded bg-black/70 border border-amber-500/40 text-amber-200 text-[11px] font-semibold pointer-events-none">
                {isMulti ? t(`参考图 ${activeRefIdx + 1}`, `Ref ${activeRefIdx + 1}`) : t("参考原图", "Reference")}
              </span>
              <span className="absolute top-3 right-3 px-2 py-0.5 rounded bg-black/70 border border-indigo-500/40 text-indigo-200 text-[11px] font-semibold pointer-events-none">
                {t("生成成品", "Generated")}
              </span>
              <input
                type="range"
                min={0}
                max={100}
                value={sliderPos}
                onChange={(e) => setSliderPos(Number(e.target.value))}
                className="absolute inset-0 w-full h-full opacity-0 cursor-ew-resize"
                aria-label="Compare slider"
              />
            </div>
            <div className="mt-2 text-[11px] text-zinc-400">
              {t("左右拖动画面中的分隔线，实时对比构图、姿势与细节差异", "Drag horizontally across the image to compare composition, pose, and details")}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
