import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  Check,
  FlipHorizontal2,
  Loader2,
  RotateCcw,
  Search,
  Sliders,
  Sparkles,
  User,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";

interface PoseLibraryItem {
  id: string;
  name: string;
  category: string;
  repo: string;
  json_url: string;
  preview_url: string | null;
}

interface Props {
  onApply: (file: File, poseName: string, viewpointHint?: string) => void | Promise<void>;
  onClose: () => void;
}

const BONE_OPTIONS: Array<{ id: string; zh: string; en: string }> = [
  { id: "__model__", zh: "整体朝向", en: "Whole Body" },
  { id: "pelvis", zh: "骨盆 / 躯干根", en: "Pelvis" },
  { id: "spine_01", zh: "腰部 (Spine 1)", en: "Lower Spine" },
  { id: "spine_02", zh: "胸椎 (Spine 2)", en: "Mid Spine" },
  { id: "neck_01", zh: "颈部", en: "Neck" },
  { id: "head", zh: "头部", en: "Head" },
  { id: "upperarm_l", zh: "左大臂", en: "Left Upper Arm" },
  { id: "lowerarm_l", zh: "左小臂", en: "Left Forearm" },
  { id: "hand_l", zh: "左手腕", en: "Left Hand" },
  { id: "upperarm_r", zh: "右大臂", en: "Right Upper Arm" },
  { id: "lowerarm_r", zh: "右小臂", en: "Right Forearm" },
  { id: "hand_r", zh: "右手腕", en: "Right Hand" },
  { id: "thigh_l", zh: "左大腿", en: "Left Thigh" },
  { id: "calf_l", zh: "左小腿", en: "Left Calf" },
  { id: "thigh_r", zh: "右大腿", en: "Right Thigh" },
  { id: "calf_r", zh: "右小腿", en: "Right Calf" },
];

const CAMERA_PRESETS: Array<{ zh: string; en: string; azimuth: number; elevation: number; distScale: number }> = [
  { zh: "正面", en: "Front", azimuth: 0, elevation: 6, distScale: 1.02 },
  { zh: "右侧 45°", en: "3/4 Right", azimuth: 42, elevation: 8, distScale: 1.02 },
  { zh: "左侧 45°", en: "3/4 Left", azimuth: -42, elevation: 8, distScale: 1.02 },
  { zh: "背面", en: "Back", azimuth: 180, elevation: 6, distScale: 1.02 },
  { zh: "低机位仰拍", en: "Low Angle", azimuth: 15, elevation: -18, distScale: 0.96 },
  { zh: "高机位俯拍", en: "High Angle", azimuth: 18, elevation: 32, distScale: 1.06 },
];

const CAPTURE_SIZES: Array<{ label: string; width: number; height: number }> = [
  { label: "3:4 竖版 (768×1024)", width: 768, height: 1024 },
  { label: "1:1 方形 (1024×1024)", width: 1024, height: 1024 },
  { label: "4:3 横版 (1024×768)", width: 1024, height: 768 },
];

