import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BookMarked,
  ClipboardPaste,
  FileCode2,
  Folder,
  GripVertical,
  ImagePlus,
  Images,
  Pin,
  Play,
  RefreshCw,
  Save,
  Search,
  Settings,
  Shuffle,
  User,
  Wand2,
  Workflow,
  X,
} from "lucide-react";
import { api, formatTime } from "../api";
import { useI18n } from "../i18n";
import type { AssetListItem, ComfyStatus, SnippetItem, WorkflowFileItem } from "../types";
import { AssetPickerModal } from "./AssetPickerModal";
import { InlinePromptWriterModal } from "./InlinePromptWriterModal";
import { PersistentTextarea } from "./PersistentTextarea";
import { PoseStudioModal } from "./PoseStudioModal";
import { PowerLoraEditor } from "./PowerLoraEditor";
import { WorkflowIconModal } from "./WorkflowIconModal";
import type { WorkflowPrefillPayload } from "./PromptConverterModal";

interface Props {
  comfyStatus: ComfyStatus;
  initialPrefill?: WorkflowPrefillPayload | null;
  onClose: () => void;
  onOpenSettings: () => void;
  onSubmitted: (msg: string) => void;
  onError: (msg: string) => void;
}

interface ComfyNodeData {
  class_type: string;
  inputs: Record<string, any>;
  _meta?: { title?: string };
}

function compareNodeId(a: string, b: string): number {
  const pa = a.split(":").map((s) => Number(s));
  const pb = b.split(":").map((s) => Number(s));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? -1;
    const vb = pb[i] ?? -1;
    if (!Number.isNaN(va) && !Number.isNaN(vb) && va !== vb) {
      return va - vb;
    }
  }
  return a.localeCompare(b, undefined, { numeric: true });
}

const MULTILINE_KEYS = new Set([
  "text",
  "prompt",
  "positive",
  "negative",
  "positive_prompt",
  "negative_prompt",
  "text_g",
  "text_l",
  "clip_l",
  "t5xxl",
  "system_prompt",
  "user_prompt",
  "caption",
  "string",
]);

function isEditableInput(val: any): boolean {
  if (val === null || val === undefined) return false;
  if (Array.isArray(val)) return false;
  if (typeof val === "object") {
    return "lora" in val && typeof val.lora === "string";
  }
  return typeof val === "string" || typeof val === "number" || typeof val === "boolean";
}

function parseOptionAspectRatio(opt: any): number | null {
  if (typeof opt !== "string") return null;
  const s = opt.trim();
  // Match explicit ratio like "9:16 (Portrait Widescreen)", "2:3", "4:5", "16/9"
  const mRatio = s.match(/(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)/);
  if (mRatio) {
    const a = parseFloat(mRatio[1]);
    const b = parseFloat(mRatio[2]);
    if (a > 0 && b > 0) return a / b;
  }
  // Match explicit dimensions like "896x1152" or "1024×1536"
  const mDim = s.match(/(\d{3,4})\s*[xX×]\s*(\d{3,4})/);
  if (mDim) {
    const w = parseFloat(mDim[1]);
    const h = parseFloat(mDim[2]);
    if (w > 0 && h > 0) return w / h;
  }
  return null;
}

function autoAdjustWorkflowAspectRatio(
  promptJson: Record<string, ComfyNodeData>,
  fieldOptions: Record<string, Record<string, any[]>>,
  imgWidth: number,
  imgHeight: number
): string | null {
  if (!imgWidth || !imgHeight || imgWidth <= 0 || imgHeight <= 0) return null;
  const targetRatio = imgWidth / imgHeight;

  // Strategy 1: Match aspect_ratio / ratio / resolution dropdown nodes (e.g. ResolutionSelector, CR Aspect Ratio)
  for (const nid of Object.keys(promptJson)) {
    const node = promptJson[nid];
    if (!node?.inputs) continue;
    const nodeOpts = fieldOptions[nid] || {};
    for (const k of Object.keys(node.inputs)) {
      const kl = k.toLowerCase();
      if (typeof node.inputs[k] !== "string") continue;
      if (!kl.includes("aspect") && !kl.includes("ratio") && !kl.includes("resolution") && !kl.includes("preset")) {
        continue;
      }
      const choices = nodeOpts[k];
      if (!Array.isArray(choices) || choices.length === 0) continue;

      let bestOpt: string | null = null;
      let bestDist = Infinity;
      for (const opt of choices) {
        const r = parseOptionAspectRatio(opt);
        if (r === null) continue;
        const dist = Math.abs(Math.log(r / targetRatio));
        if (dist < bestDist) {
          bestDist = dist;
          bestOpt = String(opt);
        }
      }
      if (bestOpt !== null) {
        promptJson[nid] = {
          ...node,
          inputs: { ...node.inputs, [k]: bestOpt },
        };
        return `#${nid} ${k} → ${bestOpt}`;
      }
    }
  }

  // Strategy 2: Fallback for workflows using direct numeric width/height on a latent node (e.g. EmptyLatentImage)
  for (const nid of Object.keys(promptJson)) {
    const node = promptJson[nid];
    if (!node?.inputs) continue;
    const ct = (node.class_type || "").toLowerCase();
    if (!ct.includes("latent") && !ct.includes("resolution") && !ct.includes("size")) continue;
    const curW = node.inputs.width;
    const curH = node.inputs.height;
    if (typeof curW === "number" && typeof curH === "number" && curW > 0 && curH > 0) {
      const area = curW * curH;
      const snap = (v: number) => Math.max(256, Math.min(4096, Math.round(v / 64) * 64));
      const newW = snap(Math.sqrt(area * targetRatio));
      const newH = snap(Math.sqrt(area / targetRatio));
      promptJson[nid] = {
        ...node,
        inputs: { ...node.inputs, width: newW, height: newH },
      };
      return `#${nid} ${newW}×${newH}`;
    }
  }

  return null;
}

function autoInjectNegativeGuard(
  promptJson: Record<string, ComfyNodeData>,
  uiTitles: Record<string, string>,
  guardText: string,
  positiveNodeId?: string
): string | null {
  const guard = (guardText || "").trim();
  if (!guard) return null;

  // 1. Find node explicitly titled negative / 负向 / 反向 / 负面
  for (const nid of Object.keys(promptJson)) {
    if (nid === positiveNodeId) continue;
    const node = promptJson[nid];
    if (!node?.inputs) continue;
    const title = String(uiTitles[nid] || node._meta?.title || "").toLowerCase();
    const isNegTitle =
      title.includes("neg") || title.includes("负向") || title.includes("反向") || title.includes("负面");
    if (!isNegTitle) continue;
    const k = Object.keys(node.inputs).find(
      (ik) => MULTILINE_KEYS.has(ik.toLowerCase()) && typeof node.inputs[ik] === "string"
    );
    if (k) {
      const cur = String(node.inputs[k] || "").trim();
      if (!cur.toLowerCase().includes("exposed nipples")) {
        promptJson[nid] = {
          ...node,
          inputs: { ...node.inputs, [k]: cur ? `${guard}, ${cur}` : guard },
        };
      }
      return `#${nid}`;
    }
  }

  // 2. Fallback: find a node with a string input named "negative" or "negative_prompt"
  for (const nid of Object.keys(promptJson)) {
    const node = promptJson[nid];
    if (!node?.inputs) continue;
    for (const k of ["negative", "negative_prompt"]) {
      if (typeof node.inputs[k] === "string") {
        const cur = String(node.inputs[k] || "").trim();
        if (!cur.toLowerCase().includes("exposed nipples")) {
          promptJson[nid] = {
            ...node,
            inputs: { ...node.inputs, [k]: cur ? `${guard}, ${cur}` : guard },
          };
        }
        return `#${nid}`;
      }
    }
  }
  return null;
}

