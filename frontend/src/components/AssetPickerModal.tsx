import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Images, Loader2, Search, Star, X } from "lucide-react";
import { api } from "../api";
import { useI18n } from "../i18n";
import type { AssetListItem } from "../types";

interface Props {
  onSelect: (asset: AssetListItem) => Promise<void> | void;
  onClose: () => void;
}

const PAGE_SIZE = 60;

export const AssetPickerModal: React.FC<Props> = ({ onSelect, onClose }) => {
  const { t } = useI18n();
  const [items, setItems] = useState<AssetListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [quickFilter, setQuickFilter] = useState<"all" | "pick" | "starred">("all");
  const [importingId, setImportingId] = useState<number | null>(null);
  const [colCount, setColCount] = useState(5);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingRef = useRef(false);
  const offsetRef = useRef(0);
  const hasMoreRef = useRef(true);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && importingId === null) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, importingId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateCols = () => {
      const w = el.clientWidth;
      if (w >= 1360) setColCount(6);
      else if (w >= 1060) setColCount(5);
      else if (w >= 800) setColCount(4);
      else if (w >= 540) setColCount(3);
      else setColCount(2);
    };
    updateCols();
    const ro = new ResizeObserver(updateCols);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fetchPage = useCallback(
    async (reset: boolean) => {
      if (loadingRef.current) return;
      if (!reset && !hasMoreRef.current) return;
      loadingRef.current = true;
      setLoading(true);
      const nextOffset = reset ? 0 : offsetRef.current;
      try {
        const res = await api.listAssets(
          {
            folder: "__ALL__",
            folderExact: false,
            mediaType: "image",
            search: debouncedSearch,
            lora: "",
            modelFamily: "",
            baseModel: "",
            workflowHash: "",
            recipeHash: "",
            tagId: null,
            minRating: quickFilter === "starred" ? 4 : 0,
            flag: quickFilter === "pick" ? "pick" : "",
            comfyVersion: "",
            showDeleted: false,
            showHidden: false,
            collapseRecipes: false,
            sort: "newest",
          },
          PAGE_SIZE,
          nextOffset
        );
        const fetched = res.items || [];
        setTotal(res.total || 0);
        if (reset) {
          setItems(fetched);
          offsetRef.current = fetched.length;
        } else {
          setItems((prev) => {
            const seen = new Set(prev.map((x) => x.id));
            const merged = [...prev];
            for (const f of fetched) {
              if (!seen.has(f.id)) merged.push(f);
            }
            return merged;
          });
          offsetRef.current = nextOffset + fetched.length;
        }
        hasMoreRef.current = offsetRef.current < (res.total || 0) && fetched.length > 0;
      } catch {
        hasMoreRef.current = false;
      } finally {
        loadingRef.current = false;
        setLoading(false);
      }
    },
    [debouncedSearch, quickFilter]
  );

  useEffect(() => {
    offsetRef.current = 0;
    hasMoreRef.current = true;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    fetchPage(true);
  }, [fetchPage]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && hasMoreRef.current && !loadingRef.current) {
          fetchPage(false);
        }
      },
      { root, rootMargin: "420px 0px" }
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [fetchPage, items.length]);

  // Shortest-column masonry distribution (stable on infinite-scroll appends)
  const columns = useMemo(() => {
    const cols: AssetListItem[][] = Array.from({ length: colCount }, () => []);
    const heights = new Array<number>(colCount).fill(0);
    for (const item of items) {
      let minIdx = 0;
      for (let i = 1; i < colCount; i++) {
        if (heights[i] < heights[minIdx]) minIdx = i;
      }
      cols[minIdx].push(item);
      const aspect = item.width > 0 && item.height > 0 ? item.height / item.width : 1.25;
      heights[minIdx] += Math.min(2.4, Math.max(0.5, aspect)) + 0.12;
    }
    return cols;
  }, [items, colCount]);

  const handlePick = async (asset: AssetListItem) => {
    if (importingId !== null) return;
    setImportingId(asset.id);
    try {
      await onSelect(asset);
      onClose();
    } finally {
      setImportingId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/80 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && importingId === null) onClose();
      }}
    >
      <div className="w-[94vw] max-w-[1440px] h-[88vh] bg-[#10131d] border border-zinc-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 border-b border-zinc-800 bg-[#141826] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5">
            <Images className="w-4 h-4 text-indigo-400" />
            <span className="text-sm font-semibold text-white">
              {t("从资产库选择图片", "Pick Image from Gallery")}
            </span>
            <span className="px-2 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 text-[11px] font-mono">
              {t(`共 ${total} 张`, `${total} images`)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center bg-[#0b0e16] p-0.5 rounded-lg border border-zinc-800 text-[11px]">
              {(
                [
                  ["all", t("全部最新", "Newest")],
                  ["pick", t("仅精选", "Picked")],
                  ["starred", t("★4+", "★4+")],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setQuickFilter(k)}
                  className={`px-2.5 py-1 rounded-md transition-colors ${
                    quickFilter === k ? "bg-indigo-600 text-white font-medium" : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="relative w-60">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("搜索文件名 / 目录 / 提示词...", "Search filename / folder / prompt...")}
                className="w-full h-8 pl-8 pr-3 rounded-lg bg-[#0b0e16] border border-zinc-700/90 focus:border-indigo-500 focus:outline-none text-xs text-zinc-100"
              />
            </div>

            <button
              type="button"
              disabled={importingId !== null}
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white disabled:opacity-40"
              title="Esc"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Infinite Masonry Grid */}
        <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto p-4 bg-[#090b11]">
          {items.length === 0 && !loading ? (
            <div className="py-20 text-center text-zinc-500 text-sm">
              {t("没有找到匹配的图片资产", "No matching image assets found")}
            </div>
          ) : (
            <div className="flex items-start gap-3">
              {columns.map((col, cIdx) => (
                <div key={cIdx} className="flex-1 min-w-0 flex flex-col gap-3">
                  {col.map((asset) => {
                    const isImporting = importingId === asset.id;
                    const aspect = asset.width > 0 && asset.height > 0 ? `${asset.width} / ${asset.height}` : "3 / 4";
                    return (
                      <button
                        key={asset.id}
                        type="button"
                        disabled={importingId !== null}
                        onClick={() => handlePick(asset)}
                        className="group relative w-full rounded-xl overflow-hidden bg-[#131722] border border-zinc-800/90 hover:border-indigo-400 hover:ring-2 hover:ring-indigo-500/40 transition-all text-left disabled:opacity-60"
                        title={`${asset.rel_path} (${asset.width}×${asset.height})`}
                      >
                        <div className="w-full overflow-hidden bg-[#0c0f17]" style={{ aspectRatio: aspect }}>
                          <img
                            src={asset.thumb_url}
                            alt={asset.filename}
                            loading="lazy"
                            className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                          />
                        </div>

                        {asset.rating > 0 && (
                          <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/75 text-[10px] text-amber-400 flex items-center gap-0.5">
                            <Star className="w-2.5 h-2.5 fill-amber-400" />
                            {asset.rating}
                          </span>
                        )}

                        <div className="absolute inset-x-0 bottom-0 px-2 py-1.5 bg-gradient-to-t from-black/90 via-black/60 to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-between gap-1.5">
                          <span className="text-[10px] text-zinc-100 truncate font-mono">{asset.filename}</span>
                          <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-[10px] text-white font-medium shrink-0 flex items-center gap-0.5">
                            <Check className="w-2.5 h-2.5" />
                            {t("选用", "Use")}
                          </span>
                        </div>

                        {isImporting && (
                          <div className="absolute inset-0 bg-black/70 flex items-center justify-center">
                            <div className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium flex items-center gap-1.5 shadow-lg">
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              {t("导入中...", "Importing...")}
                            </div>
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}

          {/* Infinite Scroll Sentinel */}
          <div ref={sentinelRef} className="py-5 flex items-center justify-center text-xs text-zinc-500">
            {loading ? (
              <span className="flex items-center gap-2 text-indigo-300">
                <Loader2 className="w-4 h-4 animate-spin" />
                {t("正在加载更多图片...", "Loading more images...")}
              </span>
            ) : items.length > 0 && items.length >= total ? (
              <span>{t(`已加载全部 ${items.length} 张图片`, `All ${items.length} images loaded`)}</span>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
