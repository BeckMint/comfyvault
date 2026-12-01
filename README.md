<div align="center">

# ComfyVault `v0.2.11`

**Turn an idea or reference image into a runnable ComfyUI creative workflow. AI-assisted prompting, character and pose control, automatic LoRA triggers, generation, and comparison keep your creative iterations moving.**

![Version](https://img.shields.io/badge/version-0.2.11-indigo) ![License](https://img.shields.io/badge/license-MIT-emerald) ![Local-First](https://img.shields.io/badge/100%25-Local--First-sky) ![Bilingual](https://img.shields.io/badge/UI-EN%20%7C%20%E4%B8%AD%E6%96%87-violet)

[English](README.md) · [简体中文](README_ZH.md)

<br/>

![ComfyVault Screenshot](docs/screenshot.jpg)

</div>

---

## Keep creative conversion moving

**ComfyVault is an AI-assisted creative workspace for ComfyUI.** It connects **idea / reference → prompt → workflow → generation → comparison and refinement** in one interface, reducing repeated prompt copying, LoRA trigger lookups, input-image hunting, and window switching. ComfyUI executes generation; ComfyVault helps turn your intent into tasks you can run, compare, and refine.

### Five steps from inspiration to the next iteration

1. **Start with intent**: Enter an idea in Chinese or English, upload a reference image, or arrange a pose and camera in the 3D Pose Studio.
2. **Draft with AI**: Use Gemini Web, ChatGPT Web, or local Qwen3-VL to describe composition, lighting, clothing, action, and style. Review and edit the result before applying it.
3. **Prepare the workflow directly**: Preserve fixed character words above `------` and fill the scene prompt. Depending on the selected feature and workflow, reuse reference dimensions, input images, LoRA triggers, and pose controls.
4. **Generate with visibility**: Adjust parameters, run existing workflows, and follow execution progress and VRAM / RAM alerts.
5. **Compare and continue**: Inspect reference/output details and prompt, LoRA, and parameter differences; refine an existing asset while retaining the original idea alongside the result.

**The efficiency gain comes from fewer repetitive steps and reusable creative history.** The same loop supports character portraits, reference-inspired composition and style, LoRA experiments, and image-to-video motion prompting. AI output and pose fidelity depend on your models, nodes, and workflow configuration; prompts remain reviewable and editable.

The app runs at `http://127.0.0.1:8189` by default. Asset indexes and settings stay on your machine. Gemini / ChatGPT web features and Civitai lookups require internet access; local Qwen3-VL provides an offline vision option.

### Creative friction and workflow improvements

| Common ComfyUI Pain Point | How ComfyVault Solves It |
|---|---|
| **Reverse-prompting ruins LoRA faces, flips left/right, drops masks/props, or hallucinates nudity** | **3-Engine AI Vision Reverse-Prompter** (Gemini Web, ChatGPT Web, **100% Offline Uncensored Local Qwen3-VL**) with `------` character lock, camera-angle/viewer-coordinate/props/skin-surface-condition lock, and **4-level automatic exposure guard**. |
| **I2V video prompts drift into a different person/outfit after 1 second** | **Inline AI Prompt Writer** auto-detects video workflows & attaches your `LoadImage` first frame to lock character, wardrobe, and single-take scene continuity. |
| **Forgetting what raw idea produced a great AI-converted prompt** | Every generated asset automatically saves its **pre-conversion Original Prompt Idea** in the right inspector sidebar for 1-click copy, tweak, and re-conversion. |
| **Manually pasting LoRA trigger words & guessing weight limits every run** | **DB-Backed LoRA Archive** with **1-click & batch Civitai SHA256 lookup** for trigger words & min/max bounds, plus **automatic runtime trigger injection right after `------`** (keeping prompt boxes & `.json` files clean). |
| **Hard to spot subtle differences against references or A/B variants** | **Reference Split / N-Grid Compare** & **A/B Visual/Prompt/LoRA Diff** with full-width adaptive display, **cursor-anchored wheel zoom (up to 1200%)**, left-drag pan, and **Synced / Independent zoom** toggle. |
| **200+ text-only `.json` workflows & silent VRAM/RAM video stalls** | Visual Workflow Launcher with **custom icons**, **drag-to-reorder pinned workflows/nodes**, **Pick from Gallery** for `LoadImage`, **last-executed memory**, and a **Live VRAM / RAM / Step-Stall Guard**. |

---

## AI-Assisted Highlights & Key Features

### Pose creation: 3D posing and OpenPose reference control

- **3D Pose Studio**: Choose a pose, adjust joints and body orientation, and compose front, side, back, high-angle, or low-angle views. Capture a pose reference for compatible Qwen-Image 2.1 workflows.
- **Reference skeleton extraction**: Optionally extract an OpenPose / DWPose skeleton during reverse-prompting and reuse the reference and skeleton in supported workflows.
- **Krea2 pose control**: Inject pose control at runtime into compatible Krea2 workflows, with control badges and skeleton previews in asset details and comparison views.
- **Dependencies**: These features require the appropriate models, LoRAs, and custom nodes. The Krea2 control path uses `ComfyUI-Krea2-Ostris-Edit`; local vision analysis requires `AILab_QwenVL_Advanced`. Basic gallery features do not require these optional components.

### 1. 3-Engine AI Vision Reverse-Prompter & Director-Grade Fidelity Lock
- **Three Engines, Zero Extra API Bills**:
  - **Gemini Web** & **ChatGPT Web**: Reuse your existing web subscription via a persistent local browser profile (fresh chats for image reverse-prompting and unique per-turn markers to reduce reply mixing).
  - **Local Qwen3-VL (100% Offline & Uncensored)**: Calls ComfyUI's local `AILab_QwenVL_Advanced` node completely offline, with automatic VRAM unload after inference.
- **High-Fidelity Composition, Props & Skin Surface Rules**:
  - **First-Sentence Camera & Hard-Crop Lock**: Leads directly with camera elevation, pitch, azimuth, and real visible bottom crop boundary; anchors every limb and prop to **viewer-frame left/right coordinates** to prevent mirror flips.
  - **Mandatory Wardrobe, Facewear & Props Lock**: Explicitly preserves masks, respirators, glasses, headwear, harnesses, jewelry, and handheld/scene props with exact material and placement.
  - **Skin Surface Condition & Makeup Lock**: Analyzes transient surface finish — **sweat, dewy/oily specular sheen, water droplets, flushed warmth, damp hair wisps, bare-faced vs makeup & glossy/matte lip finish** — without touching your LoRA's fixed facial bone structure.
  - **4-Level Automatic Exposure Classifier**: Classifies every reference photo as `CLOTHED`, `SWIMWEAR_LINGERIE`, `PARTIAL_EXPOSURE`, or `FULL_NUDE`, strictly matching the reference coverage and auto-injecting negative-prompt guards when clothed/lingerie.
  - **Character-Locked (`------`) & Auto Aspect-Ratio**: Preserves everything above `------` untouched, strips watermarks/aspect-ratio words, and automatically matches your workflow's aspect-ratio / resolution node to the reference photo.
  - **Preview-then-Fill Flow**: After *Reverse & Preview*, the primary button switches directly to **Fill into Workflow →** so you can edit the preview and fill immediately without re-running the LLM.

### 2. Inline `AI Write` with I2V Continuity & Original Idea Archiving
- **Every Prompt Box Has `AI Write`**: Built into every prompt field in both *Create Workflow* and *Remix* modals — auto-detects the workflow's **base model** (Krea2, Qwen-Image, MOSS, MiniMax H3, Wan 2.2, LTX-2.3, Flux.2, SDXL, etc.) and **Image vs Video** medium.
- **I2V First-Frame Single-Take Lock**: For video workflows with a `LoadImage` node, `AI Write` automatically attaches the first frame so the generated motion prompt preserves exact identity, clothing, and lighting continuity from frame 1 to the end.
- **Pre-Conversion Original Prompt Saved on Every Asset**: Whatever rough idea or Chinese/English prompt you typed before AI conversion is automatically bound to the generated image/video and displayed in the right inspector drawer (`Original Prompt Idea`) for instant copy, edit, and re-conversion — while keeping converter modals clean on next open.

### 3. Smart LoRA Archive, Civitai Auto-Lookup & Zero-Clutter Auto-Triggers
- **Full Disk LoRA Scanner (`/loras`)**: Automatically scans **every local LoRA** across all ComfyUI directories (including brand-new unused models), with instant search, status tabs (`All`, `On Disk`, `Unused`, `With Triggers`, `Unconfigured`), folder filter, 6 sort modes (`Most Used`, `Recently Used`, `Newest File`, `Pick Rate`, `Name`, `File Size`), and **double-click full Lightbox preview** on sample thumbnails.
- **1-Click & Batch Civitai Parameter Sync**: Uses local `.civitai.info`, exact **SHA256 hash**, and keyword search on `civitai.red` (with `civitai.com` fallback) to automatically fetch official `trainedWords` trigger words, recommended min/max weight bounds, and model page links.
- **Automatic Runtime Trigger Injection (Right After `------`)**: Configure trigger words and weight bounds (including fixed-strength locks like `1 ~ 1`) in either **LoRA Archive** or inline inside **PowerLoraEditor**. Whenever an enabled LoRA runs, ComfyVault automatically injects its triggers right after `------` (preserving fixed character triggers above `------`, skipping duplicates) without cluttering your UI prompt box or `.json` files.

### 4. Interactive Reference Split / N-Grid & A/B Diff with Zoom & Pan
- **Reference vs Output Compare**: Auto-discovers both AI reverse-prompt references *and* workflow `LoadImage` inputs — **Side-by-Side / Overlay Slider** for 1 ref, **N-Grid** for multi-ref (generated output highlighted last).
- **A/B Visual Compare & Diff**: Full-width adaptive image panels with highlighted **Prompt Diff**, **LoRA Weight Diff**, and **Parameter Diff** tables.
- **Darkroom-Grade Inspection**: Both Reference Compare and A/B Compare support **cursor-anchored mouse wheel zoom (up to 1200%)**, **left-click drag pan**, **double-click 250% / Fit toggle**, and a **Synced vs Independent Zoom** switch.

### 5. Visual Workflow Launcher, Gallery Picker & Seamless Studio UX
- **Pick from Gallery on Every `LoadImage`**: Right next to every *Upload Image* button sits a **From Gallery** button opening an infinite-scroll masonry picker of your newest assets — click any image to import it directly into `ComfyUI/input/` server-side.
- **Custom Workflow Icons & Drag-to-Reorder**: Click any workflow's icon slot to drag, upload, or `Ctrl+V` paste a custom avatar; **drag-and-drop** to reorder pinned workflows and pinned nodes in both *Create* and *Remix* modals.
- **Remembers Your Rhythm**: Automatically selects your **last executed workflow** in both *Create* and *Convert* modals, remembers resized prompt box heights per workflow/node, and supports independent SPA routes (`/gallery`, `/loras`, `/snippets`) with browser Back/Forward and middle-click new-tab support.

### 6. Live Resource Guard, Video-First Gallery & Windows Tray Launcher
- **Real-Time VRAM / RAM / Step-Stall Guard**: Polls RAM, Commit Charge, GPU VRAM, and per-step timing every 2.5s; surfaces highlighted warning/danger banners with 1-click Abort, a left-placed 2-step anti-misclick Stop button, and exact millisecond **Gen Time** separated from **Video Length**.
- **Video-First Gallery & Self-Healing Media**: Built-in **PyAV** MP4/WebM metadata & completeness guard, centered Play/Pause (no autoplay, no loop, global single-video exclusion), self-healing thumbnail retry, WebGL2 hardware-accelerated Lightbox with lossless rotate/flip (`Q`/`E`/`H`/`V`), and a friendly auto-reconnecting status banner during server restarts.
- **Bilingual UI (EN / 中文) & Windows Tray Launcher**: Instant language switch, Dark/Light themes, 4-level font scaling, and a standalone bilingual tray app (`launcher/ComfyUILauncher.cs`) for managing ComfyUI and ComfyVault.

---

## Quick Start & Installation

> **No Node.js required for normal use!** The compiled frontend (`frontend/dist`) is pre-bundled in the repository — just install Python dependencies and run.

### Prerequisites
- An existing **ComfyUI** installation (Python 3.10–3.13; battle-tested on `ComfyUI_windows_portable`)
- **Git** (or download the repository as a `.zip`)
- **Microsoft Edge** or **Google Chrome** *(optional — only needed for Gemini/ChatGPT web prompt conversion)*

---

### Option A: ComfyUI Windows Portable (Recommended)

#### 1. Clone ComfyVault into your `ComfyUI_windows_portable` root folder
```text
ComfyUI_windows_portable/
├── ComfyUI/
├── python_embeded/
├── run_nvidia_gpu.bat
└── ComfyVault/          <-- clone here
```

```powershell
git clone https://github.com/BeckMint/comfyvault.git ComfyVault
```

#### 2. Install Python dependencies (using ComfyUI's embedded Python)
```powershell
.\python_embeded\python.exe -m pip install aiohttp watchdog pillow pyyaml
```

*(Optional — only if you want Gemini / ChatGPT web prompt conversion:)*
```powershell
.\python_embeded\python.exe -m pip install playwright
```

#### 3. Launch ComfyVault
```powershell
cd ComfyVault
..\python_embeded\python.exe -s run_vault.py
```
*(Or double-click `ComfyVault\start_vault.bat`.)*

Open **`http://127.0.0.1:8189/`** in your browser! ComfyVault automatically scans `ComfyUI/output` and `ComfyUI/user/default/workflows`. Add more gallery or workflow folders anytime in **Settings (gear icon)**.

---

### Option B: Standard Python venv / Linux / macOS

```bash
git clone https://github.com/BeckMint/comfyvault.git ComfyVault
pip install aiohttp watchdog pillow pyyaml
# Optional: for Gemini / ChatGPT web prompt converter
# pip install playwright
cd ComfyVault
python run_vault.py
```

Open **`http://127.0.0.1:8189/`** and configure your output/workflow directories in **Settings** if ComfyUI lives in another path.

---

### Updating ComfyVault
```bash
cd ComfyVault
git pull
```
Then restart `run_vault.py` and hard-refresh the browser (`Ctrl+F5`).

### Optional: Compile the Windows System Tray Launcher (ZH / EN)
Run from inside `ComfyVault\` (uses Windows' built-in .NET compiler — no Visual Studio needed):

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe `
  /nologo /target:winexe /utf8output /optimize+ `
  /out:..\ComfyUI启动器.exe `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll `
  launcher\ComfyUILauncher.cs
```

### Optional: Rebuilding the Frontend (For Developers)
Only needed if you edit files under `frontend/src/` (requires Node.js 18+):
```bash
cd ComfyVault/frontend
npm install
npm run build
```

---

## Configuration & Environment Variables

| Variable | Default | Description |
|---|---|---|
| `COMFYVAULT_HOST` | `127.0.0.1` | Host interface for ComfyVault server |
| `COMFYVAULT_PORT` | `8189` | Port for ComfyVault Web UI |
| `COMFYUI_HOST` | `127.0.0.1` | ComfyUI server host |
| `COMFYUI_PORT` | `8188` *(auto-detected)* | ComfyUI server port (auto-detects `--port <N>` in `run_nvidia_gpu.bat`) |

---

## Privacy & Security
- The management service and asset index run locally (`127.0.0.1`). Selecting Gemini / ChatGPT web engines sends your input and attached references to that provider; Civitai sync also requires internet access. Configure local Qwen3-VL for offline vision use.
- Your SQLite database (`data/vault.db`), cached WebP thumbnails (`data/thumbs/`), custom workflow icons (`data/workflow_icons/`), reference images (`data/ref_images/`), and optional browser login profile (`data/web_llm_profile/`) stay exclusively inside `ComfyVault/data/` and are ignored by `.gitignore`.

## License
Released under the [MIT License](LICENSE).
