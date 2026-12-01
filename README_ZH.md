<div align="center">

# ComfyVault `v0.2.11`

**把一句想法、一张参考图，转成可执行的 ComfyUI 创作流程。AI 辅助写词、人物与姿态控制、LoRA 自动配置、生成与对比，让创意更快落地。**

![Version](https://img.shields.io/badge/version-0.2.11-indigo) ![License](https://img.shields.io/badge/license-MIT-emerald) ![Local-First](https://img.shields.io/badge/100%25-%E6%9C%AC%E5%9C%B0%E8%BF%90%E8%A1%8C-sky) ![Bilingual](https://img.shields.io/badge/%E7%95%8C%E9%9D%A2-%E4%B8%AD%E6%96%87%20%7C%20EN-violet)

[English](README.md) · [简体中文](README_ZH.md)

<br/>

![ComfyVault 界面截图](docs/screenshot.jpg)

</div>

---

## 让创意转换更顺手

**ComfyVault 是 ComfyUI 的 AI 辅助创作工作台。** 它把「想法 / 参考图 → 提示词 → 工作流 → 生成 → 对比微调」串在同一个界面里，减少反复复制提示词、查 LoRA 触发词、翻找输入图和切换窗口的操作。ComfyUI 负责实际生成，ComfyVault 帮你把创意整理成可执行、可比较、可继续修改的任务。

### 从灵感到成品，五步完成一轮迭代

1. **给出创意**：输入中文或英文想法，上传参考图，或在 3D 姿态工作室摆出动作与机位。
2. **AI 转成提示词**：选择 Gemini 网页版、ChatGPT 网页版或本地 Qwen3-VL，辅助整理构图、光线、服装、动作和画面风格；预览后可继续修改。
3. **直接准备工作流**：保留 `------` 上方的人物固定词，填入场景描述；按功能与工作流支持情况同步参考画幅、输入图片、LoRA 触发词和姿态控制。
4. **提交生成并查看进度**：在工作台调整参数、运行已有工作流，查看任务进度和显存 / 内存告警。
5. **对比后继续创作**：放大对照参考与成品，检查提示词、LoRA 和参数差异，从历史作品继续微调；原始想法随作品保存。

**效率来自少做重复操作，并把每次尝试留下来。** 人物写真、参考图风格与构图转换、LoRA 效果试验、图生视频动作写词，都能沿用这套流程。AI 输出与姿态控制效果仍取决于模型、节点和工作流配置，生成前可以人工检查与调整。

服务默认运行于 `http://127.0.0.1:8189`。作品索引与配置保存在本机；Gemini / ChatGPT 网页功能及 Civitai 查询需要联网，本地 Qwen3-VL 可用于离线视觉分析。

### 常见创作环节与效率提升

| ComfyUI 创作高频痛点 | ComfyVault 的 AI 辅助解决方案 |
|---|---|
| **看图反推总带偏人物 LoRA、左右镜像、漏掉面具道具、或把正常穿着误判成裸露** | **三引擎 AI 看图反推**（Gemini 网页版 / ChatGPT 网页版 / **100% 离线无审核本地 Qwen3-VL**），内置 `------` 角色锁、首句机位/屏幕左右坐标锁、服装面具道具锁、**皮肤汗水/油光/妆容分析**与 **4 级裸露自动判定 + 负向保护注入**。 |
| **图生视频（I2V）写动作词，跑过 1 秒就换人换衣服** | **内置「AI 写提示词」**自动识别视频工作流并挂载 `LoadImage` 首帧图，基于首帧强锁定人物、服装、场景与一镜到底连贯动作。 |
| **用 AI 转换出满意的图后，忘了当初自己填的原始想法词** | 每张通过 AI 转换/写词生成的作品，都会自动将**「转换前原提示词」**绑定保存在右侧图片详情边栏，随时一键复制修改补充想法后再转换。 |
| **每次启用 LoRA 都要翻网页查触发词和权重范围，提示词框越堆越乱** | **数据库级 LoRA 档案（`/loras`）**：自动扫描磁盘全部本地 LoRA，支持**一键/批量联网检索 Civitai（SHA256 + 关键词）同步触发词与上下限**；启用 LoRA 出图时**运行时自动注入触发词到 `------` 之后**，界面与工作流 JSON 始终保持干净。 |
| **对比原图或 A/B 两张图，小图根本看不清皮肤/五官细节差异** | **参考原图分屏 / N 宫格对比**与 **A/B 视觉 + 提示词/LoRA/参数 Diff**：宽度自适应撑满，支持**鼠标光标锚点滚轮缩放（最高 1200%）+ 左键拖拽平移**，一键切换**同步缩放 / 独立缩放**。 |
| **几百个纯文字 `.json` 工作流难找、选输入图要切回资源管理器翻半天** | 可视化工作流启动台支持**自定义图标、置顶工作流/节点拖拽排序、记住上次执行的工作流**，每个 `LoadImage` 旁直接提供**「从资产库选择」无限瀑布流选图**，配合**实时 VRAM/RAM/单步卡顿告警**。 |

---

## AI 辅助核心亮点

### 姿态创作：3D 摆姿与 OpenPose 参考控制

- **3D 姿态工作室**：选择姿势、调整人体关节与整体朝向，设置正面、侧面、背面、俯拍或仰拍机位，生成姿态参考图供适配的 Qwen-Image 2.1 流程使用。
- **参考图骨架提取**：反推时可提取 OpenPose / DWPose 骨架，并在支持的工作流中复用参考图与骨架。
- **Krea2 姿态控制**：在适配的 Krea2 工作流中运行时接入姿态控制，并在作品详情与对比窗口查看控制标记和骨架预览。
- **依赖说明**：相关功能需要对应模型、LoRA 与自定义节点；Krea2 控制路径使用 `ComfyUI-Krea2-Ostris-Edit`，本地视觉分析需要 `AILab_QwenVL_Advanced`。基础相册功能不依赖这些可选组件。

### 1. 三引擎 AI 看图反推 & 导演级高还原规则
- **三引擎自由切换，无需额外买 API**：
  - **Gemini 网页版 / ChatGPT 网页版**：复用你现有的网页端会员，本地独立浏览器登录态持久化，参考图反推使用独立新对话，并带每轮唯一标记减少串词。
  - **本地 Qwen3-VL（100% 离线无审核）**：直连 ComfyUI 本地 `AILab_QwenVL_Advanced` 节点离线推理，跑完自动释放显存。
- **高还原度构图、道具与皮肤质感锁**：
  - **首句机位透视 + 裁切边界锁**：首句直接锁定俯拍/仰拍/视角与真实底边裁切；所有肢体与道具按**画面屏幕左右坐标**锚定，杜绝左右镜像翻转。
  - **服装、面部配饰与道具强制锁**：完整保留面具、防毒面罩、眼镜、头饰、项圈、手铐、鞭子、人台等所有穿戴与手持道具，绝不遗漏。
  - **皮肤表面状态与妆容分析**：专门观察并还原**汗水、水珠、油光高光、泛红、贴肤微湿碎发、素颜/裸妆/腮红/水光唇或雾面唇**等表面状态，同时绝不改动人物 LoRA 的固有骨相与底色。
  - **4 级裸露度自动判定与防误裸保护**：自动将参考图判定为 `正常穿着` / `泳装内衣（无露点）` / `局部裸露` / `全裸`，严格按原图尺度写词，并在无露点场景自动向负向提示词注入防裸露保护词。
  - **角色锁定模板（`------`）+ 画幅自动对齐**：保留 `------` 上方人物固定词不变，自动过滤原图水印/`@账号` 与画幅词，并将工作流分辨率/比例节点自动对齐参考图画幅。
  - **预览即用体验**：点「仅反推预览」出结果并微调后，主按钮自动变为 **「直接填入工作流 →」**，不再重复调用大模型。

### 2. 全节点内置「AI 写提示词」+ I2V 首帧防漂移 + 原想法留档
- **每个提示词框自带 `AI 写提示词`**：在*创建工作流*与*微调派生*的任意提示词框右上角均可一键唤起，自动识别当前工作流**底模**（Krea2、Qwen-Image、MOSS、MiniMax H3、Wan 2.2、LTX-2.3、Flux.2、SDXL 等）与**图片/视频类型**。
- **I2V 图生视频首帧一致性锁**：检测到视频工作流中的 `LoadImage` 首帧图时，自动勾选附带首帧给大模型参考，强制锁定一镜到底的人物、服装、场景与动作连贯性。
- **「转换前原提示词」自动绑定图片边栏**：通过 AI 转换或 AI 写词生成的新图/视频，会自动把你转换前写的原始想法保存到资产数据库并在右侧详情栏独立展示，支持一键复制补充修改后再转换；转换弹窗下次打开则保持干净空白。

### 3. 智能 LoRA 档案、Civitai 联网检索 & 自动注入触发词
- **全量本地 LoRA 扫描（独立路由 `/loras`）**：自动扫出 ComfyUI 所有配置目录下的**全部本地 LoRA（含从未出过图的新模型）**，支持实时搜索、状态标签（`全部` / `本地文件` / `未出过图` / `已配触发词` / `待配置`）、子目录筛选、6 种排序（**最多作品 / 最近使用 / 最新下载 / 精选率 / 名称 / 体积**），以及样例图**双击打开完整灯箱预览**。
- **一键 / 批量联网同步 Civitai 参数**：通过本地 `.civitai.info`、**SHA256 精确哈希**与关键词自动检索 `civitai.red`（失败回退 `civitai.com`），一键拉取官方触发词、推荐权重上下限与模型页链接并持久化入库；支持设置 **`下限 = 上限`**（如 `1 ~ 1` 固定强度，添加即用）。
- **运行时自动注入触发词（精准插在 `------` 之后）**：在「LoRA 档案」或工作流滑块行内点击 `⚡` 即可随时配置触发词与滑块上下限；工作流执行或微调时，后端自动为所有已启用的 LoRA 将触发词插入主正面提示词 **`------` 之后**（去重且不动上方人物词），界面提示词框与 `.json` 文件永远清爽不堆积。

### 4. 可缩放参考原图分屏 / 多图 N 宫格 & A/B 细节对比
- **参考原图 vs 生成成品对比**：自动识别 AI 反推参考图与工作流内所有 `LoadImage` 节点输入图——单张支持**左右分屏 / 滑块叠加**，多张自动 **N 宫格排列**（成品图高亮居末）。
- **A/B 视觉对比 & 参数/提示词 Diff**：宽屏自适应按图片宽度撑满（告别黑边小图），下方同步高亮展示提示词 Diff、LoRA 权重差异与核心参数差异。
- **细节级缩放平移**：参考对比与 A/B 对比均支持**鼠标光标锚点滚轮缩放（最高 1200%）**、**左键拖拽平移**、**双击 250% / 还原切换**，以及顶部一键切换 **「同步缩放 / 独立缩放」**。

### 5. 可视化工作流启动台 & 顺手到极致的工作室体验
- **`LoadImage` 一键「从资产库选择」**：在创建与微调弹窗的每个图片上传按钮旁，新增**「从资产库选择」**无限加载瀑布流弹窗（支持搜索、精选/高分筛选），点选任意历史图片由后端无损直传 `ComfyUI/input/`。
- **自定义工作流图标 & 拖拽排序**：点击工作流图标位可拖拽/上传/`Ctrl+V` 粘贴专属头像；置顶的工作流和置顶节点均支持**按住拖拽上下自由排序**。
- **记忆习惯 & 独立路由**：创建与转换弹窗默认自动选中**上一次执行的工作流**；自动记忆拉过的提示词框高度；顶部三大模块拥有独立路由（`/gallery`、`/loras`、`/snippets`），刷新不跳页、支持前进后退与中键新标签页打开。

### 6. 实时资源告警、视频友好相册 & Windows 系统托盘启动器
- **实时显存 / 内存 / 单步卡顿监控**：执行期每 2.5 秒采集 RAM、虚拟内存提交、GPU 显存与采样单步耗时，异常时在进度条正上方弹出高亮警示栏支持一键终止；中断按钮左移并带 **3 秒二次防误触确认**；精确区分毫秒级**生成耗时**与**视频时长**。
- **视频友好相册 & 自愈机制**：内置 **PyAV** 直读 MP4/WebM 元数据与完整性校验（杜绝 48B 半成品入库）；视频居中独立播放按钮、不自动播放不循环、全局互斥单播；缩略图并发写防冲突 + 加载失败自动分阶段重试兜底；服务重启期间显示柔和重连提示条替代生硬的 `Failed to fetch`。
- **中英文双语 + 深浅主题 + 托盘启动器**：支持 4 档字号缩放与独立双语 Windows 托盘启动器（`launcher/ComfyUILauncher.cs`），统一管理 ComfyUI 与 ComfyVault 启停。

---

## 快速安装指南

> **普通使用无需安装 Node.js！** 仓库已内置预编译前端产物（`frontend/dist`），安装 Python 依赖即可直接启动。

### 环境要求
- 已安装 **ComfyUI**（Python 3.10–3.13；在 `ComfyUI_windows_portable` 下长期实战验证）
- **Git**（或在 GitHub 直接点击 Download ZIP 解压）
- **Microsoft Edge** 或 **Google Chrome** *（可选，仅使用 Gemini / ChatGPT 网页版 AI 提示词功能时需要）*

---

### 方式一：ComfyUI Windows 便携版（推荐）

#### 1. 将 ComfyVault 克隆到 `ComfyUI_windows_portable` 根目录
```text
ComfyUI_windows_portable/
├── ComfyUI/
├── python_embeded/
├── run_nvidia_gpu.bat
└── ComfyVault/          <-- 克隆到此目录
```

```powershell
git clone https://github.com/BeckMint/comfyvault.git ComfyVault
```

#### 2. 使用 ComfyUI 自带嵌入式 Python 安装依赖
```powershell
.\python_embeded\python.exe -m pip install aiohttp watchdog pillow pyyaml
```

*（可选：如需使用 Gemini / ChatGPT 网页版 AI 提示词反推/生成，再安装 `playwright`：）*
```powershell
.\python_embeded\python.exe -m pip install playwright
```

#### 3. 启动 ComfyVault
```powershell
cd ComfyVault
..\python_embeded\python.exe -s run_vault.py
```
*（也可直接双击 `ComfyVault\start_vault.bat` 启动。）*

浏览器打开 **`http://127.0.0.1:8189/`** 即可使用！默认自动扫描 `ComfyUI/output` 与 `ComfyUI/user/default/workflows`，后续可在右上角 **设置（齿轮图标）** 随时添加更多相册或工作流目录。

---

### 方式二：标准 Python venv / Linux / macOS

```bash
git clone https://github.com/BeckMint/comfyvault.git ComfyVault
pip install aiohttp watchdog pillow pyyaml
# 可选：如需使用 Gemini / ChatGPT 网页版提示词转换
# pip install playwright
cd ComfyVault
python run_vault.py
```

打开 **`http://127.0.0.1:8189/`**，如 ComfyUI 位于其它路径，在 **设置** 中添加输出目录和工作流目录即可。

---

### 更新到最新版本
```bash
cd ComfyVault
git pull
```
拉取后重启 `run_vault.py` 并按 `Ctrl+F5` 强制刷新浏览器即可。

### 可选：编译 Windows 系统托盘启动器（支持中英文切换）
在 `ComfyVault\` 目录下执行（使用 Windows 自带 .NET 编译器，无需安装 Visual Studio）：

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe `
  /nologo /target:winexe /utf8output /optimize+ `
  /out:..\ComfyUI启动器.exe `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll `
  launcher\ComfyUILauncher.cs
```

### 可选：自行修改并重新构建前端（仅开发者需要）
仅当你修改了 `frontend/src/` 源码时需要（需 Node.js 18+）：
```bash
cd ComfyVault/frontend
npm install
npm run build
```

---

## 配置与环境变量

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `COMFYVAULT_HOST` | `127.0.0.1` | ComfyVault 监听地址 |
| `COMFYVAULT_PORT` | `8189` | ComfyVault 网页端口 |
| `COMFYUI_HOST` | `127.0.0.1` | ComfyUI 服务地址 |
| `COMFYUI_PORT` | `8188` *（自动识别）* | ComfyUI 端口（自动识别 `run_nvidia_gpu.bat` 中的 `--port <N>`） |

---

## 隐私与安全说明
- 管理服务与作品索引运行在本机（`127.0.0.1`）。选择 Gemini / ChatGPT 网页引擎时，输入内容及附带参考图会发送给所选服务；Civitai 参数同步也需要联网。离线使用请配置本地 Qwen3-VL。
- SQLite 数据库（`data/vault.db`）、WebP 缩略图缓存（`data/thumbs/`）、自定义工作流图标（`data/workflow_icons/`）、参考原图（`data/ref_images/`）与浏览器登录态（`data/web_llm_profile/`）均保存在 `ComfyVault/data/` 下，并已通过 `.gitignore` 排除。

## 开源协议
本项目基于 [MIT License](LICENSE) 开源。