export const WorkflowCreateModal: React.FC<Props> = ({
  comfyStatus,
  initialPrefill,
  onClose,
  onOpenSettings,
  onSubmitted,
  onError,
}) => {
  const { t } = useI18n();
  const [workflowDirs, setWorkflowDirs] = useState<string[]>([]);
  const [files, setFiles] = useState<WorkflowFileItem[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [fileSearch, setFileSearch] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [activeName, setActiveName] = useState("");

  const [promptJson, setPromptJson] = useState<Record<string, ComfyNodeData> | null>(null);
  const [workflowJson, setWorkflowJson] = useState<any>(null);
  const [uiTitles, setUiTitles] = useState<Record<string, string>>({});
  const [fieldOptions, setFieldOptions] = useState<Record<string, Record<string, any[]>>>({});
  const [loadingWf, setLoadingWf] = useState(false);

  const [nodeFilter, setNodeFilter] = useState("");
  const [randomizeSeed, setRandomizeSeed] = useState(true);
  const [batchCount, setBatchCount] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [saving, setSaving] = useState(false);

  const [snippets, setSnippets] = useState<SnippetItem[]>([]);
  const [availableLoras, setAvailableLoras] = useState<string[]>([]);
  const [loraRanges, setLoraRanges] = useState<Record<string, { min: number; max: number; source?: string }>>({});
  const [loraTriggers, setLoraTriggers] = useState<Record<string, string>>({});
  const [showSnippets, setShowSnippets] = useState(false);
  const [focusedField, setFocusedField] = useState<{ nid: string; key: string } | null>(null);
  const [uploadedPreviews, setUploadedPreviews] = useState<Record<string, string>>({});
  const [assetPickerTarget, setAssetPickerTarget] = useState<{ nid: string; key: string } | null>(null);
  const [poseStudioTarget, setPoseStudioTarget] = useState<{ nid: string; key: string } | null>(null);
  const [linkedRefImage, setLinkedRefImage] = useState<string | null>(initialPrefill?.referenceImageName || null);
  const [linkedSourcePrompt, setLinkedSourcePrompt] = useState<string | null>(initialPrefill?.sourcePrompt || null);
  const [linkedOpenposeImage, setLinkedOpenposeImage] = useState<string | null>(initialPrefill?.openposeImage || null);
  const [linkedOpenposePreviewUrl, setLinkedOpenposePreviewUrl] = useState<string | null>(
    initialPrefill?.openposePreviewUrl || null
  );
  const [openposeEnabled, setOpenposeEnabled] = useState<boolean>(Boolean(initialPrefill?.openposeImage));
  const [openposeStrength, setOpenposeStrength] = useState<number>(0.75);
  const [aiWriterTarget, setAiWriterTarget] = useState<{
    nid: string;
    key: string;
    label: string;
    currentText: string;
  } | null>(null);
  const [iconModalTarget, setIconModalTarget] = useState<WorkflowFileItem | null>(null);
  const [pinnedOrder, setPinnedOrder] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("comfyvault_pinned_workflows");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  });
  const pinnedPaths = useMemo(() => new Set(pinnedOrder), [pinnedOrder]);
  const [dragWfPath, setDragWfPath] = useState<string | null>(null);
  const [dragOverWfPath, setDragOverWfPath] = useState<string | null>(null);

  const [pinnedNodesMap, setPinnedNodesMap] = useState<Record<string, string[]>>(() => {
    try {
      const raw = localStorage.getItem("comfyvault_pinned_wf_nodes_v1");
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  });
  const [dragNodeId, setDragNodeId] = useState<string | null>(null);
  const [dragOverNodeId, setDragOverNodeId] = useState<string | null>(null);

  const pinnedNodeList = useMemo(() => {
    if (!selectedPath) return [] as string[];
    return pinnedNodesMap[selectedPath] || [];
  }, [pinnedNodesMap, selectedPath]);

  const pinnedNodeSet = useMemo(() => new Set(pinnedNodeList), [pinnedNodeList]);

  const reorderPinnedWorkflows = (fromPath: string, toPath: string) => {
    if (!fromPath || !toPath || fromPath === toPath) return;
    setPinnedOrder((prev) => {
      const next = [...prev];
      const fi = next.indexOf(fromPath);
      const ti = next.indexOf(toPath);
      if (fi === -1 || ti === -1) return prev;
      const [moved] = next.splice(fi, 1);
      next.splice(ti, 0, moved);
      try {
        localStorage.setItem("comfyvault_pinned_workflows", JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const reorderPinnedNodes = (fromNid: string, toNid: string) => {
    if (!selectedPath || !fromNid || !toNid || fromNid === toNid) return;
    setPinnedNodesMap((prev) => {
      const cur = [...(prev[selectedPath] || [])];
      const fi = cur.indexOf(fromNid);
      const ti = cur.indexOf(toNid);
      if (fi === -1 || ti === -1) return prev;
      const [moved] = cur.splice(fi, 1);
      cur.splice(ti, 0, moved);
      const next = { ...prev, [selectedPath]: cur };
      try {
        localStorage.setItem("comfyvault_pinned_wf_nodes_v1", JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const togglePinNode = (nid: string) => {
    if (!selectedPath) return;
    setPinnedNodesMap((prev) => {
      const cur = [...(prev[selectedPath] || [])];
      const idx = cur.indexOf(nid);
      if (idx !== -1) cur.splice(idx, 1);
      else cur.push(nid);
      const next = { ...prev, [selectedPath]: cur };
      try {
        localStorage.setItem("comfyvault_pinned_wf_nodes_v1", JSON.stringify(next));
      } catch {
        // ignore quota errors
      }
      return next;
    });
  };

  const togglePin = (e: React.MouseEvent, filePath: string) => {
    e.stopPropagation();
    setPinnedOrder((prev) => {
      const next = [...prev];
      const idx = next.indexOf(filePath);
      if (idx !== -1) next.splice(idx, 1);
      else next.push(filePath);
      try {
        localStorage.setItem("comfyvault_pinned_workflows", JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const scanFiles = (prefill?: WorkflowPrefillPayload | null) => {
    setLoadingList(true);
    api
      .listWorkflowFiles()
      .then((res) => {
        setWorkflowDirs(res.workflow_dirs || []);
        const list = res.items || [];
        setFiles(list);
        if (prefill?.workflowPath) {
          selectFile(prefill.workflowPath, prefill);
        } else if (!selectedPath && list.length > 0) {
          let lastExecPath = "";
          try {
            lastExecPath = localStorage.getItem("comfyvault_last_executed_workflow") || "";
          } catch {}
          const lastExec = lastExecPath ? list.find((f) => f.path === lastExecPath) : undefined;
          const firstPinned =
            pinnedOrder.map((p) => list.find((f) => f.path === p)).find(Boolean) ||
            list.find((f) => pinnedPaths.has(f.path));
          selectFile((lastExec || firstPinned || list[0]).path);
        }
      })
      .catch((e) => onError(t(`扫描工作流目录失败: ${e.message}`, `Failed to scan workflow directory: ${e.message}`)))
      .finally(() => setLoadingList(false));
  };

  useEffect(() => {
    scanFiles(initialPrefill);
    api.listSnippets().then((r) => setSnippets(r.items)).catch(() => {});
    api.listComfyLoras().then((r) => {
      setAvailableLoras(r.items || []);
      setLoraRanges(r.ranges || {});
      setLoraTriggers(r.triggers || {});
    }).catch(() => {});
  }, []);

  const selectFile = async (filePath: string, prefill?: WorkflowPrefillPayload | null) => {
    setSelectedPath(filePath);
    // Always reset linked reference image & source prompt when switching workflows unless explicitly prefilled
    setLinkedRefImage(prefill?.referenceImageName || null);
    setLinkedSourcePrompt(prefill?.sourcePrompt || null);
    setLinkedOpenposeImage(prefill?.openposeImage || null);
    setLinkedOpenposePreviewUrl(prefill?.openposePreviewUrl || null);
    setOpenposeEnabled(Boolean(prefill?.openposeImage));
    setLoadingWf(true);
    try {
      const res = await api.loadWorkflowFile(filePath);
      setActiveName(res.name);
      const nextPrompt = { ...(res.prompt_json || {}) };
      if (prefill?.text) {
        let applied = false;
        if (prefill.nodeId && nextPrompt[prefill.nodeId]?.inputs) {
          const inputs = { ...nextPrompt[prefill.nodeId].inputs };
          const key = prefill.inputKey && keyExists(inputs, prefill.inputKey) ? prefill.inputKey : Object.keys(inputs).find((k) => MULTILINE_KEYS.has(k.toLowerCase()));
          if (key) {
            inputs[key] = prefill.text;
            nextPrompt[prefill.nodeId] = { ...nextPrompt[prefill.nodeId], inputs };
            applied = true;
          }
        }
        if (!applied) {
          // Fallback: find first editable multiline text input across nodes
          for (const nid of Object.keys(nextPrompt)) {
            const node = nextPrompt[nid];
            if (!node?.inputs) continue;
            const k = Object.keys(node.inputs).find((ik) => MULTILINE_KEYS.has(ik.toLowerCase()) && typeof node.inputs[ik] === "string");
            if (k) {
              nextPrompt[nid] = { ...node, inputs: { ...node.inputs, [k]: prefill.text } };
              applied = true;
              break;
            }
          }
        }
        let ratioSummary: string | null = null;
        if (prefill.imageWidth && prefill.imageHeight) {
          ratioSummary = autoAdjustWorkflowAspectRatio(
            nextPrompt,
            res.field_options || {},
            prefill.imageWidth,
            prefill.imageHeight
          );
        }
        let negGuardNode: string | null = null;
        if (prefill.negativeGuard) {
          negGuardNode = autoInjectNegativeGuard(
            nextPrompt,
            res.ui_titles || {},
            prefill.negativeGuard,
            prefill.nodeId
          );
        }
        if (applied || ratioSummary || negGuardNode) {
          onSubmitted(
            t(
              `已自动填入转换后的提示词${prefill.nodeId ? `（节点 #${prefill.nodeId}）` : ""}${
                ratioSummary ? `，匹配画幅 ${ratioSummary}` : ""
              }${
                prefill.coverageLabel
                  ? `，裸露判定「${prefill.coverageLabel}」${negGuardNode ? `并已注入负向保护 ${negGuardNode}` : ""}`
                  : ""
              }，请检阅后点击创建`,
              `Auto-filled converted prompt${prefill.nodeId ? ` (Node #${prefill.nodeId})` : ""}${
                ratioSummary ? `, matched ratio ${ratioSummary}` : ""
              }${
                prefill.coverageLabel
                  ? `, exposure: ${prefill.coverageLabel}${negGuardNode ? ` (guard injected ${negGuardNode})` : ""}`
                  : ""
              }. Please review and click Generate.`
            )
          );
        }
      }
      setPromptJson(nextPrompt);
      setWorkflowJson(res.workflow_json);
      setUiTitles(res.ui_titles || {});
      setFieldOptions(res.field_options || {});
      setUploadedPreviews({});

      // If prefilled from PromptConverter with a reference image and this workflow has an OpenPose/Pose LoadImage node, auto-upload & fill it!
      if (prefill?.referenceImageFile) {
        const titles = res.ui_titles || {};
        const hasPoseControl = Object.values(nextPrompt).some((n: any) =>
          /dwpreprocessor|openpose|krea2control/i.test(String(n?.class_type || ""))
        );
        let poseTarget: { nid: string; key: string } | null = null;
        for (const [nid, nd] of Object.entries(nextPrompt)) {
          if (!nd?.class_type?.toLowerCase().includes("loadimage") || !nd.inputs) continue;
          const title = String(nd._meta?.title || titles[nid] || "");
          if (/骨架|openpose|姿态参考|pose/i.test(title) || hasPoseControl) {
            const imgKey = Object.keys(nd.inputs).find((k) => {
              const kl = k.toLowerCase();
              return kl === "image" || kl === "widget_0";
            });
            if (imgKey) {
              poseTarget = { nid, key: imgKey };
              break;
            }
          }
        }
        if (poseTarget) {
          handleUploadImageForNode(poseTarget.nid, poseTarget.key, prefill.referenceImageFile);
        }
      }
    } catch (e: any) {
      onError(t(`解析工作流失败: ${e.message}`, `Failed to parse workflow: ${e.message}`));
    } finally {
      setLoadingWf(false);
    }
  };

  function keyExists(obj: Record<string, any>, k: string): boolean {
    return Object.prototype.hasOwnProperty.call(obj, k);
  }

  const replaceNodeInputs = (nid: string, nextInputs: Record<string, any>) => {
    setPromptJson((prev) => {
      if (!prev || !prev[nid]) return prev;
      return {
        ...prev,
        [nid]: {
          ...prev[nid],
          inputs: nextInputs,
        },
      };
    });
  };

  const updateInput = (nid: string, key: string, value: any) => {
    setPromptJson((prev) => {
      if (!prev || !prev[nid]) return prev;
      return {
        ...prev,
        [nid]: {
          ...prev[nid],
          inputs: {
            ...prev[nid].inputs,
            [key]: value,
          },
        },
      };
    });
  };

  const handleUploadImageForNode = async (nid: string, key: string, file: File) => {
    try {
      const localUrl = URL.createObjectURL(file);
      const res = await api.uploadComfyImage(file);
      const uploadedName = res.subfolder ? `${res.subfolder}/${res.name}` : res.name;
      updateInput(nid, key, uploadedName);
      setUploadedPreviews((prev) => ({ ...prev, [`${nid}::${key}`]: localUrl }));
      onSubmitted(t(`已上传参考图至 ComfyUI: ${uploadedName}`, `Uploaded reference image to ComfyUI: ${uploadedName}`));
    } catch (e: any) {
      onError(t(`上传失败: ${e.message}`, `Upload failed: ${e.message}`));
    }
  };

  const handlePickAssetForNode = async (nid: string, key: string, asset: AssetListItem) => {
    try {
      const res = await api.importAssetToComfyInput(asset.id);
      const uploadedName = res.subfolder ? `${res.subfolder}/${res.name}` : res.name;
      updateInput(nid, key, uploadedName);
      setUploadedPreviews((prev) => ({ ...prev, [`${nid}::${key}`]: asset.thumb_url }));
      onSubmitted(t(`已从资产库导入图片至 ComfyUI: ${uploadedName}`, `Imported gallery image to ComfyUI: ${uploadedName}`));
    } catch (e: any) {
      onError(t(`导入失败: ${e.message}`, `Import failed: ${e.message}`));
    }
  };

  const activeImageTargetRef = useRef<{ nid: string; key: string } | null>(null);

  const normalizeClipboardImageFile = (blob: Blob, fallbackExt = "png"): File => {
    const rawType = blob.type || `image/${fallbackExt}`;
    const ext = (rawType.split("/")[1] || fallbackExt).replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "png";
    const name = `clipboard_${Date.now()}.${ext}`;
    return new File([blob], name, { type: rawType });
  };

  const handlePasteImageForNode = async (nid: string, key: string) => {
    activeImageTargetRef.current = { nid, key };
    if (!navigator.clipboard || typeof navigator.clipboard.read !== "function") {
      onError(t("当前浏览器不支持一键读取剪贴板，请直接按 Ctrl+V 粘贴图片", "Clipboard read API unavailable — press Ctrl+V directly to paste"));
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((tp) => tp.startsWith("image/"));
        if (imgType) {
          const blob = await item.getType(imgType);
          const file = normalizeClipboardImageFile(blob);
          await handleUploadImageForNode(nid, key, file);
          return;
        }
      }
      onError(t("剪贴板中没有图片，请先截图或复制一张图片", "No image found in clipboard"));
    } catch (e: any) {
      onError(
        t(
          "无法读取剪贴板权限，请直接点击此处后按 Ctrl+V 粘贴",
          "Clipboard access denied — click here and press Ctrl+V instead"
        )
      );
    }
  };

  const handlePasteEventForNode = (nid: string, key: string, e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind === "file" && it.type.startsWith("image/")) {
        const blob = it.getAsFile();
        if (blob) {
          e.preventDefault();
          e.stopPropagation();
          const file = normalizeClipboardImageFile(blob);
          handleUploadImageForNode(nid, key, file);
          return;
        }
      }
    }
  };

  const insertSnippet = (content: string) => {
    if (!focusedField || !promptJson) {
      onError(t("请先点击一个提示词输入框", "Please click a prompt input box first"));
      return;
    }
    const cur = String(promptJson[focusedField.nid]?.inputs?.[focusedField.key] ?? "");
    updateInput(focusedField.nid, focusedField.key, cur.trim() ? `${cur.trim()}, ${content}` : content);
  };

  // All editable nodes strictly sorted by numeric Node ID
  const editableNodes = useMemo(() => {
    if (!promptJson) return [];
    const q = nodeFilter.trim().toLowerCase();
    return Object.entries(promptJson)
      .filter(([, node]) => node && typeof node === "object" && node.inputs && typeof node.inputs === "object")
      .map(([nid, node]) => {
        const title = node._meta?.title || uiTitles[nid] || node.class_type;
        const fields = Object.entries(node.inputs).filter(([, val]) => isEditableInput(val));
        return { nid, title, class_type: node.class_type, fields };
      })
      .filter((n) => n.fields.length > 0 || n.class_type.toLowerCase().includes("power lora loader"))
      .filter((n) => {
        if (!q) return true;
        return (
          n.nid.toLowerCase().includes(q) ||
          n.title.toLowerCase().includes(q) ||
          n.class_type.toLowerCase().includes(q) ||
          n.fields.some(([k, v]) => k.toLowerCase().includes(q) || String(v).toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        const ia = pinnedNodeList.indexOf(a.nid);
        const ib = pinnedNodeList.indexOf(b.nid);
        const pa = ia !== -1 ? 1 : 0;
        const pb = ib !== -1 ? 1 : 0;
        if (pa !== pb) return pb - pa;
        if (pa === 1 && pb === 1) return ia - ib;
        return compareNodeId(a.nid, b.nid);
      });
  }, [promptJson, uiTitles, nodeFilter, pinnedNodeList]);

  // Global Ctrl+V paste support for LoadImage nodes in this modal
  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      if (iconModalTarget || aiWriterTarget || assetPickerTarget || poseStudioTarget) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      let imageBlob: File | null = null;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind === "file" && it.type.startsWith("image/")) {
          imageBlob = it.getAsFile();
          if (imageBlob) break;
        }
      }
      if (!imageBlob) return;

      // Find target LoadImage node: active/hovered/focused target if valid, else first LoadImage node
      let target = activeImageTargetRef.current;
      const isValidTarget =
        target &&
        editableNodes.some(
          (n) =>
            n.nid === target!.nid &&
            n.class_type.toLowerCase().includes("loadimage") &&
            n.fields.some(([k]) => k === target!.key)
        );
      if (!isValidTarget) {
        target = null;
        for (const n of editableNodes) {
          if (!n.class_type.toLowerCase().includes("loadimage")) continue;
          const imgField = n.fields.find(([k]) => {
            const kl = k.toLowerCase();
            return kl === "image" || kl === "widget_0";
          });
          if (imgField) {
            target = { nid: n.nid, key: imgField[0] };
            break;
          }
        }
      }
      if (!target) return;

      e.preventDefault();
      const file = normalizeClipboardImageFile(imageBlob);
      handleUploadImageForNode(target.nid, target.key, file);
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [editableNodes, iconModalTarget, aiWriterTarget, assetPickerTarget, poseStudioTarget]);

  const filteredFiles = useMemo(() => {
    const q = fileSearch.trim().toLowerCase();
    const matched = q
      ? files.filter((f) => f.name.toLowerCase().includes(q) || f.folder.toLowerCase().includes(q))
      : files;
    return [...matched].sort((a, b) => {
      const ia = pinnedOrder.indexOf(a.path);
      const ib = pinnedOrder.indexOf(b.path);
      const pa = ia !== -1 ? 1 : 0;
      const pb = ib !== -1 ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (pa === 1 && pb === 1) return ia - ib;
      return b.mtime - a.mtime;
    });
  }, [files, fileSearch, pinnedOrder]);

  const handleSaveToWorkflow = async () => {
    if (!selectedPath || !promptJson) return;
    setSaving(true);
    try {
      const res = await api.saveWorkflowFile(selectedPath, promptJson);
      setFiles((prev) =>
        prev.map((f) => (f.path === selectedPath ? { ...f, mtime: res.mtime } : f))
      );
      onSubmitted(
        t(
          `已保存修改到工作流文件（更新 ${res.updated_nodes} 个节点）`,
          `Saved changes to workflow file (${res.updated_nodes} node(s) updated)`
        )
      );
    } catch (e: any) {
      onError(t(`保存失败: ${e.message}`, `Save failed: ${e.message}`));
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async () => {
    if (!comfyStatus.online) {
      onError(t("ComfyUI 当前未连接，请先启动 ComfyUI", "ComfyUI is not connected. Please start ComfyUI first."));
      return;
    }
    if (!promptJson) return;
    setSubmitting(true);
    try {
      const res = await api.runWorkflow({
        prompt_json: promptJson,
        workflow_json: workflowJson,
        randomize_seed: randomizeSeed,
        batch_count: batchCount,
        reference_image: linkedRefImage || undefined,
        source_prompt: linkedSourcePrompt || undefined,
        openpose_image: openposeEnabled && linkedOpenposeImage ? linkedOpenposeImage : undefined,
        openpose_strength: openposeEnabled && linkedOpenposeImage ? openposeStrength : undefined,
      });
      if (selectedPath) {
        try {
          localStorage.setItem("comfyvault_last_executed_workflow", selectedPath);
        } catch {}
      }
      const trigNote =
        res.injected_triggers && res.injected_triggers.length > 0
          ? t(
              `（已自动注入触发词：${res.injected_triggers.join(", ")}）`,
              ` (Auto-injected triggers: ${res.injected_triggers.join(", ")})`
            )
          : "";
      const poseNote = res.openpose_applied
        ? t(`（已启用 OpenPose 骨架控姿 ${openposeStrength.toFixed(2)}）`, ` (OpenPose ControlNet ${openposeStrength.toFixed(2)})`)
        : "";
      onSubmitted(
        t(
          `工作流已提交 ${res.prompt_ids.length} 个生成任务到 ComfyUI！${trigNote}${poseNote}`,
          `Submitted ${res.prompt_ids.length} workflow generation task(s) to ComfyUI!${trigNote}${poseNote}`
        )
      );
      onClose();
    } catch (e: any) {
      onError(t(`提交失败: ${e.message}`, `Submit failed: ${e.message}`));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-3">
      <div className="w-[96vw] max-w-7xl h-[92vh] bg-[#10141f] border border-zinc-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3 border-b border-zinc-800 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <Workflow className="w-5 h-5 text-indigo-400" />
            <div>
              <h2 className="text-sm font-semibold text-white">
                {t("从工作流目录创建生成", "Create from Workflow Directory")}
              </h2>
              <p className="text-[11px] text-zinc-400 truncate max-w-[60vw]">
                {t("当前扫描目录：", "Scanned directories: ")}
                {workflowDirs.length > 0 ? workflowDirs.join(" ; ") : t("未配置", "Not configured")}
                {t(`（共 ${files.length} 个工作流）`, ` (${files.length} workflow(s))`)}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => scanFiles()}
              className="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-xs text-zinc-200 flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? "animate-spin text-indigo-400" : ""}`} />
              {t("重新扫描", "Rescan")}
            </button>
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-3 py-1.5 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-xs text-indigo-200 flex items-center gap-1.5"
            >
              <Settings className="w-3.5 h-3.5" />
              {t("配置工作流目录", "Configure Workflow Dirs")}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left: Scanned Workflow Files */}
          <div className="w-80 shrink-0 border-r border-zinc-800 bg-[#0d1018] flex flex-col">
            <div className="p-2.5 border-b border-zinc-800">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={fileSearch}
                  onChange={(e) => setFileSearch(e.target.value)}
                  placeholder={t("搜索工作流文件名或子目录...", "Search workflow filename or subfolder...")}
                  className="w-full h-8 pl-8 pr-2 rounded-lg bg-[#141824] border border-zinc-800 text-xs text-zinc-100 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {loadingList ? (
                <div className="text-center py-8 text-xs text-zinc-500">
                  {t("正在扫描工作流目录...", "Scanning workflow directories...")}
                </div>
              ) : filteredFiles.length === 0 ? (
                <div className="text-center py-8 px-4 text-xs text-zinc-500 space-y-2">
                  <div>{t("未找到工作流 JSON 文件", "No workflow JSON files found")}</div>
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs"
                  >
                    {t("配置工作流目录", "Configure Workflow Dirs")}
                  </button>
                </div>
              ) : (
                filteredFiles.map((f) => {
                  const active = selectedPath === f.path;
                  const pinned = pinnedPaths.has(f.path);
                  const isDragOver = pinned && dragOverWfPath === f.path && dragWfPath !== f.path;
                  return (
                    <div
                      key={f.path}
                      role="button"
                      tabIndex={0}
                      draggable={pinned}
                      onDragStart={(e) => {
                        if (!pinned) return;
                        setDragWfPath(f.path);
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", f.path);
                      }}
                      onDragOver={(e) => {
                        if (!pinned || !dragWfPath || dragWfPath === f.path) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        if (dragOverWfPath !== f.path) setDragOverWfPath(f.path);
                      }}
                      onDragLeave={() => {
                        if (dragOverWfPath === f.path) setDragOverWfPath(null);
                      }}
                      onDrop={(e) => {
                        if (!pinned || !dragWfPath) return;
                        e.preventDefault();
                        reorderPinnedWorkflows(dragWfPath, f.path);
                        setDragWfPath(null);
                        setDragOverWfPath(null);
                      }}
                      onDragEnd={() => {
                        setDragWfPath(null);
                        setDragOverWfPath(null);
                      }}
                      onClick={() => selectFile(f.path)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          selectFile(f.path);
                        }
                      }}
                      className={`group w-full text-left p-2.5 rounded-xl border transition-all cursor-pointer ${
                        isDragOver
                          ? "border-amber-400 ring-2 ring-amber-400/60 bg-amber-500/15"
                          : active
                          ? "bg-indigo-600/20 border-indigo-500/60"
                          : pinned
                          ? "bg-[#151a28] border-amber-500/35 hover:border-amber-400/60"
                          : "bg-[#131722] border-zinc-800/70 hover:border-zinc-700"
                      } ${dragWfPath === f.path ? "opacity-50" : ""}`}
                    >
                      <div className="flex items-start gap-2">
                        {pinned && (
                          <span
                            title={t("按住上下拖拽调整置顶顺序", "Drag to reorder pinned workflows")}
                            className="mt-2.5 -ml-1 text-amber-400/60 group-hover:text-amber-300 cursor-grab active:cursor-grabbing shrink-0"
                          >
                            <GripVertical className="w-3.5 h-3.5" />
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setIconModalTarget(f);
                          }}
                          title={t("点击设置/更换自定义图标（支持拖拽、上传、粘贴）", "Click to set custom icon (drag, upload, or paste)")}
                          className={`group/icon relative w-9 h-9 rounded-lg overflow-hidden shrink-0 border flex items-center justify-center transition-all ${
                            f.icon_url
                              ? "border-zinc-600/80 hover:border-indigo-400 bg-black"
                              : active
                              ? "bg-indigo-500/15 border-indigo-500/40 hover:border-indigo-400 text-indigo-300"
                              : pinned
                              ? "bg-amber-500/10 border-amber-500/30 hover:border-amber-400 text-amber-400"
                              : "bg-[#0d1018] border-zinc-700/80 hover:border-indigo-400 text-zinc-500 hover:text-indigo-300"
                          }`}
                        >
                          {f.icon_url ? (
                            <img src={f.icon_url} alt={f.name} className="w-full h-full object-cover" />
                          ) : (
                            <FileCode2 className="w-4 h-4" />
                          )}
                          <span className="absolute inset-0 bg-black/60 opacity-0 group-hover/icon:opacity-100 flex items-center justify-center transition-opacity">
                            <ImagePlus className="w-3.5 h-3.5 text-white" />
                          </span>
                        </button>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start justify-between gap-1.5">
                            <div className="text-xs font-medium text-zinc-100 break-words leading-snug" title={f.name}>
                              {f.name}
                            </div>
                            <button
                              type="button"
                              onClick={(e) => togglePin(e, f.path)}
                              title={pinned ? t("取消置顶", "Unpin") : t("置顶常用工作流", "Pin favorite workflow")}
                              className={`p-1 rounded-md shrink-0 transition-all ${
                                pinned
                                  ? "text-amber-400 bg-amber-500/15 hover:bg-amber-500/25 opacity-100"
                                  : "text-zinc-500 hover:text-amber-300 hover:bg-zinc-800 opacity-0 group-hover:opacity-100"
                              }`}
                            >
                              <Pin className={`w-3.5 h-3.5 ${pinned ? "fill-amber-400" : ""}`} />
                            </button>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1 text-[10px] text-zinc-500">
                            {pinned && (
                              <span className="px-1 rounded bg-amber-500/20 text-amber-300 font-medium">
                                {t("置顶", "Pinned")}
                              </span>
                            )}
                            {f.folder && (
                              <span className="inline-flex items-center gap-0.5 text-amber-400/80 truncate max-w-[130px]">
                                <Folder className="w-2.5 h-2.5" /> {f.folder}
                              </span>
                            )}
                            <span className="px-1 rounded bg-zinc-800 text-zinc-400 uppercase">{f.format}</span>
                            <span className="font-mono">{t(`${f.node_count} 节点`, `${f.node_count} nodes`)}</span>
                            <span className="font-mono text-zinc-400">{formatTime(f.mtime)}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right: All Editable Nodes Sorted by Node ID */}
          <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
            <div className="px-5 py-2.5 border-b border-zinc-800 bg-[#131723] flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-semibold text-white truncate">
                  {activeName || t("请选择左侧工作流", "Select a workflow on the left")}
                </span>
                <span className="px-2 py-0.5 rounded-full bg-zinc-800 text-[11px] text-zinc-300 font-mono shrink-0">
                  {t(`${editableNodes.length} 个可输入节点`, `${editableNodes.length} editable nodes`)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <div className="relative w-56">
                  <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={nodeFilter}
                    onChange={(e) => setNodeFilter(e.target.value)}
                    placeholder={t("过滤节点编号/标题/参数...", "Filter node ID / title / param...")}
                    className="w-full h-7 pl-8 pr-2 rounded-lg bg-[#0c0f17] border border-zinc-800 text-xs text-zinc-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setShowSnippets((v) => !v)}
                  className="h-7 px-2.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[11px] text-amber-300 flex items-center gap-1"
                >
                  <BookMarked className="w-3.5 h-3.5" />
                  {showSnippets ? t("收起词库", "Hide Snippets") : t("提示词库", "Snippets")}
                </button>
              </div>
            </div>

            {showSnippets && (
              <div className="px-5 py-2 bg-[#0b0e16] border-b border-amber-500/30 max-h-32 overflow-y-auto flex flex-wrap gap-1.5 shrink-0">
                {snippets.length === 0 ? (
                  <span className="text-[11px] text-zinc-500">{t("提示词库为空", "Snippet library is empty")}</span>
                ) : (
                  snippets.map((sn) => (
                    <button
                      key={sn.id}
                      type="button"
                      onClick={() => insertSnippet(sn.content)}
                      className="px-2 py-1 rounded bg-zinc-800 hover:bg-amber-600/30 border border-zinc-700 text-[11px] text-zinc-200"
                      title={sn.content}
                    >
                      + {sn.title}
                    </button>
                  ))
                )}
              </div>
            )}

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {loadingWf ? (
                <div className="py-20 text-center text-sm text-zinc-500">
                  {t("正在解析工作流节点与 ComfyUI 参数定义...", "Parsing workflow nodes and ComfyUI parameter definitions...")}
                </div>
              ) : !promptJson ? (
                <div className="py-20 text-center text-sm text-zinc-500">
                  {t("请从左侧选择一个工作流文件", "Please select a workflow file from the left")}
                </div>
              ) : (
                <>
                  {linkedOpenposeImage && (
                    <div className="rounded-xl bg-fuchsia-950/25 border border-fuchsia-500/40 p-3 flex flex-wrap items-center gap-3.5">
                      {linkedOpenposePreviewUrl && (
                        <a
                          href={linkedOpenposePreviewUrl}
                          target="_blank"
                          rel="noreferrer"
                          title={t("点击新窗口查看提取的 OpenPose 骨架图", "Click to view extracted OpenPose skeleton")}
                          className="shrink-0"
                        >
                          <img
                            src={linkedOpenposePreviewUrl}
                            alt="OpenPose Skeleton"
                            className="w-14 h-14 rounded-lg object-contain bg-black border border-fuchsia-500/40"
                          />
                        </a>
                      )}
                      <div className="flex-1 min-w-[200px] space-y-1">
                        <div className="flex items-center gap-2">
                          <label className="flex items-center gap-1.5 text-xs font-semibold text-fuchsia-200 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={openposeEnabled}
                              onChange={(e) => setOpenposeEnabled(e.target.checked)}
                              className="accent-fuchsia-500"
                            />
                            {t("OpenPose 骨架控姿（Krea2 运行时自动注入）", "OpenPose Pose Control (Auto-injected for Krea2)")}
                          </label>
                        </div>
                        <p className="text-[11px] text-fuchsia-200/70 leading-relaxed">
                          {t(
                            "无需修改原工作流文件：提交 Krea2 工作流时自动挂接 OpenPose ControlNet 锁定参考图骨架姿态（非 Krea2 工作流仅生效于提示词反推）。",
                            "Non-destructive: automatically injects Krea2 OpenPose ControlNet at runtime without altering your workflow file."
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <span className="text-[11px] text-zinc-400">{t("控姿强度", "Strength")}</span>
                        <input
                          type="range"
                          min={0.1}
                          max={1.0}
                          step={0.05}
                          disabled={!openposeEnabled}
                          value={openposeStrength}
                          onChange={(e) => setOpenposeStrength(Number(e.target.value))}
                          className="w-28 accent-fuchsia-500 disabled:opacity-40"
                        />
                        <span className="w-9 text-right font-mono text-xs text-fuchsia-300">
                          {openposeStrength.toFixed(2)}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setLinkedOpenposeImage(null);
                            setLinkedOpenposePreviewUrl(null);
                            setOpenposeEnabled(false);
                          }}
                          title={t("移除骨架图", "Detach OpenPose skeleton")}
                          className="p-1 rounded-md text-zinc-400 hover:text-rose-300 hover:bg-zinc-800"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                  {editableNodes.map((node) => {
                  const isLoadImage = node.class_type.toLowerCase().includes("loadimage");
                  const nodeOpts = fieldOptions[node.nid] || {};
                  const isPinned = pinnedNodeSet.has(node.nid);
                  const isNodeDragOver = isPinned && dragOverNodeId === node.nid && dragNodeId !== node.nid;
                  return (
                    <div
                      key={node.nid}
                      onDragOver={(e) => {
                        if (!isPinned || !dragNodeId || dragNodeId === node.nid) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        if (dragOverNodeId !== node.nid) setDragOverNodeId(node.nid);
                      }}
                      onDragLeave={() => {
                        if (dragOverNodeId === node.nid) setDragOverNodeId(null);
                      }}
                      onDrop={(e) => {
                        if (!isPinned || !dragNodeId) return;
                        e.preventDefault();
                        reorderPinnedNodes(dragNodeId, node.nid);
                        setDragNodeId(null);
                        setDragOverNodeId(null);
                      }}
                      className={`rounded-xl bg-[#141926] border overflow-hidden transition-all ${
                        isNodeDragOver
                          ? "border-amber-400 ring-2 ring-amber-400/60"
                          : isPinned
                          ? "border-amber-500/50"
                          : "border-zinc-800/90"
                      } ${dragNodeId === node.nid ? "opacity-55" : ""}`}
                    >
                      <div
                        draggable={isPinned}
                        onDragStart={(e) => {
                          if (!isPinned) return;
                          setDragNodeId(node.nid);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", node.nid);
                        }}
                        onDragEnd={() => {
                          setDragNodeId(null);
                          setDragOverNodeId(null);
                        }}
                        title={isPinned ? t("按住标题栏上下拖拽调整置顶节点顺序", "Drag header to reorder pinned nodes") : undefined}
                        className={`px-4 py-2 bg-[#1a2030] border-b border-zinc-800/80 flex items-center justify-between gap-2 ${
                          isPinned ? "cursor-grab active:cursor-grabbing" : ""
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {isPinned && (
                            <GripVertical className="w-3.5 h-3.5 text-amber-400/75 shrink-0 -ml-1" />
                          )}
                          <span className="px-2 py-0.5 rounded-md bg-indigo-600/30 border border-indigo-500/40 text-indigo-200 font-mono text-xs font-bold shrink-0">
                            #{node.nid}
                          </span>
                          <span className="text-xs font-semibold text-zinc-100 truncate">{node.title}</span>
                          {isPinned && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[10px] shrink-0">
                              {t("已置顶", "Pinned")}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[11px] font-mono text-zinc-500">{node.class_type}</span>
                          <button
                            type="button"
                            onClick={() => togglePinNode(node.nid)}
                            title={isPinned ? t("取消置顶该节点", "Unpin this node") : t("置顶该节点", "Pin this node")}
                            className={`p-1 rounded-md transition-colors ${
                              isPinned
                                ? "text-amber-400 bg-amber-500/15 hover:bg-amber-500/25"
                                : "text-zinc-500 hover:text-amber-300 hover:bg-zinc-800"
                            }`}
                          >
                            <Pin className={`w-3.5 h-3.5 ${isPinned ? "fill-amber-400" : ""}`} />
                          </button>
                        </div>
                      </div>

                      <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-3.5">
                        {node.class_type.toLowerCase().includes("power lora loader") && promptJson?.[node.nid] ? (
                          <PowerLoraEditor
                            nodeInputs={promptJson[node.nid].inputs}
                            availableLoras={availableLoras}
                            autoRanges={loraRanges}
                            loraTriggers={loraTriggers}
                            onReplaceNodeInputs={(nextInputs) => replaceNodeInputs(node.nid, nextInputs)}
                          />
                        ) : (
                          node.fields.map(([key, val]) => {
                          const kl = key.toLowerCase();
                          const choices = nodeOpts[key];

                          // 1. rgthree Power Lora Loader dict
                          if (typeof val === "object" && val !== null && "lora" in val) {
                            const on = Boolean(val.on ?? true);
                            const strength = Number(val.strength ?? 1.0);
                            return (
                              <div
                                key={key}
                                className="md:col-span-2 p-2.5 rounded-lg bg-[#0d1018] border border-purple-500/25 flex flex-wrap items-center gap-3"
                              >
                                <label className="flex items-center gap-1.5 text-xs text-purple-200 cursor-pointer shrink-0">
                                  <input
                                    type="checkbox"
                                    checked={on}
                                    onChange={(e) => updateInput(node.nid, key, { ...val, on: e.target.checked })}
                                    className="accent-purple-500"
                                  />
                                  <span className="font-mono text-[11px] text-zinc-400">{key}</span>
                                </label>
                                <input
                                  type="text"
                                  value={String(val.lora || "")}
                                  onChange={(e) => updateInput(node.nid, key, { ...val, lora: e.target.value })}
                                  className="flex-1 min-w-[200px] h-7 px-2 rounded bg-[#141926] border border-zinc-700 text-xs text-zinc-100 font-mono"
                                />
                                <div className="flex items-center gap-2 w-44 shrink-0">
                                  <input
                                    type="range"
                                    min={-0.5}
                                    max={2.0}
                                    step={0.05}
                                    disabled={!on}
                                    value={strength}
                                    onChange={(e) =>
                                      updateInput(node.nid, key, { ...val, strength: Number(e.target.value) })
                                    }
                                    className="flex-1 accent-purple-500"
                                  />
                                  <span className="w-10 text-right font-mono text-xs text-purple-300">
                                    {strength.toFixed(2)}
                                  </span>
                                </div>
                              </div>
                            );
                          }

                          // 2. Boolean toggle
                          if (typeof val === "boolean") {
                            return (
                              <label
                                key={key}
                                className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#0d1018] border border-zinc-800 cursor-pointer"
                              >
                                <span className="text-xs text-zinc-300 font-mono">{key}</span>
                                <input
                                  type="checkbox"
                                  checked={val}
                                  onChange={(e) => updateInput(node.nid, key, e.target.checked)}
                                  className="w-4 h-4 accent-indigo-500"
                                />
                              </label>
                            );
                          }

                          // 3. Number
                          if (typeof val === "number") {
                            const isFloat =
                              !Number.isInteger(val) ||
                              ["cfg", "denoise", "strength", "weight", "guidance", "scale", "factor", "megapixel"].some((w) =>
                                kl.includes(w)
                              );
                            const isSeed =
                              kl === "seed" || kl === "noise_seed" || kl === "seed_num" || kl === "random_seed";
                            const isSteps = kl === "steps";
                            const useSlider = (isFloat || isSteps) && !isSeed;

                            if (useSlider) {
                              let sMin = 0;
                              let sMax = Math.max(2, Math.ceil(val * 2 * 10) / 10);
                              let sStep = isSteps ? 1 : 0.05;

                              if (kl.includes("denoise")) {
                                sMin = 0;
                                sMax = 1;
                                sStep = 0.01;
                              } else if (kl.includes("cfg") || kl.includes("guidance")) {
                                sMin = 1;
                                sMax = Math.max(10, Math.ceil(val));
                                sStep = 0.1;
                              } else if (kl.includes("megapixel")) {
                                sMin = 0.5;
                                sMax = Math.max(4, Math.ceil(val));
                                sStep = 0.1;
                              } else if (isSteps) {
                                sMin = 1;
                                sMax = Math.max(50, Math.ceil(val));
                                sStep = 1;
                              } else if (kl.includes("strength") || kl.includes("weight")) {
                                sMin = 0;
                                sMax = Math.max(2, Math.ceil(val * 10) / 10);
                                sStep = 0.05;
                                const titleStr = String(node.title || "");
                                const rangeMatch = titleStr.match(/(\d+(?:\.\d+)?)\s*[~～]\s*(\d+(?:\.\d+)?)/);
                                if (rangeMatch) {
                                  const pMin = Number(rangeMatch[1]);
                                  const pMax = Number(rangeMatch[2]);
                                  if (Number.isFinite(pMin) && Number.isFinite(pMax) && pMax > pMin) {
                                    sMin = pMin;
                                    sMax = pMax;
                                  }
                                }
                                const capMatch = titleStr.match(/上限\s*(\d+(?:\.\d+)?)/);
                                if (capMatch) {
                                  const pCap = Number(capMatch[1]);
                                  if (Number.isFinite(pCap) && pCap > sMax) sMax = pCap;
                                }
                              }
                              if (val < sMin) sMin = Math.floor(val * 10) / 10;
                              if (val > sMax) sMax = Math.ceil(val * 10) / 10;

                              return (
                                <div key={key} className="space-y-1">
                                  <div className="flex items-center justify-between text-[11px]">
                                    <span className="text-zinc-400 font-mono">{key}</span>
                                    <span className="text-[10px] text-zinc-500 font-mono">
                                      {sMin} ~ {sMax}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-2.5">
                                    <input
                                      type="range"
                                      min={sMin}
                                      max={sMax}
                                      step={sStep}
                                      value={val}
                                      onChange={(e) => updateInput(node.nid, key, Number(e.target.value))}
                                      className="flex-1 h-1.5 accent-indigo-500 cursor-pointer"
                                    />
                                    <input
                                      type="number"
                                      min={sMin}
                                      max={sMax}
                                      step={sStep}
                                      value={val}
                                      onChange={(e) =>
                                        updateInput(node.nid, key, e.target.value === "" ? sMin : Number(e.target.value))
                                      }
                                      className="w-16 h-8 px-2 rounded-lg bg-[#0d1018] border border-zinc-700 focus:border-indigo-500 focus:outline-none text-xs font-mono text-zinc-100 text-right shrink-0"
                                    />
                                  </div>
                                </div>
                              );
                            }

                            return (
                              <div key={key} className="space-y-1">
                                <div className="flex items-center justify-between text-[11px]">
                                  <span className="text-zinc-400 font-mono">{key}</span>
                                  {isSeed && randomizeSeed && (
                                    <span className="text-[10px] text-indigo-400">
                                      {t("提交时自动随机", "Auto-randomized on submit")}
                                    </span>
                                  )}
                                </div>
                                <input
                                  type="number"
                                  step={isFloat ? "0.05" : "1"}
                                  value={val}
                                  onChange={(e) =>
                                    updateInput(node.nid, key, e.target.value === "" ? 0 : Number(e.target.value))
                                  }
                                  className="w-full h-8 px-2.5 rounded-lg bg-[#0d1018] border border-zinc-700 focus:border-indigo-500 focus:outline-none text-xs font-mono text-zinc-100"
                                />
                              </div>
                            );
                          }

                          const strVal = String(val);

                          // Hide dummy upload button placeholder widget_1="image" on offline LoadImage
                          if (isLoadImage && kl === "widget_1" && strVal.toLowerCase() === "image") {
                            return null;
                          }

                          // 4. LoadImage with upload, clipboard paste & gallery picker + thumbnail preview (works online 'image' & offline 'widget_0')
                          if (isLoadImage && (kl === "image" || kl === "widget_0")) {
                            const previewSrc =
                              uploadedPreviews[`${node.nid}::${key}`] ||
                              (strVal ? `/api/comfy/input-image?name=${encodeURIComponent(strVal)}` : "");
                            return (
                              <div
                                key={key}
                                className="md:col-span-2 space-y-2"
                                onMouseEnter={() => {
                                  activeImageTargetRef.current = { nid: node.nid, key };
                                }}
                                onPaste={(e) => handlePasteEventForNode(node.nid, key, e)}
                              >
                                <span className="text-[11px] text-zinc-400 font-mono">
                                  {key} ({t("输入图片 · 支持 Ctrl+V 粘贴", "Input Image · Ctrl+V Paste")})
                                </span>
                                <div className="flex items-start gap-3">
                                  {previewSrc && (
                                    <div className="w-24 h-24 rounded-lg overflow-hidden bg-[#0a0c12] border border-zinc-700/80 shrink-0 flex items-center justify-center">
                                      <img
                                        key={previewSrc}
                                        src={previewSrc}
                                        alt={strVal}
                                        onError={(e) => {
                                          (e.currentTarget.parentElement as HTMLElement).style.display = "none";
                                        }}
                                        className="w-full h-full object-cover"
                                      />
                                    </div>
                                  )}
                                  <div className="flex-1 flex flex-wrap items-center gap-2 min-w-0">
                                    <input
                                      type="text"
                                      value={strVal}
                                      onFocus={() => {
                                        activeImageTargetRef.current = { nid: node.nid, key };
                                      }}
                                      onPaste={(e) => handlePasteEventForNode(node.nid, key, e)}
                                      onChange={(e) => {
                                        setUploadedPreviews((prev) => {
                                          const next = { ...prev };
                                          delete next[`${node.nid}::${key}`];
                                          return next;
                                        });
                                        updateInput(node.nid, key, e.target.value);
                                      }}
                                      className="flex-1 min-w-[160px] h-8 px-2.5 rounded-lg bg-[#0d1018] border border-zinc-700 text-xs font-mono text-zinc-100"
                                    />
                                    <label className="h-8 px-3 rounded-lg bg-sky-600/25 hover:bg-sky-600/40 border border-sky-500/40 text-sky-200 text-xs flex items-center gap-1.5 cursor-pointer shrink-0">
                                      <ImagePlus className="w-3.5 h-3.5" />
                                      {t("上传图片", "Upload Image")}
                                      <input
                                        type="file"
                                        accept="image/*"
                                        className="hidden"
                                        onChange={(e) => {
                                          const f = e.target.files?.[0];
                                          if (f) handleUploadImageForNode(node.nid, key, f);
                                          e.target.value = "";
                                        }}
                                      />
                                    </label>
                                    <button
                                      type="button"
                                      onClick={() => handlePasteImageForNode(node.nid, key)}
                                      title={t("从系统剪贴板粘贴图片（也可直接按 Ctrl+V）", "Paste image from clipboard (or press Ctrl+V)")}
                                      className="h-8 px-3 rounded-lg bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/40 text-emerald-200 text-xs flex items-center gap-1.5 shrink-0 transition-colors"
                                    >
                                      <ClipboardPaste className="w-3.5 h-3.5" />
                                      {t("粘贴图片", "Paste")}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setAssetPickerTarget({ nid: node.nid, key })}
                                      className="h-8 px-3 rounded-lg bg-indigo-600/25 hover:bg-indigo-600/40 border border-indigo-500/40 text-indigo-200 text-xs flex items-center gap-1.5 shrink-0 transition-colors"
                                    >
                                      <Images className="w-3.5 h-3.5" />
                                      {t("从资产库选择", "From Gallery")}
                                    </button>
                                    {/pose|vnccs|姿势|人偶/i.test(`${node.title} ${key}`) && (
                                      <button
                                        type="button"
                                        onClick={() => setPoseStudioTarget({ nid: node.nid, key })}
                                        title={t("打开 VNCCS 3D 人偶姿势调试弹窗", "Open VNCCS 3D Pose Studio")}
                                        className="h-8 px-3 rounded-lg bg-purple-600 hover:bg-purple-500 border border-purple-400/50 text-white text-xs font-semibold flex items-center gap-1.5 shrink-0 shadow transition-colors"
                                      >
                                        <User className="w-3.5 h-3.5" />
                                        {t("3D 姿势调试", "3D Pose Studio")}
                                      </button>
                                    )}
                                  </div>
                                </div>
                              </div>
                            );
                          }

                          // 5. Real ComfyUI Combo Dropdown (models, LoRAs, samplers, schedulers)
                          if (Array.isArray(choices) && choices.length > 0 && choices.length <= 500) {
                            const hasVal = choices.includes(strVal);
                            return (
                              <div key={key} className="space-y-1">
                                <span className="text-[11px] text-zinc-400 font-mono">{key}</span>
                                <select
                                  value={strVal}
                                  onChange={(e) => updateInput(node.nid, key, e.target.value)}
                                  className="w-full h-8 px-2 rounded-lg bg-[#0d1018] border border-zinc-700 focus:border-indigo-500 focus:outline-none text-xs font-mono text-zinc-100"
                                >
                                  {!hasVal && <option value={strVal}>{strVal}</option>}
                                  {choices.map((opt) => (
                                    <option key={String(opt)} value={String(opt)}>
                                      {String(opt)}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            );
                          }

                          // 6. Multiline prompt / long text
                          const isMultiline =
                            MULTILINE_KEYS.has(kl) || strVal.includes("\n") || strVal.length > 55;
                          if (isMultiline) {
                            return (
                              <div key={key} className="md:col-span-2 space-y-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-[11px] text-zinc-400 font-mono">{key}</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setAiWriterTarget({
                                        nid: node.nid,
                                        key,
                                        label: `#${node.nid} ${node.title} · ${key}`,
                                        currentText: strVal,
                                      })
                                    }
                                    title={t(
                                      "调用大模型为当前底模写提示词",
                                      "Use AI LLM to write a prompt tailored to this workflow"
                                    )}
                                    className="h-6 px-2 rounded-md bg-indigo-500/15 hover:bg-indigo-500/30 border border-indigo-400/35 text-indigo-200 text-[11px] font-medium flex items-center gap-1 transition-colors"
                                  >
                                    <Wand2 className="w-3 h-3" />
                                    {t("AI 写提示词", "AI Write")}
                                  </button>
                                </div>
                                <PersistentTextarea
                                  storageId={`wf::${selectedPath || activeName || "default"}::${node.nid}::${key}`}
                                  value={strVal}
                                  onFocus={() => setFocusedField({ nid: node.nid, key })}
                                  onChange={(e) => updateInput(node.nid, key, e.target.value)}
                                  rows={Math.max(4, Math.min(10, Math.ceil(strVal.length / 95)))}
                                  className="w-full p-3 rounded-lg bg-[#0c0f17] border border-zinc-700 focus:border-indigo-500 focus:outline-none text-[13px] text-zinc-100 leading-relaxed resize-y"
                                />
                              </div>
                            );
                          }

                          // 7. Short text input
                          return (
                            <div key={key} className="space-y-1">
                              <span className="text-[11px] text-zinc-400 font-mono">{key}</span>
                              <input
                                type="text"
                                value={strVal}
                                onChange={(e) => updateInput(node.nid, key, e.target.value)}
                                className="w-full h-8 px-2.5 rounded-lg bg-[#0d1018] border border-zinc-700 focus:border-indigo-500 focus:outline-none text-xs font-mono text-zinc-100"
                              />
                            </div>
                          );
                        })
                        )}
                      </div>
                    </div>
                  );
                })}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-zinc-800 bg-[#0d1018] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-4 text-xs">
            <label className="flex items-center gap-1.5 text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={randomizeSeed}
                onChange={(e) => setRandomizeSeed(e.target.checked)}
                className="accent-indigo-500"
              />
              <Shuffle className="w-3.5 h-3.5 text-indigo-400" />
              {t("自动随机化所有 Seed", "Randomize all Seeds")}
            </label>
            <div className="flex items-center gap-1.5">
              <span className="text-zinc-400">{t("生成张数", "Batch Count")}</span>
              {[1, 2, 4].map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setBatchCount(n)}
                  className={`px-2 py-0.5 rounded text-xs font-medium ${
                    batchCount === n ? "bg-indigo-600 text-white" : "bg-zinc-800 text-zinc-300"
                  }`}
                >
                  ×{n}
                </button>
              ))}
            </div>
            {linkedRefImage && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/35 text-amber-200 text-[11px]">
                {t("已关联对比原图", "Linked Ref Image")}
                <button
                  type="button"
                  onClick={() => setLinkedRefImage(null)}
                  title={t("解除本次生成的参考图关联", "Unlink reference image for this generation")}
                  className="hover:text-white"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className={`text-xs mr-2 ${comfyStatus.online ? "text-emerald-400" : "text-rose-400"}`}>
              {comfyStatus.online ? t("● ComfyUI 在线", "● ComfyUI Online") : t("● ComfyUI 离线", "● ComfyUI Offline")}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
            >
              {t("取消", "Cancel")}
            </button>
            <button
              type="button"
              disabled={!selectedPath || !promptJson || saving}
              onClick={handleSaveToWorkflow}
              title={t(
                "将当前修改的提示词与参数直接保存回工作流文件（不关闭弹窗）",
                "Save current prompt and parameter edits directly back to the workflow file (keeps modal open)"
              )}
              className="px-4 py-1.5 rounded-lg bg-emerald-600/25 hover:bg-emerald-600/40 border border-emerald-500/40 disabled:opacity-40 text-xs font-semibold text-emerald-200 flex items-center gap-1.5 transition-colors"
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? t("保存中...", "Saving...") : t("保存", "Save")}
            </button>
            <button
              type="button"
              disabled={!comfyStatus.online || !promptJson || submitting}
              onClick={handleSubmit}
              className="px-5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-xs font-semibold text-white flex items-center gap-1.5"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              {submitting ? t("正在提交...", "Submitting...") : t(`提交生成 (×${batchCount})`, `Generate (×${batchCount})`)}
            </button>
          </div>
        </div>
      </div>

      {poseStudioTarget && (
        <PoseStudioModal
          onClose={() => setPoseStudioTarget(null)}
          onApply={async (file, poseName, viewpointHint) => {
            await handleUploadImageForNode(poseStudioTarget.nid, poseStudioTarget.key, file);
            if (promptJson) {
              for (const [nid, nd] of Object.entries(promptJson)) {
                if (nd?.class_type === "TextEncodeQwenImage21" && typeof nd.inputs?.prompt === "string") {
                  // Keep exact VNCCS_QI2_PoseStudioV1.1/V2 trigger sentence "Draw character from image2"
                  const extras: string[] = [];
                  if (poseName && !/自定义|custom/i.test(poseName)) {
                    extras.push(`${poseName} pose`);
                  }
                  // Only append non-default viewpoint hints (back/side/low/high); never force "front view"
                  if (viewpointHint && !/^front view$/i.test(viewpointHint.trim())) {
                    extras.push(viewpointHint.trim());
                  }
                  const nextPrompt =
                    extras.length > 0
                      ? `Draw character from image2\n${extras.join(", ")}`
                      : "Draw character from image2";
                  updateInput(nid, "prompt", nextPrompt);
                  break;
                }
              }
            }
            onSubmitted(
              t(
                `已应用 3D 人偶姿势：${poseName}`,
                `Applied 3D pose: ${poseName}`
              )
            );
          }}
        />
      )}

      {assetPickerTarget && (
        <AssetPickerModal
          onClose={() => setAssetPickerTarget(null)}
          onSelect={(asset) => handlePickAssetForNode(assetPickerTarget.nid, assetPickerTarget.key, asset)}
        />
      )}

      {aiWriterTarget && (
        <InlinePromptWriterModal
          promptJson={promptJson}
          workflowName={activeName}
          currentText={aiWriterTarget.currentText}
          nodeLabel={aiWriterTarget.label}
          onClose={() => setAiWriterTarget(null)}
          onInsertText={(text, srcPrompt) => {
            updateInput(aiWriterTarget.nid, aiWriterTarget.key, text);
            if (srcPrompt) setLinkedSourcePrompt(srcPrompt);
          }}
          onToast={(msg, tone) => (tone === "err" ? onError(msg) : onSubmitted(msg))}
        />
      )}

      {iconModalTarget && (
        <WorkflowIconModal
          workflowPath={iconModalTarget.path}
          workflowName={iconModalTarget.name}
          currentIconUrl={iconModalTarget.icon_url}
          onClose={() => setIconModalTarget(null)}
          onToast={(msg, tone) => (tone === "err" ? onError(msg) : onSubmitted(msg))}
          onUpdated={(newUrl) => {
            const targetPath = iconModalTarget.path;
            setFiles((prev) =>
              prev.map((x) => (x.path === targetPath ? { ...x, icon_url: newUrl } : x))
            );
          }}
        />
      )}
    </div>
  );
};