export const PoseStudioModal: React.FC<Props> = ({ onApply, onClose }) => {
  const { t } = useI18n();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const captureResolveRef = useRef<((res: { dataUrl: string; viewpointHint?: string }) => void) | null>(null);

  const [poses, setPoses] = useState<PoseLibraryItem[]>([]);
  const [loadingPoses, setLoadingPoses] = useState(true);
  const [search, setSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<string>("ALL");
  const [activePose, setActivePose] = useState<PoseLibraryItem | null>(null);

  const [viewerReady, setViewerReady] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [bonesState, setBonesState] = useState<Record<string, [number, number, number]>>({});
  const [modelRotation, setModelRotation] = useState<[number, number, number]>([0, 0, 0]);
  const [selectedBone, setSelectedBone] = useState<string>("__model__");
  const [skinMode, setSkinMode] = useState<"dummy_white" | "naked">("naked");
  const [captureSizeIdx, setCaptureSizeIdx] = useState<number>(0);
  const [applying, setApplying] = useState(false);

  const [shape, setShape] = useState({
    gender: 0.0,
    breast_size: 0.65,
    weight: 0.45,
    muscle: 0.35,
  });

  useEffect(() => {
    setLoadingPoses(true);
    fetch("/api/pose-studio/poses")
      .then((r) => r.json())
      .then((d) => setPoses(Array.isArray(d.items) ? d.items : []))
      .catch(() => setPoses([]))
      .finally(() => setLoadingPoses(false));
  }, []);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ready") {
        setViewerReady(true);
        setViewerError(null);
      } else if (msg.type === "error") {
        setViewerError(String(msg.message || "3D Viewer error"));
      } else if (msg.type === "pose_state") {
        setBonesState(msg.bones || {});
        if (Array.isArray(msg.modelRotation) && msg.modelRotation.length >= 3) {
          setModelRotation([msg.modelRotation[0], msg.modelRotation[1], msg.modelRotation[2]]);
        }
      } else if (msg.type === "captured" && msg.dataUrl) {
        captureResolveRef.current?.({ dataUrl: msg.dataUrl, viewpointHint: msg.viewpointHint });
        captureResolveRef.current = null;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const postToViewer = (payload: any) => {
    iframeRef.current?.contentWindow?.postMessage(payload, "*");
  };

  const categories = useMemo(() => {
    const set = new Set<string>();
    poses.forEach((p) => set.add(p.category));
    return ["ALL", ...Array.from(set)];
  }, [poses]);

  const filteredPoses = useMemo(() => {
    const q = search.trim().toLowerCase();
    return poses.filter((p) => {
      if (selectedCategory !== "ALL" && p.category !== selectedCategory) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q);
    });
  }, [poses, search, selectedCategory]);

  const handleSelectPose = async (item: PoseLibraryItem) => {
    setActivePose(item);
    try {
      const resp = await fetch(item.json_url);
      const poseJson = await resp.json();
      postToViewer({ type: "apply_pose", pose: poseJson, resetCamera: true });
    } catch {
      // ignore
    }
  };

  const currentBoneRot: [number, number, number] =
    selectedBone === "__model__"
      ? modelRotation
      : bonesState[selectedBone] || [0, 0, 0];

  const updateBoneAxis = (axisIdx: 0 | 1 | 2, deg: number) => {
    const next: [number, number, number] = [...currentBoneRot];
    next[axisIdx] = deg;
    if (selectedBone === "__model__") {
      setModelRotation(next);
    } else {
      setBonesState((prev) => ({ ...prev, [selectedBone]: next }));
    }
    postToViewer({ type: "set_bone", bone: selectedBone, rotation: next });
  };

  const updateShapeField = (k: keyof typeof shape, val: number) => {
    const next = { ...shape, [k]: val };
    setShape(next);
    postToViewer({ type: "set_shape", shape: next });
  };

  const handleRenderAndApply = async () => {
    if (!viewerReady || applying) return;
    setApplying(true);
    try {
      const sz = CAPTURE_SIZES[captureSizeIdx] || CAPTURE_SIZES[0];
      const { dataUrl, viewpointHint } = await new Promise<{ dataUrl: string; viewpointHint?: string }>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          captureResolveRef.current = null;
          reject(new Error("3D 渲染超时"));
        }, 12000);
        captureResolveRef.current = (res) => {
          window.clearTimeout(timer);
          resolve(res);
        };
        postToViewer({ type: "capture", requestId: Date.now(), width: sz.width, height: sz.height });
      });

      const blob = await (await fetch(dataUrl)).blob();
      const safeName = (activePose?.name || "custom_pose").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 40);
      const file = new File([blob], `vnccs_pose_${safeName}_${Date.now()}.png`, { type: "image/png" });
      await onApply(file, activePose?.name || t("自定义 3D 姿势", "Custom 3D Pose"), viewpointHint);
      onClose();
    } catch (e) {
      console.error(e);
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[75] bg-black/85 flex items-center justify-center p-3">
      <div className="w-[96vw] max-w-[1620px] h-[92vh] bg-[#10141f] border border-zinc-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3 border-b border-zinc-800 bg-[#131723] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <User className="w-4 h-4 text-purple-400 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white flex items-center gap-2">
                {t("VNCCS 3D 人偶姿势调试台", "VNCCS 3D Pose Studio")}
                <span className="px-2 py-0.5 rounded-full bg-purple-600/25 border border-purple-500/40 text-purple-200 text-[10px] font-mono">
                  {t(`共 ${poses.length} 个预设姿势`, `${poses.length} Poses`)}
                </span>
              </div>
              <div className="text-[11px] text-zinc-400 truncate">
                {t(
                  "左侧点选 3D 姿势库 · 中间自由拖拽镜头角度 · 右侧微调关节与身材 · 渲染无纹理 3D 人偶图填入工作流",
                  "Pick from Pose Library · Orbit 3D camera · Fine-tune joints & body · Render clean 3D mannequin to workflow"
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Main 3-Column Body */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left: Pose Library */}
          <div className="w-72 lg:w-80 border-r border-zinc-800 bg-[#0d1018] flex flex-col shrink-0">
            <div className="p-3 border-b border-zinc-800 space-y-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("搜索姿势名称（如 squat / sit / crawl）...", "Search poses...")}
                  className="w-full h-8 pl-8 pr-2.5 rounded-lg bg-[#141926] border border-zinc-700 text-xs text-zinc-100 focus:outline-none focus:border-purple-500"
                />
              </div>
              {categories.length > 2 && (
                <div className="flex flex-wrap gap-1 max-h-16 overflow-y-auto">
                  {categories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setSelectedCategory(cat)}
                      className={`px-2 py-0.5 rounded text-[10px] border transition-colors ${
                        selectedCategory === cat
                          ? "bg-purple-600/30 border-purple-500/60 text-purple-200"
                          : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {cat === "ALL" ? t("全部", "All") : cat}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-2.5">
              {loadingPoses ? (
                <div className="py-12 flex items-center justify-center gap-2 text-xs text-zinc-500">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {t("加载姿势库...", "Loading poses...")}
                </div>
              ) : filteredPoses.length === 0 ? (
                <div className="py-12 text-center text-xs text-zinc-500">
                  {t("未找到匹配的姿势预设", "No matching poses found")}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {filteredPoses.map((item) => {
                    const isActive = activePose?.id === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleSelectPose(item)}
                        className={`group rounded-xl overflow-hidden border text-left transition-all ${
                          isActive
                            ? "border-purple-400 ring-2 ring-purple-500/40 bg-purple-600/20"
                            : "border-zinc-800 hover:border-zinc-600 bg-[#141926]"
                        }`}
                      >
                        <div className="aspect-[3/4] bg-[#0a0c12] overflow-hidden relative">
                          {item.preview_url ? (
                            <img
                              src={item.preview_url}
                              alt={item.name}
                              loading="lazy"
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-zinc-600">
                              <User className="w-7 h-7" />
                            </div>
                          )}
                          {isActive && (
                            <span className="absolute top-1.5 right-1.5 w-5 h-5 rounded-full bg-purple-600 text-white flex items-center justify-center shadow">
                              <Check className="w-3 h-3" />
                            </span>
                          )}
                        </div>
                        <div className="px-2 py-1.5">
                          <div className="text-[11px] font-medium text-zinc-100 truncate" title={item.name}>
                            {item.name}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Center: Live 3D MakeHuman Viewport */}
          <div className="flex-1 min-w-0 flex flex-col bg-[#161922]">
            {/* Camera & Quick Actions Bar */}
            <div className="px-3.5 py-2 border-b border-zinc-800 bg-[#131723] flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <Camera className="w-3.5 h-3.5 text-zinc-400 mr-0.5" />
                {CAMERA_PRESETS.map((cp) => (
                  <button
                    key={cp.en}
                    type="button"
                    onClick={() =>
                      postToViewer({
                        type: "camera_preset",
                        azimuth: cp.azimuth,
                        elevation: cp.elevation,
                        distScale: cp.distScale,
                      })
                    }
                    className="px-2 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 border border-zinc-700/80 text-[11px] text-zinc-200 transition-colors"
                  >
                    {t(cp.zh, cp.en)}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => postToViewer({ type: "mirror_pose" })}
                  className="px-2.5 py-1 rounded-md bg-zinc-800 hover:bg-indigo-600/30 border border-zinc-700 text-[11px] text-zinc-200 flex items-center gap-1"
                  title={t("左右镜像翻转当前姿势", "Mirror current pose left-to-right")}
                >
                  <FlipHorizontal2 className="w-3.5 h-3.5" />
                  {t("镜像", "Mirror")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActivePose(null);
                    postToViewer({ type: "reset_pose" });
                  }}
                  className="px-2.5 py-1 rounded-md bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-[11px] text-zinc-200 flex items-center gap-1"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  {t("重置", "Reset")}
                </button>
                <div className="flex items-center rounded-md bg-[#0d1018] border border-zinc-700 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      setSkinMode("dummy_white");
                      postToViewer({ type: "set_skin", skin: "dummy_white" });
                    }}
                    className={`px-2 py-0.5 rounded ${
                      skinMode === "dummy_white" ? "bg-purple-600 text-white" : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {t("白模", "Dummy")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSkinMode("naked");
                      postToViewer({ type: "set_skin", skin: "naked" });
                    }}
                    className={`px-2 py-0.5 rounded ${
                      skinMode === "naked" ? "bg-purple-600 text-white" : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {t("肤色", "Skin")}
                  </button>
                </div>
              </div>
            </div>

            {/* 3D WebGL iframe */}
            <div className="flex-1 min-h-0 relative bg-[#1c1f26]">
              <iframe
                ref={iframeRef}
                src="/api/pose-studio/viewer?v=2"
                title="VNCCS 3D Pose Studio"
                className="w-full h-full border-0 block"
              />
              {viewerError && (
                <div className="absolute inset-4 flex items-center justify-center pointer-events-none">
                  <div className="px-4 py-3 rounded-xl bg-rose-950/90 border border-rose-500/50 text-xs text-rose-200 max-w-md">
                    {viewerError}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right: Joint & Body Fine-Tuning */}
          <div className="w-72 border-l border-zinc-800 bg-[#0d1018] flex flex-col shrink-0 overflow-y-auto p-3.5 space-y-4">
            <div className="space-y-2.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
                <Sliders className="w-3.5 h-3.5 text-purple-400" />
                {t("关节角度微调", "Joint Fine-Tuning")}
              </div>
              <select
                value={selectedBone}
                onChange={(e) => setSelectedBone(e.target.value)}
                className="w-full h-8 px-2.5 rounded-lg bg-[#141926] border border-zinc-700 text-xs text-zinc-100 focus:outline-none focus:border-purple-500"
              >
                {BONE_OPTIONS.map((b) => (
                  <option key={b.id} value={b.id}>
                    {t(b.zh, b.en)}
                  </option>
                ))}
              </select>

              {([
                { idx: 0 as const, label: t("X 俯仰 / 弯曲", "X Pitch / Bend") },
                { idx: 1 as const, label: t("Y 水平扭转", "Y Yaw / Twist") },
                { idx: 2 as const, label: t("Z 侧倾 / 外展", "Z Roll / Spread") },
              ]).map((ax) => (
                <div key={ax.idx} className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-zinc-400">{ax.label}</span>
                    <span className="font-mono text-purple-300">{Math.round(currentBoneRot[ax.idx])}°</span>
                  </div>
                  <input
                    type="range"
                    min={-180}
                    max={180}
                    step={1}
                    value={Math.round(currentBoneRot[ax.idx])}
                    onChange={(e) => updateBoneAxis(ax.idx, Number(e.target.value))}
                    className="w-full h-1.5 accent-purple-500 cursor-pointer"
                  />
                </div>
              ))}
            </div>

            <div className="pt-3 border-t border-zinc-800 space-y-2.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
                <User className="w-3.5 h-3.5 text-sky-400" />
                {t("人偶体型微调", "Body Proportions")}
              </div>
              {([
                { key: "gender" as const, label: t("女性 ← 性别 → 男性", "Female ← Gender → Male") },
                { key: "breast_size" as const, label: t("胸围比例", "Bust Volume") },
                { key: "weight" as const, label: t("体态胖瘦", "Weight") },
                { key: "muscle" as const, label: t("肌肉线条", "Muscle") },
              ]).map((s) => (
                <div key={s.key} className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-zinc-400">{s.label}</span>
                    <span className="font-mono text-sky-300">{shape[s.key].toFixed(2)}</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={shape[s.key]}
                    onChange={(e) => updateShapeField(s.key, Number(e.target.value))}
                    className="w-full h-1.5 accent-sky-500 cursor-pointer"
                  />
                </div>
              ))}
            </div>

            <div className="pt-3 border-t border-zinc-800 space-y-2">
              <div className="text-xs font-semibold text-zinc-100">{t("导出渲染画幅", "Render Aspect")}</div>
              <select
                value={captureSizeIdx}
                onChange={(e) => setCaptureSizeIdx(Number(e.target.value))}
                className="w-full h-8 px-2.5 rounded-lg bg-[#141926] border border-zinc-700 text-xs text-zinc-100"
              >
                {CAPTURE_SIZES.map((s, idx) => (
                  <option key={s.label} value={idx}>
                    {s.label}
                  </option>
                ))}
              </select>
              <div className="text-[10px] text-zinc-500 leading-relaxed">
                {t(
                  "提示：渲染出的 3D 素模人偶图会自动上传至 ComfyUI 作为 <image 1> 姿势参考，不会串入任何其他人物脸部或服装特征。",
                  "Tip: The rendered textureless 3D mannequin uploads to ComfyUI as <image 1> pose reference without leaking any face or clothing."
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-zinc-800 bg-[#0e111a] flex items-center justify-between gap-3 shrink-0">
          <div className="text-xs text-zinc-400 truncate">
            {activePose
              ? t(`当前姿势：${activePose.name}`, `Active Pose: ${activePose.name}`)
              : t("当前姿势：自定义 / 站姿", "Active Pose: Custom / Standing")}
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
            >
              {t("取消", "Cancel")}
            </button>
            <button
              type="button"
              disabled={!viewerReady || applying}
              onClick={handleRenderAndApply}
              className="px-5 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-xs font-semibold text-white flex items-center gap-1.5 shadow-lg shadow-purple-600/20"
            >
              {applying ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
              {applying
                ? t("正在渲染并上传 3D 人偶...", "Rendering & Uploading...")
                : t("渲染 3D 人偶并应用到工作流", "Render 3D Pose & Apply")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
