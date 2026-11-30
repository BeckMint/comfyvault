import asyncio
import ctypes
import json
import os
from pathlib import Path
from typing import Any, Dict, Optional, Set, Tuple

import aiohttp
from aiohttp import WSMsgType, web

from .comfy_bridge import ComfyBridge
from .config import COMFY_HTTP_URL, COMFY_PORT, COMFY_ROOT, FRONTEND_DIST, OUTPUT_DIR, PORTABLE_ROOT, THUMBS_DIR, VAULT_HOST, VAULT_PORT, VAULT_VERSION, ensure_dirs
from .db import VaultDB
from .scanner import AssetScanner
from .thumbnails import ensure_thumbnail
from .workflow_loader import (
    DEFAULT_WORKFLOW_DIRS,
    extract_class_types_from_raw,
    get_comfy_object_info_for_types,
    load_and_convert_workflow_file,
    remap_offline_widget_keys,
    save_edits_to_workflow_file,
    scan_workflow_dirs,
)


def _send_to_recycle_bin(file_path: Path) -> bool:
    """Safely send a file to the Windows Recycle Bin; fallback to unlink."""
    try:
        from ctypes import wintypes

        class SHFILEOPSTRUCTW(ctypes.Structure):
            _fields_ = [
                ("hwnd", wintypes.HWND),
                ("wFunc", wintypes.UINT),
                ("pFrom", wintypes.LPCWSTR),
                ("pTo", wintypes.LPCWSTR),
                ("fFlags", ctypes.c_uint16),
                ("fAnyOperationsAborted", wintypes.BOOL),
                ("hNameMappings", wintypes.LPVOID),
                ("lpszProgressTitle", wintypes.LPCWSTR),
            ]

        FO_DELETE = 0x0003
        FOF_ALLOWUNDO = 0x0040
        FOF_NOCONFIRMATION = 0x0010
        FOF_SILENT = 0x0004

        op = SHFILEOPSTRUCTW()
        op.wFunc = FO_DELETE
        op.pFrom = str(file_path) + "\0\0"
        op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT
        res = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
        return res == 0
    except Exception:
        try:
            file_path.unlink(missing_ok=True)
            return True
        except Exception:
            return False


class VaultApp:
    def __init__(self) -> None:
        ensure_dirs()
        self.db = VaultDB()
        self.ws_clients: Set[web.WebSocketResponse] = set()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.scanner = AssetScanner(self.db, notify_cb=self.broadcast_sync)
        self.bridge = ComfyBridge(self.db, self.scanner, notify_cb=self.broadcast_sync)
        self.thumb_sem = asyncio.Semaphore(3)

    def broadcast_sync(self, message: Dict[str, Any]) -> None:
        if not self.loop or self.loop.is_closed():
            return
        asyncio.run_coroutine_threadsafe(self.broadcast(message), self.loop)

    async def broadcast(self, message: Dict[str, Any]) -> None:
        if not self.ws_clients:
            return
        raw = json.dumps(message, ensure_ascii=False)
        dead = []
        for ws in list(self.ws_clients):
            try:
                await ws.send_str(raw)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.ws_clients.discard(ws)

    # --- Handlers ---
    async def handle_health(self, request: web.Request) -> web.Response:
        return web.json_response(
            {
                "ok": True,
                "comfy_status": self.bridge.state,
                "scan_status": self.scanner.status,
                "thumb_status": self.scanner.thumb_status,
                "output_dir": str(OUTPUT_DIR),
            }
        )

    async def handle_facets(self, request: web.Request) -> web.Response:
        data = await asyncio.to_thread(self.db.get_sidebar_facets)
        return web.json_response(data)

    async def handle_list_assets(self, request: web.Request) -> web.Response:
        q = request.query
        folder = q.get("folder")
        folder_exact = q.get("folder_exact") in ("1", "true", "yes")
        media_type = q.get("media_type") or None
        search = q.get("search") or None
        lora = q.get("lora") or None
        base_model = q.get("base_model") or None
        model_family = q.get("model_family") or None
        workflow_hash = q.get("workflow_hash") or None
        recipe_hash = q.get("recipe_hash") or None
        tag_id = int(q["tag_id"]) if q.get("tag_id") and q["tag_id"].isdigit() else None
        min_rating = int(q["min_rating"]) if q.get("min_rating") and q["min_rating"].isdigit() else None
        flag = q.get("flag") or None
        comfy_version = q.get("comfy_version") or None
        show_deleted = q.get("show_deleted") in ("1", "true")
        show_hidden = q.get("show_hidden") in ("1", "true")
        collapse_recipes = q.get("collapse_recipes") in ("1", "true")
        sort = q.get("sort", "newest")
        limit = max(1, min(1000, int(q.get("limit", "250"))))
        offset = max(0, int(q.get("offset", "0")))

        data = await asyncio.to_thread(
            self.db.query_assets,
            folder=folder,
            folder_exact=folder_exact,
            media_type=media_type,
            search=search,
            lora=lora,
            base_model=base_model,
            model_family=model_family,
            workflow_hash=workflow_hash,
            recipe_hash=recipe_hash,
            tag_id=tag_id,
            min_rating=min_rating,
            flag=flag,
            comfy_version=comfy_version,
            show_deleted=show_deleted,
            show_hidden=show_hidden,
            collapse_recipes=collapse_recipes,
            sort=sort,
            limit=limit,
            offset=offset,
        )
        return web.json_response(data)

    async def handle_asset_detail(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        detail = await asyncio.to_thread(self.db.get_asset_detail, asset_id)
        if not detail:
            return web.json_response({"error": "Not found"}, status=404)
        return web.json_response(detail)

    async def handle_patch_asset(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        body = await request.json()
        await asyncio.to_thread(
            self.db.update_asset_meta,
            asset_id,
            rating=body.get("rating"),
            flag=body.get("flag"),
            notes=body.get("notes"),
            is_deleted=body.get("is_deleted"),
            is_hidden=body.get("is_hidden"),
        )
        detail = await asyncio.to_thread(self.db.get_asset_detail, asset_id)
        return web.json_response(detail or {"ok": True})

    async def handle_batch_trash(self, request: web.Request) -> web.Response:
        body = await request.json()
        ids = [int(x) for x in body.get("ids") or []]
        is_deleted = 1 if body.get("is_deleted", True) else 0
        for aid in ids:
            await asyncio.to_thread(self.db.update_asset_meta, aid, is_deleted=is_deleted)
        return web.json_response({"ok": True, "count": len(ids)})

    async def handle_purge_assets(self, request: web.Request) -> web.Response:
        body = await request.json()
        ids = [int(x) for x in body.get("ids") or []]
        delete_disk = bool(body.get("delete_disk", True))
        rel_paths = await asyncio.to_thread(self.db.purge_assets, ids)
        deleted_files = 0
        if delete_disk:
            for rp in rel_paths:
                fp = self.scanner.resolve_asset_path(rp)
                if fp.exists():
                    if await asyncio.to_thread(_send_to_recycle_bin, fp):
                        deleted_files += 1
        return web.json_response({"ok": True, "purged": len(rel_paths), "deleted_files": deleted_files})

    async def handle_raw_json(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        kind = request.match_info["kind"]
        raw_p, raw_w = await asyncio.to_thread(self.db.get_raw_json, asset_id)
        target = raw_p if kind == "prompt" else raw_w
        if not target:
            return web.json_response({"error": "No metadata available"}, status=404)
        return web.json_response(target)

    async def handle_save_recipe_note(self, request: web.Request) -> web.Response:
        rhash = request.match_info["recipe_hash"]
        body = await request.json()
        await asyncio.to_thread(self.db.save_recipe_note, rhash, body.get("title", ""), body.get("notes", ""))
        return web.json_response({"ok": True})

    async def handle_create_tag(self, request: web.Request) -> web.Response:
        body = await request.json()
        name = (body.get("name") or "").strip()
        if not name:
            return web.json_response({"error": "Tag name required"}, status=400)
        tag = await asyncio.to_thread(self.db.create_or_get_tag, name, body.get("color", "#6366f1"))
        return web.json_response(tag)

    async def handle_attach_tag(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        body = await request.json()
        if body.get("tag_id"):
            tag_id = int(body["tag_id"])
            tag = None
        else:
            name = (body.get("name") or "").strip()
            if not name:
                return web.json_response({"error": "Tag name required"}, status=400)
            tag = await asyncio.to_thread(self.db.create_or_get_tag, name, body.get("color", "#6366f1"))
            tag_id = tag["id"]
        await asyncio.to_thread(self.db.set_asset_tag, asset_id, tag_id, True)
        return web.json_response({"ok": True, "tag": tag})

    async def handle_detach_tag(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        tag_id = int(request.match_info["tag_id"])
        await asyncio.to_thread(self.db.set_asset_tag, asset_id, tag_id, False)
        return web.json_response({"ok": True})

    async def handle_reroll(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        body = await request.json() if request.can_read_body else {}
        batch_count = int(body.get("batch_count", 1))
        try:
            pids = await self.bridge.reroll_asset(asset_id, batch_count=batch_count)
            return web.json_response({"ok": True, "prompt_ids": pids})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    async def handle_remix_context(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        raw_p, raw_w = await asyncio.to_thread(self.db.get_raw_json, asset_id)
        if not raw_p:
            return web.json_response({"error": "该资源缺少 API Prompt 元数据"}, status=404)
        ui_titles: Dict[str, str] = {}
        if isinstance(raw_w, dict):
            for n in raw_w.get("nodes") or []:
                if isinstance(n, dict) and "id" in n and n.get("title"):
                    ui_titles[str(n["id"])] = str(n["title"])
        ctypes = extract_class_types_from_raw(raw_p)
        obj_info = await get_comfy_object_info_for_types(ctypes)
        field_options: Dict[str, Dict[str, Any]] = {}
        from .workflow_loader import _is_widget_spec

        for nid, node in raw_p.items():
            if not isinstance(node, dict):
                continue
            ctype = node.get("class_type", "")
            meta_t = (node.get("_meta") or {}).get("title")
            if meta_t:
                ui_titles.setdefault(str(nid), str(meta_t))
            info = obj_info.get(ctype) or {}
            inp_defs = {**(info.get("input", {}).get("required") or {}), **(info.get("input", {}).get("optional") or {})}
            for k, spec in inp_defs.items():
                is_w, choices, _ = _is_widget_spec(spec)
                if is_w and choices:
                    field_options.setdefault(str(nid), {})[k] = choices

        return web.json_response(
            {
                "prompt_json": raw_p,
                "ui_titles": ui_titles,
                "field_options": field_options,
            }
        )

    def _inject_lora_triggers_sync(self, prompt_json: Dict[str, Any]) -> tuple:
        """Auto-inject DB-configured trigger words for all ENABLED LoRAs in prompt_json.
        - Returns (modified_copy, injected_triggers_list).
        - Never mutates caller's dict.
        - If the primary positive prompt has a '------' divider (character LoRA block above),
          inserts enabled LoRA triggers right AFTER '------' so the character LoRA fixed block stays untouched.
        - Skips any trigger phrase already present in the prompt (case-insensitive).
        """
        import copy
        from .parser import parse_comfy_metadata
        from .prompt_converter import split_divider_prompt

        cfg_lookup = self.db.get_lora_configs_lookup()
        if not cfg_lookup or not isinstance(prompt_json, dict):
            return prompt_json, []

        # 1. Collect all enabled LoRA names in execution order
        enabled_loras: list = []
        for _nid, node in prompt_json.items():
            if not isinstance(node, dict):
                continue
            ct = str(node.get("class_type") or "").lower()
            inputs = node.get("inputs") or {}
            if not isinstance(inputs, dict):
                continue

            # rgthree Power Lora Loader
            if "power lora" in ct or any(isinstance(v, dict) and "lora" in v for v in inputs.values()):
                for k, v in inputs.items():
                    if isinstance(v, dict) and "lora" in v:
                        if not bool(v.get("on", True)):
                            continue
                        try:
                            st = float(v.get("strength", 1.0))
                        except Exception:
                            st = 1.0
                        if abs(st) <= 1e-6:
                            continue
                        lname = str(v.get("lora") or "").strip()
                        if lname and lname.lower() != "none":
                            enabled_loras.append(lname)
                continue

            # Standard LoraLoader / LoraLoaderModelOnly
            if "lora" in ct and isinstance(inputs.get("lora_name"), str):
                lname = str(inputs["lora_name"]).strip()
                try:
                    st = float(inputs.get("strength_model", 1.0))
                except Exception:
                    st = 1.0
                if lname and lname.lower() != "none" and abs(st) > 1e-6:
                    enabled_loras.append(lname)
                continue

            # Stacker-style nodes (lora_name_1..10)
            if "lora" in ct:
                for i in range(1, 12):
                    lk = f"lora_name_{i}"
                    if isinstance(inputs.get(lk), str):
                        sw = inputs.get(f"switch_{i}")
                        if isinstance(sw, str) and sw.lower() == "off":
                            continue
                        lname = str(inputs[lk]).strip()
                        try:
                            st = float(inputs.get(f"lora_wt_{i}", inputs.get(f"model_weight_{i}", 1.0)))
                        except Exception:
                            st = 1.0
                        if lname and lname.lower() != "none" and abs(st) > 1e-6:
                            enabled_loras.append(lname)

        if not enabled_loras:
            return prompt_json, []

        # 2. Match enabled LoRAs against DB lora_configs
        raw_triggers: list = []
        seen_trigs: set = set()
        for lname in enabled_loras:
            norm = lname.replace("\\", "/").strip().lower()
            base = norm.split("/")[-1]
            cfg = cfg_lookup.get(norm) or cfg_lookup.get(base)
            if not cfg:
                continue
            tw = str(cfg.get("trigger_words") or "").strip()
            if not tw:
                continue
            key_low = tw.lower()
            if key_low not in seen_trigs:
                seen_trigs.add(key_low)
                raw_triggers.append(tw)

        if not raw_triggers:
            return prompt_json, []

        # 3. Locate primary positive prompt node
        parsed = parse_comfy_metadata(prompt_json, None)
        prompts = parsed.get("prompts") or []
        pos_nodes = [p for p in prompts if p.get("role") in ("positive", "prompt")]
        target_p = next((p for p in pos_nodes if "------" in str(p.get("text") or "")), None)
        if target_p is None and pos_nodes:
            target_p = pos_nodes[0]
        if target_p is None:
            return prompt_json, []

        nid = str(target_p["node_id"])
        ikey = str(target_p["input_key"])
        if nid not in prompt_json or not isinstance(prompt_json[nid].get("inputs"), dict):
            return prompt_json, []
        cur_text = str(prompt_json[nid]["inputs"].get(ikey) or "")
        cur_low = cur_text.lower()

        # 4. Filter out triggers already present in the prompt (e.g. character LoRA trigger above ------)
        to_inject: list = []
        for tw in raw_triggers:
            if tw.lower() in cur_low:
                continue
            to_inject.append(tw)

        if not to_inject:
            return prompt_json, []

        joined = ", ".join(to_inject)
        has_div, fixed_prefix, editable_suffix = split_divider_prompt(cur_text)
        if has_div and fixed_prefix:
            if editable_suffix.strip():
                new_text = f"{fixed_prefix.rstrip()}\n\n{joined}, {editable_suffix.lstrip()}"
            else:
                new_text = f"{fixed_prefix.rstrip()}\n\n{joined}"
        else:
            new_text = f"{joined}, {cur_text.lstrip()}" if cur_text.strip() else joined

        out_prompt = copy.deepcopy(prompt_json)
        out_prompt[nid]["inputs"][ikey] = new_text
        return out_prompt, to_inject

    async def handle_remix(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        body = await request.json()
        try:
            p_override = body.get("prompt_json")
            injected: list = []
            if isinstance(p_override, dict):
                p_override, injected = await asyncio.to_thread(self._inject_lora_triggers_sync, p_override)
            src_prompt = str(body.get("source_prompt") or "").strip() or None
            pids = await self.bridge.remix_asset(
                asset_id,
                prompt_json_override=p_override,
                prompt_edits=body.get("prompt_edits"),
                lora_edits=body.get("lora_edits"),
                param_edits=body.get("param_edits"),
                randomize_seed=bool(body.get("randomize_seed", True)),
                batch_count=int(body.get("batch_count", 1)),
                source_prompt=src_prompt,
            )
            return web.json_response({"ok": True, "prompt_ids": pids, "injected_triggers": injected})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    async def handle_save_asset_prompt(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        body = await request.json()
        edited_prompt = body.get("prompt_json")
        if not isinstance(edited_prompt, dict):
            return web.json_response({"error": "缺少参数数据"}, status=400)
        _raw_p, raw_w = await asyncio.to_thread(self.db.get_raw_json, asset_id)
        try:
            from .parser import parse_comfy_metadata

            parsed = parse_comfy_metadata(edited_prompt, raw_w)
            ok = await asyncio.to_thread(self.db.update_asset_prompt, asset_id, edited_prompt, parsed)
            if not ok:
                return web.json_response({"error": "未找到该资源"}, status=404)
            return web.json_response({"ok": True})
        except Exception as e:
            return web.json_response({"error": f"保存失败: {e}"}, status=400)

    async def handle_save_remix_as_workflow(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        body = await request.json()
        edited_prompt = body.get("prompt_json")
        raw_name = (body.get("name") or "").strip()
        if not isinstance(edited_prompt, dict) or not raw_name:
            return web.json_response({"error": "缺少工作流名称或参数"}, status=400)
        safe_name = "".join(c for c in raw_name if c not in '/\\:*?"<>|').strip()
        if not safe_name:
            return web.json_response({"error": "文件名无效"}, status=400)
        if not safe_name.lower().endswith(".json"):
            safe_name += ".json"

        wf_dirs = await asyncio.to_thread(self.db.get_setting, "workflow_dirs", DEFAULT_WORKFLOW_DIRS)
        target_dir = Path((wf_dirs[0] if wf_dirs else DEFAULT_WORKFLOW_DIRS[0])).resolve()
        target_dir.mkdir(parents=True, exist_ok=True)
        out_path = target_dir / safe_name

        _raw_p, raw_w = await asyncio.to_thread(self.db.get_raw_json, asset_id)
        try:
            if isinstance(raw_w, dict) and isinstance(raw_w.get("nodes"), list):
                out_path.write_text(json.dumps(raw_w, ensure_ascii=False, indent=2), encoding="utf-8")
                ctypes = extract_class_types_from_raw(raw_w)
                obj_info = await get_comfy_object_info_for_types(ctypes)
                await asyncio.to_thread(save_edits_to_workflow_file, out_path, edited_prompt, obj_info)
            else:
                out_path.write_text(json.dumps(edited_prompt, ensure_ascii=False, indent=2), encoding="utf-8")
            return web.json_response({"ok": True, "path": str(out_path), "filename": safe_name})
        except Exception as e:
            return web.json_response({"error": f"保存失败: {e}"}, status=400)

    async def handle_scan(self, request: web.Request) -> web.Response:
        body = await request.json() if request.can_read_body else {}
        started = self.scanner.trigger_scan_background(force_reparse=bool(body.get("force", False)))
        return web.json_response({"started": started, "status": self.scanner.status})

    async def handle_comfy_interrupt(self, request: web.Request) -> web.Response:
        try:
            await self.bridge.interrupt_execution()
            return web.json_response({"ok": True})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    def _stop_comfy_sync(self) -> int:
        import re
        import subprocess

        pids = set()
        # 1. Find PIDs listening on COMFY_PORT (8188)
        try:
            out = subprocess.check_output(
                ["netstat", "-ano"],
                text=True,
                stdin=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                timeout=5,
            )
            for m in re.finditer(rf":{COMFY_PORT}\s+.*LISTENING\s+(\d+)", out, re.IGNORECASE):
                pids.add(int(m.group(1)))
        except Exception:
            pass

        # 2. Also find python processes running ComfyUI\main.py
        try:
            out2 = subprocess.check_output(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*ComfyUI*main.py*' } | Select-Object -ExpandProperty ProcessId",
                ],
                text=True,
                stdin=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                timeout=5,
            )
            for line in out2.splitlines():
                if line.strip().isdigit():
                    pids.add(int(line.strip()))
        except Exception:
            pass

        killed = 0
        for pid in pids:
            try:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    capture_output=True,
                    stdin=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    timeout=5,
                )
                killed += 1
            except Exception:
                pass
        return killed

    def _start_comfy_sync(self) -> None:
        import subprocess

        bat = PORTABLE_ROOT / "run_nvidia_gpu.bat"
        if not bat.exists():
            raise FileNotFoundError(f"找不到启动脚本: {bat}")
        # Launch ComfyUI in its own minimized console with explicit working directory
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 7  # SW_SHOWMINNOACTIVE
        subprocess.Popen(
            ["cmd.exe", "/c", str(bat)],
            cwd=str(PORTABLE_ROOT),
            startupinfo=si,
            creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0),
        )

    async def handle_comfy_control(self, request: web.Request) -> web.Response:
        body = await request.json()
        action = (body.get("action") or "").strip().lower()
        try:
            if action == "start":
                if self.bridge.state.get("online"):
                    return web.json_response({"ok": True, "message": "ComfyUI 已在运行中"})
                await asyncio.to_thread(self._start_comfy_sync)
                return web.json_response({"ok": True, "message": "正在启动 ComfyUI，请稍候..."})
            elif action == "stop":
                killed = await asyncio.to_thread(self._stop_comfy_sync)
                return web.json_response({"ok": True, "message": f"已关闭 ComfyUI（停止 {killed} 个进程）"})
            elif action == "restart":
                await asyncio.to_thread(self._stop_comfy_sync)
                await asyncio.sleep(1.2)
                await asyncio.to_thread(self._start_comfy_sync)
                return web.json_response({"ok": True, "message": "正在重启 ComfyUI，请稍候..."})
            else:
                return web.json_response({"error": f"不支持的操作: {action}"}, status=400)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    async def handle_list_workflow_templates(self, request: web.Request) -> web.Response:
        items = await asyncio.to_thread(self.db.list_workflow_templates)
        return web.json_response({"items": items})

    async def handle_get_workflow_template(self, request: web.Request) -> web.Response:
        wf_hash = request.match_info["wf_hash"]
        tpl = await asyncio.to_thread(self.db.get_workflow_template, wf_hash)
        if not tpl:
            return web.json_response({"error": "工作流模板不存在"}, status=404)
        return web.json_response(tpl)

    async def handle_rename_workflow_template(self, request: web.Request) -> web.Response:
        wf_hash = request.match_info["wf_hash"]
        body = await request.json()
        await asyncio.to_thread(self.db.rename_workflow_template, wf_hash, body.get("name", ""))
        return web.json_response({"ok": True})

    @staticmethod
    def _inject_krea2_openpose_control(
        prompt_json: Dict[str, Any],
        openpose_image: str,
        strength: float,
    ) -> Tuple[Dict[str, Any], bool]:
        """Dynamically splice Krea2 OpenPose Control LoRA (ai-toolkit / Ostris Edit arch) into any Krea2 workflow at runtime."""
        if not openpose_image or strength <= 0:
            return prompt_json, False
        # Skip if workflow already has Ostris Edit / Krea2 Control nodes
        if any(
            isinstance(n, dict)
            and str(n.get("class_type") or "") in ("Krea2ControlLoRALoader", "Krea2OstrisEditModelPatch", "TextEncodeKrea2OstrisEdit")
            for n in prompt_json.values()
        ):
            return prompt_json, False

        # Find Krea2 UNETLoader, VAELoader, and primary KSampler/KSamplerAdvanced
        is_krea2 = False
        vae_nid = None
        sampler_nid = None
        for nid, node in prompt_json.items():
            if not isinstance(node, dict):
                continue
            ct = str(node.get("class_type") or "")
            ins = node.get("inputs") or {}
            if ct == "UNETLoader" and "krea2" in str(ins.get("unet_name") or "").lower():
                is_krea2 = True
            elif ct == "VAELoader" and vae_nid is None:
                vae_nid = str(nid)
            elif ct in ("KSampler", "KSamplerAdvanced") and sampler_nid is None:
                if isinstance(ins.get("model"), list) and isinstance(ins.get("latent_image"), list):
                    sampler_nid = str(nid)

        if not (is_krea2 and vae_nid and sampler_nid):
            return prompt_json, False

        import copy
        out = copy.deepcopy(prompt_json)
        s_in = out[sampler_nid]["inputs"]
        orig_model_ref = s_in["model"]
        orig_pos_ref = s_in.get("positive")

        # 1. Load skeleton image & scale it to latent resolution
        out["__cv_pose_load"] = {
            "class_type": "LoadImage",
            "_meta": {"title": "ComfyVault OpenPose 骨架图"},
            "inputs": {"image": openpose_image},
        }
        out["__cv_pose_scale"] = {
            "class_type": "FluxKontextImageScale",
            "_meta": {"title": "ComfyVault OpenPose 骨架尺寸对齐"},
            "inputs": {"image": ["__cv_pose_load", 0]},
        }

        # 2. Patch model with kv_cache=True (author official setup) and apply OpenPose LoRA
        out["__cv_pose_patch"] = {
            "class_type": "Krea2OstrisEditModelPatch",
            "_meta": {"title": "ComfyVault Krea2 Ostris Edit 骨架控姿挂载"},
            "inputs": {
                "model": orig_model_ref,
                "kv_cache": True,
            },
        }
        out["__cv_pose_lora"] = {
            "class_type": "LoraLoaderModelOnly",
            "_meta": {"title": "ComfyVault Krea2 OpenPose Control LoRA"},
            "inputs": {
                "model": ["__cv_pose_patch", 0],
                "lora_name": "Krea2\\krea2_turbo_openpose_controlnet.safetensors",
                "strength_model": float(strength),
            },
        }
        s_in["model"] = ["__cv_pose_lora", 0]

        # 3. For Krea2 Turbo edit/pose models, CFG must be 1.0 to eliminate black spots & noise burn-in
        if "cfg" in s_in:
            try:
                if float(s_in["cfg"]) > 1.0:
                    s_in["cfg"] = 1.0
            except Exception:
                pass

        # 4. Wire positive conditioning through TextEncodeKrea2OstrisEdit + FluxKontextMultiReferenceLatentMethod
        if isinstance(orig_pos_ref, list) and len(orig_pos_ref) >= 1:
            pos_nid = str(orig_pos_ref[0])
            pos_node = out.get(pos_nid)
            if (
                isinstance(pos_node, dict)
                and str(pos_node.get("class_type") or "") == "CLIPTextEncode"
                and isinstance(pos_node.get("inputs"), dict)
                and "clip" in pos_node["inputs"]
            ):
                out["__cv_pose_cond_pos"] = {
                    "class_type": "TextEncodeKrea2OstrisEdit",
                    "_meta": {"title": "ComfyVault Krea2 正向骨架编码"},
                    "inputs": {
                        "clip": pos_node["inputs"]["clip"],
                        "prompt": pos_node["inputs"].get("text", ""),
                        "vae": [vae_nid, 0],
                        "image1": ["__cv_pose_scale", 0],
                    },
                }
                out["__cv_pose_ref_pos"] = {
                    "class_type": "FluxKontextMultiReferenceLatentMethod",
                    "_meta": {"title": "ComfyVault 正向参考潜空间模式"},
                    "inputs": {
                        "conditioning": ["__cv_pose_cond_pos", 0],
                        "reference_latents_method": "index_timestep_zero",
                    },
                }
                s_in["positive"] = ["__cv_pose_ref_pos", 0]

        # 5. Wire negative conditioning through TextEncodeKrea2OstrisEdit + FluxKontextMultiReferenceLatentMethod
        orig_neg_ref = s_in.get("negative")
        if isinstance(orig_neg_ref, list) and len(orig_neg_ref) >= 1:
            neg_nid = str(orig_neg_ref[0])
            neg_node = out.get(neg_nid)
            if (
                isinstance(neg_node, dict)
                and str(neg_node.get("class_type") or "") == "CLIPTextEncode"
                and isinstance(neg_node.get("inputs"), dict)
                and "clip" in neg_node["inputs"]
            ):
                out["__cv_pose_cond_neg"] = {
                    "class_type": "TextEncodeKrea2OstrisEdit",
                    "_meta": {"title": "ComfyVault Krea2 负向骨架编码"},
                    "inputs": {
                        "clip": neg_node["inputs"]["clip"],
                        "prompt": neg_node["inputs"].get("text", ""),
                        "vae": [vae_nid, 0],
                        "image1": ["__cv_pose_scale", 0],
                    },
                }
                out["__cv_pose_ref_neg"] = {
                    "class_type": "FluxKontextMultiReferenceLatentMethod",
                    "_meta": {"title": "ComfyVault 负向参考潜空间模式"},
                    "inputs": {
                        "conditioning": ["__cv_pose_cond_neg", 0],
                        "reference_latents_method": "index_timestep_zero",
                    },
                }
                s_in["negative"] = ["__cv_pose_ref_neg", 0]

        return out, True

    async def handle_run_workflow(self, request: web.Request) -> web.Response:
        body = await request.json()
        prompt_json = body.get("prompt_json")
        if not isinstance(prompt_json, dict) or not prompt_json:
            return web.json_response({"error": "无效的 prompt_json"}, status=400)
        try:
            # If the workflow was opened while ComfyUI was offline, auto-remap widget_0/widget_1 keys to live ComfyUI input names
            has_offline_widgets = any(
                isinstance(n, dict)
                and isinstance(n.get("inputs"), dict)
                and any(k.startswith("widget_") and k[7:].isdigit() for k in n["inputs"].keys())
                for n in prompt_json.values()
            )
            if has_offline_widgets:
                ctypes = extract_class_types_from_raw(prompt_json)
                obj_info = await get_comfy_object_info_for_types(ctypes)
                if obj_info:
                    prompt_json = remap_offline_widget_keys(prompt_json, obj_info)

            ref_img = str(body.get("reference_image") or "").strip() or None
            if ref_img:
                ref_img = Path(ref_img).name
            src_prompt = str(body.get("source_prompt") or "").strip() or None
            openpose_img = str(body.get("openpose_image") or "").strip() or None
            openpose_strength = float(body.get("openpose_strength") or 0.0)
            prompt_to_run, injected = await asyncio.to_thread(self._inject_lora_triggers_sync, prompt_json)
            pose_applied = False
            if openpose_img and openpose_strength > 0:
                prompt_to_run, pose_applied = self._inject_krea2_openpose_control(
                    prompt_to_run, openpose_img, openpose_strength
                )
            pids = await self.bridge.run_custom_prompt(
                prompt_to_run,
                body.get("workflow_json"),
                randomize_seed=bool(body.get("randomize_seed", True)),
                batch_count=int(body.get("batch_count", 1)),
                reference_image=ref_img,
                source_prompt=src_prompt,
            )
            return web.json_response(
                {
                    "ok": True,
                    "prompt_ids": pids,
                    "injected_triggers": injected,
                    "openpose_applied": pose_applied,
                }
            )
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    async def handle_comfy_upload_image(self, request: web.Request) -> web.Response:
        reader = await request.multipart()
        field = await reader.next()
        if not field:
            return web.json_response({"error": "未收到图片文件"}, status=400)
        filename = field.filename or "upload.png"
        data = await field.read()
        try:
            res = await self.bridge.upload_image(filename, data, field.headers.get("Content-Type", "image/png"))
            return web.json_response(res)
        except Exception:
            # Offline fallback: write directly to ComfyUI/input so users can upload & preview even when ComfyUI is stopped
            try:
                safe_name = Path(filename).name
                safe_name = "".join(c for c in safe_name if c not in '/\\:*?"<>|').strip() or "upload.png"
                input_dir = (COMFY_ROOT / "input").resolve()
                input_dir.mkdir(parents=True, exist_ok=True)
                target = input_dir / safe_name
                if target.exists():
                    stem, suf = target.stem, target.suffix
                    idx = 1
                    while (input_dir / f"{stem}_{idx}{suf}").exists():
                        idx += 1
                    target = input_dir / f"{stem}_{idx}{suf}"
                await asyncio.to_thread(target.write_bytes, data)
                return web.json_response({"name": target.name, "subfolder": "", "type": "input"})
            except Exception as e2:
                return web.json_response({"error": str(e2)}, status=400)

    async def handle_comfy_import_asset(self, request: web.Request) -> web.Response:
        """Import an existing ComfyVault asset image directly into ComfyUI/input for LoadImage nodes."""
        import mimetypes

        body = await request.json()
        asset_id = body.get("asset_id")
        if not asset_id:
            return web.json_response({"error": "缺少 asset_id"}, status=400)
        row = await asyncio.to_thread(self.db.get_asset_path_row, int(asset_id))
        if not row:
            return web.json_response({"error": "未找到该资产"}, status=404)
        fp = self.scanner.resolve_asset_path(row["rel_path"]).resolve()
        if not fp.exists() or not fp.is_file():
            return web.json_response({"error": "资产文件不存在"}, status=404)

        data = await asyncio.to_thread(fp.read_bytes)
        ctype = mimetypes.guess_type(fp.name)[0] or "image/png"
        try:
            res = await self.bridge.upload_image(fp.name, data, ctype)
            return web.json_response(res)
        except Exception:
            try:
                safe_name = "".join(c for c in fp.name if c not in '/\\:*?"<>|').strip() or "asset.png"
                input_dir = (COMFY_ROOT / "input").resolve()
                input_dir.mkdir(parents=True, exist_ok=True)
                target = input_dir / safe_name
                await asyncio.to_thread(target.write_bytes, data)
                return web.json_response({"name": target.name, "subfolder": "", "type": "input"})
            except Exception as e2:
                return web.json_response({"error": str(e2)}, status=400)

    async def handle_comfy_input_image(self, request: web.Request) -> web.StreamResponse:
        name = (request.query.get("name") or "").replace("\\", "/").strip("/")
        if not name or ".." in name.split("/"):
            raise web.HTTPNotFound()
        input_dir = (COMFY_ROOT / "input").resolve()
        fp = (input_dir / name).resolve()
        if not str(fp).lower().startswith(str(input_dir).lower() + os.sep) or not fp.is_file():
            raise web.HTTPNotFound()
        resp = web.FileResponse(fp)
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    def _get_lora_dirs(self) -> list:
        """Return ComfyUI's default loras dir plus any loras dirs configured in extra_model_paths.yaml."""
        dirs = []
        seen = set()

        def _add(p: Path) -> None:
            try:
                rp = p.resolve()
                key = str(rp).lower()
                if key not in seen and rp.exists() and rp.is_dir():
                    seen.add(key)
                    dirs.append(rp)
            except Exception:
                pass

        _add(COMFY_ROOT / "models" / "loras")
        yaml_path = COMFY_ROOT / "extra_model_paths.yaml"
        if yaml_path.exists():
            try:
                import yaml

                cfg = yaml.safe_load(yaml_path.read_text(encoding="utf-8", errors="ignore")) or {}
                if isinstance(cfg, dict):
                    for section in cfg.values():
                        if not isinstance(section, dict):
                            continue
                        base = section.get("base_path")
                        loras_val = section.get("loras")
                        if not loras_val:
                            continue
                        raw_list = str(loras_val).splitlines() if isinstance(loras_val, str) else (loras_val if isinstance(loras_val, list) else [])
                        for item in raw_list:
                            s = str(item).strip()
                            if not s:
                                continue
                            p = Path(s)
                            if not p.is_absolute() and base:
                                p = Path(str(base).strip()) / p
                            _add(p)
            except Exception:
                pass
        return dirs

    def _detect_lora_ranges_sync(self, lora_names: list) -> Dict[str, Dict[str, Any]]:
        """Auto-detect recommended [min, max] per LoRA from:
        1) Local sidecar .civitai.info / .metadata.json / .rgthree-info.json descriptions & tags (across all lora dirs)
        2) Historical usage min/max in vault.db
        """
        import re

        lora_dirs = self._get_lora_dirs()
        ranges: Dict[str, Dict[str, Any]] = {}

        # 1. Historical usage stats from vault.db
        hist_bounds: Dict[str, tuple] = {}
        try:
            rows = self.db._conn().execute(
                """
                SELECT lora_name, MIN(strength_model) AS mn, MAX(strength_model) AS mx
                FROM asset_loras WHERE enabled = 1 GROUP BY lora_name
                """
            ).fetchall()
            for r in rows:
                norm = str(r["lora_name"]).replace("\\", "/").lower()
                hist_bounds[norm] = (float(r["mn"]), float(r["mx"]))
        except Exception:
            pass

        range_re = re.compile(
            r"(?:range|weight|strength|recommended|建议|权重|范围)[^0-9\-−]{0,35}([-−]?\d+(?:\.\d+)?)\s*(?:to|~|-|–|—|至|到)\s*([-−]?\d+(?:\.\d+)?)",
            re.IGNORECASE,
        )
        html_re = re.compile(r"<[^>]+>")

        for name in lora_names:
            rel_norm = name.replace("\\", "/")
            detected = None

            # Check sidecar files across all configured LoRA directories
            for loras_dir in lora_dirs:
                fp = loras_dir / rel_norm
                stem = fp.with_suffix("")
                for cand in (
                    Path(str(stem) + ".civitai.info"),
                    Path(str(stem) + ".metadata.json"),
                    Path(str(fp) + ".rgthree-info.json"),
                ):
                    if not cand.exists():
                        continue
                    try:
                        data = json.loads(cand.read_text(encoding="utf-8", errors="ignore"))
                        if not isinstance(data, dict):
                            continue
                        # Explicit rgthree / metadata min/max if present
                        if isinstance(data.get("strengthMin"), (int, float)) and isinstance(data.get("strengthMax"), (int, float)):
                            detected = {"min": float(data["strengthMin"]), "max": float(data["strengthMax"]), "source": "metadata"}
                            break
                        # Parse description / usage_tips HTML
                        texts = [
                            str(data.get("description") or ""),
                            str((data.get("model") or {}).get("description") or ""),
                            str(data.get("usage_tips") or ""),
                        ]
                        plain = html_re.sub(" ", " ".join(texts))
                        matches = range_re.findall(plain)
                        valid_pairs = []
                        for a_s, b_s in matches:
                            a = float(a_s.replace("−", "-"))
                            b = float(b_s.replace("−", "-"))
                            if b > a and -20 <= a <= 20 and -20 <= b <= 20:
                                valid_pairs.append((a, b))
                        if valid_pairs:
                            mn = min(0.0, min(p[0] for p in valid_pairs))
                            mx = max(2.0, max(p[1] for p in valid_pairs))
                            detected = {"min": mn, "max": mx, "source": "civitai_info"}
                            break
                        tags = [str(t).lower() for t in ((data.get("model") or {}).get("tags") or data.get("tags") or [])]
                        if "slider" in tags:
                            detected = {"min": -5.0, "max": 8.0, "source": "civitai_slider_tag"}
                            break
                    except Exception:
                        continue
                if detected:
                    break

            if not detected:
                # Expand from user's historical usage if outside default -2..2
                hb = hist_bounds.get(rel_norm.lower())
                if hb and (hb[0] < -2.0 or hb[1] > 2.0):
                    detected = {
                        "min": float(min(-2.0, int(hb[0]) - 1)),
                        "max": float(max(2.0, int(hb[1]) + 1)),
                        "source": "history",
                    }

            if detected:
                ranges[name] = detected
                ranges[rel_norm] = detected

        return ranges

    async def handle_comfy_loras(self, request: web.Request) -> web.Response:
        # 1. Always fetch live (uncached) LoRA list from ComfyUI /models/loras so newly added LoRAs appear immediately
        items = None
        try:
            async with aiohttp.ClientSession() as session:
                async with session.get(
                    f"{COMFY_HTTP_URL}/models/loras",
                    timeout=aiohttp.ClientTimeout(total=4),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        if isinstance(data, list):
                            items = [str(x) for x in data]
        except Exception:
            pass

        if not items:
            # 2. Fallback: scan all configured LoRA dirs (default + extra_model_paths.yaml)
            def _scan_local_loras() -> list:
                seen_lower = set()
                out = []
                for loras_dir in self._get_lora_dirs():
                    for root, _dirs, files in os.walk(loras_dir):
                        for fn in files:
                            if fn.lower().endswith((".safetensors", ".pt", ".ckpt", ".bin")):
                                rel = str((Path(root) / fn).relative_to(loras_dir))
                                key = rel.replace("\\", "/").lower()
                                if key not in seen_lower:
                                    seen_lower.add(key)
                                    out.append(rel)
                out.sort(key=lambda s: s.lower())
                return out

            items = await asyncio.to_thread(_scan_local_loras)

        ranges = await asyncio.to_thread(self._detect_lora_ranges_sync, items)
        cfg_lookup = await asyncio.to_thread(self.db.get_lora_configs_lookup)
        triggers: Dict[str, str] = {}
        # First seed triggers & DB ranges from every DB config (works even if ComfyUI is offline or item path differs)
        for key, cfg in cfg_lookup.items():
            if not cfg:
                continue
            tw_s = str(cfg.get("trigger_words") or "").strip()
            if tw_s:
                triggers[key] = tw_s
                base_k = key.split("/")[-1]
                if base_k:
                    triggers[base_k] = tw_s
            cmin = cfg.get("min_strength")
            cmax = cfg.get("max_strength")
            if cmin is not None and cmax is not None and float(cmax) >= float(cmin):
                rng_obj = {"min": float(cmin), "max": float(cmax), "source": "db"}
                ranges[key] = rng_obj
                base_k = key.split("/")[-1]
                if base_k:
                    ranges[base_k] = rng_obj
        for item in items:
            norm = str(item).replace("\\", "/").strip().lower()
            base = norm.split("/")[-1]
            cfg = cfg_lookup.get(norm) or cfg_lookup.get(base)
            if not cfg:
                continue
            if cfg.get("trigger_words"):
                tw_s = str(cfg["trigger_words"])
                triggers[item] = tw_s
                triggers[norm] = tw_s
                if base:
                    triggers[base] = tw_s
            cmin = cfg.get("min_strength")
            cmax = cfg.get("max_strength")
            if cmin is not None and cmax is not None and float(cmax) >= float(cmin):
                rng_obj = {"min": float(cmin), "max": float(cmax), "source": "db"}
                ranges[item] = rng_obj
                ranges[norm] = rng_obj
                if base:
                    ranges[base] = rng_obj
        return web.json_response({"items": items, "ranges": ranges, "triggers": triggers})

    async def handle_get_settings(self, request: web.Request) -> web.Response:
        wf_dirs = await asyncio.to_thread(self.db.get_setting, "workflow_dirs", DEFAULT_WORKFLOW_DIRS)
        if not isinstance(wf_dirs, list):
            wf_dirs = list(DEFAULT_WORKFLOW_DIRS)
        out_dirs = await asyncio.to_thread(self.db.get_setting, "output_dirs", [str(OUTPUT_DIR)])
        if not isinstance(out_dirs, list) or not out_dirs:
            out_dirs = [str(OUTPUT_DIR)]
        return web.json_response({"workflow_dirs": wf_dirs, "output_dirs": out_dirs})

    async def handle_put_settings(self, request: web.Request) -> web.Response:
        body = await request.json()
        wf_dirs = body.get("workflow_dirs")
        out_dirs = body.get("output_dirs")
        if wf_dirs is not None:
            if not isinstance(wf_dirs, list):
                return web.json_response({"error": "workflow_dirs 必须为路径列表"}, status=400)
            cleaned_wf = [str(d).strip() for d in wf_dirs if str(d).strip()]
            await asyncio.to_thread(self.db.set_setting, "workflow_dirs", cleaned_wf)
        else:
            cleaned_wf = await asyncio.to_thread(self.db.get_setting, "workflow_dirs", DEFAULT_WORKFLOW_DIRS)

        output_changed = False
        if out_dirs is not None:
            if not isinstance(out_dirs, list):
                return web.json_response({"error": "output_dirs 必须为路径列表"}, status=400)
            cleaned_out = [str(d).strip() for d in out_dirs if str(d).strip()]
            if not cleaned_out:
                cleaned_out = [str(OUTPUT_DIR)]
            old_out = await asyncio.to_thread(self.db.get_setting, "output_dirs", [str(OUTPUT_DIR)])
            await asyncio.to_thread(self.db.set_setting, "output_dirs", cleaned_out)
            if cleaned_out != old_out:
                output_changed = True
                await asyncio.to_thread(self.scanner.reload_watchers)
                self.scanner.trigger_scan_background(force_reparse=False)
        else:
            cleaned_out = await asyncio.to_thread(self.db.get_setting, "output_dirs", [str(OUTPUT_DIR)])

        return web.json_response(
            {
                "ok": True,
                "workflow_dirs": cleaned_wf,
                "output_dirs": cleaned_out,
                "output_rescan_triggered": output_changed,
            }
        )

    @staticmethod
    def _workflow_icon_key(wf_path: str) -> str:
        import hashlib

        norm = os.path.normpath(str(wf_path or "").strip()).lower()
        return hashlib.md5(norm.encode("utf-8")).hexdigest()[:16]

    async def handle_list_workflow_files(self, request: web.Request) -> web.Response:
        from .config import DATA_DIR

        force = request.query.get("force") in ("1", "true")
        wf_dirs = await asyncio.to_thread(self.db.get_setting, "workflow_dirs", DEFAULT_WORKFLOW_DIRS)
        if not isinstance(wf_dirs, list):
            wf_dirs = list(DEFAULT_WORKFLOW_DIRS)
        cached = await asyncio.to_thread(self.db.get_workflow_files_cache)
        items, upserts, deleted = await asyncio.to_thread(scan_workflow_dirs, wf_dirs, cached, force)
        if upserts or deleted:
            await asyncio.to_thread(self.db.sync_workflow_files_cache, upserts, deleted)

        icon_dir = DATA_DIR / "workflow_icons"
        enriched = []
        for it in items:
            row = dict(it)
            key = self._workflow_icon_key(row.get("path") or "")
            icon_file = icon_dir / f"{key}.webp"
            if icon_file.is_file():
                try:
                    v = icon_file.stat().st_mtime_ns
                except OSError:
                    v = 0
                row["icon_url"] = f"/api/workflow-icons/{key}.webp?v={v}"
            else:
                row["icon_url"] = None
            enriched.append(row)

        return web.json_response(
            {
                "workflow_dirs": wf_dirs,
                "items": enriched,
                "updated_count": len(upserts),
                "cached_count": len(enriched) - len(upserts),
            }
        )

    async def handle_upload_workflow_icon(self, request: web.Request) -> web.Response:
        import io
        from PIL import Image, ImageOps
        from .config import DATA_DIR

        if not (request.content_type or "").lower().startswith("multipart/"):
            return web.json_response({"error": "需要 multipart 表单上传图片"}, status=400)

        reader = await request.multipart()
        wf_path = ""
        img_bytes = b""
        while True:
            part = await reader.next()
            if part is None:
                break
            if part.name == "path":
                wf_path = (await part.text()).strip()
            elif part.name == "image":
                img_bytes = await part.read(decode=False)

        if not wf_path or not img_bytes:
            return web.json_response({"error": "缺少工作流路径或图片内容"}, status=400)

        key = self._workflow_icon_key(wf_path)
        icon_dir = DATA_DIR / "workflow_icons"
        icon_dir.mkdir(parents=True, exist_ok=True)
        out_path = icon_dir / f"{key}.webp"

        def _save_icon() -> int:
            with Image.open(io.BytesIO(img_bytes)) as im:
                im = ImageOps.exif_transpose(im)
                if im.mode not in ("RGB", "RGBA"):
                    im = im.convert("RGBA")
                fitted = ImageOps.fit(im, (160, 160), Image.Resampling.LANCZOS)
                fitted.save(out_path, format="WEBP", quality=88, method=4)
            return out_path.stat().st_mtime_ns

        try:
            ver = await asyncio.to_thread(_save_icon)
        except Exception as e:
            return web.json_response({"error": f"图片处理失败: {e}"}, status=400)

        return web.json_response({"ok": True, "icon_url": f"/api/workflow-icons/{key}.webp?v={ver}"})

    async def handle_delete_workflow_icon(self, request: web.Request) -> web.Response:
        from .config import DATA_DIR

        body = await request.json()
        wf_path = str(body.get("path") or "").strip()
        if not wf_path:
            return web.json_response({"error": "缺少工作流路径"}, status=400)
        key = self._workflow_icon_key(wf_path)
        icon_file = DATA_DIR / "workflow_icons" / f"{key}.webp"
        try:
            if icon_file.exists():
                icon_file.unlink()
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)
        return web.json_response({"ok": True})

    async def handle_workflow_icon(self, request: web.Request) -> web.StreamResponse:
        from .config import DATA_DIR

        name = Path(request.match_info["name"]).name
        p = DATA_DIR / "workflow_icons" / name
        if not p.exists() or not p.is_file():
            return web.Response(status=404)
        return web.FileResponse(p, headers={"Cache-Control": "public, max-age=31536000"})

    async def handle_load_workflow_file(self, request: web.Request) -> web.Response:
        body = await request.json()
        raw_path = (body.get("path") or "").strip()
        if not raw_path:
            return web.json_response({"error": "缺少工作流文件路径"}, status=400)
        fp = Path(raw_path).resolve()
        # Security guard: ensure file is inside one of the configured workflow_dirs
        wf_dirs = await asyncio.to_thread(self.db.get_setting, "workflow_dirs", DEFAULT_WORKFLOW_DIRS)
        allowed = False
        for d in wf_dirs or []:
            try:
                base = Path(d).resolve()
                if str(fp).lower().startswith(str(base).lower() + os.sep):
                    allowed = True
                    break
            except Exception:
                continue
        if not allowed or not fp.exists() or not fp.is_file():
            return web.json_response({"error": "工作流文件不存在或不在已配置目录中"}, status=404)

        try:
            raw = await asyncio.to_thread(lambda: json.loads(fp.read_text(encoding="utf-8", errors="ignore")))
            ctypes = extract_class_types_from_raw(raw)
            obj_info = await get_comfy_object_info_for_types(ctypes)
            data = await asyncio.to_thread(load_and_convert_workflow_file, fp, obj_info)
            return web.json_response(data)
        except Exception as e:
            return web.json_response({"error": f"解析工作流失败: {e}"}, status=400)

    async def handle_save_workflow_file(self, request: web.Request) -> web.Response:
        body = await request.json()
        raw_path = (body.get("path") or "").strip()
        edited_prompt = body.get("prompt_json")
        if not raw_path or not isinstance(edited_prompt, dict):
            return web.json_response({"error": "缺少路径或工作流参数"}, status=400)
        fp = Path(raw_path).resolve()
        wf_dirs = await asyncio.to_thread(self.db.get_setting, "workflow_dirs", DEFAULT_WORKFLOW_DIRS)
        allowed = False
        for d in wf_dirs or []:
            try:
                base = Path(d).resolve()
                if str(fp).lower().startswith(str(base).lower() + os.sep):
                    allowed = True
                    break
            except Exception:
                continue
        if not allowed or not fp.exists() or not fp.is_file():
            return web.json_response({"error": "工作流文件不存在或不在已配置目录中"}, status=404)

        try:
            raw = await asyncio.to_thread(lambda: json.loads(fp.read_text(encoding="utf-8", errors="ignore")))
            ctypes = extract_class_types_from_raw(raw)
            obj_info = await get_comfy_object_info_for_types(ctypes)
            res = await asyncio.to_thread(save_edits_to_workflow_file, fp, edited_prompt, obj_info)
            return web.json_response(res)
        except Exception as e:
            return web.json_response({"error": f"保存工作流失败: {e}"}, status=400)

    async def _inspect_workflow_prompt_info(self, raw_path: str) -> Dict[str, Any]:
        from .parser import parse_comfy_metadata
        from .prompt_converter import split_divider_prompt

        fp = Path(raw_path).resolve()
        wf_dirs = await asyncio.to_thread(self.db.get_setting, "workflow_dirs", DEFAULT_WORKFLOW_DIRS)
        allowed = False
        for d in wf_dirs or []:
            try:
                base = Path(d).resolve()
                if str(fp).lower().startswith(str(base).lower() + os.sep):
                    allowed = True
                    break
            except Exception:
                continue
        if not allowed or not fp.exists() or not fp.is_file():
            raise FileNotFoundError("工作流文件不存在或不在已配置目录中")

        raw = await asyncio.to_thread(lambda: json.loads(fp.read_text(encoding="utf-8", errors="ignore")))
        ctypes = extract_class_types_from_raw(raw)
        obj_info = await get_comfy_object_info_for_types(ctypes)
        loaded = await asyncio.to_thread(load_and_convert_workflow_file, fp, obj_info)
        prompt_json = loaded.get("prompt_json") or {}
        workflow_json = loaded.get("workflow_json")
        ui_titles = loaded.get("ui_titles") or {}
        parsed = parse_comfy_metadata(prompt_json, workflow_json)
        prompts = parsed.get("prompts") or []

        # Fallback when ComfyUI is offline (widget keys are named widget_0, widget_1, ...)
        if not prompts and isinstance(prompt_json, dict):
            prompt_ct_hints = ("textencode", "prompt", "clip", "string", "text")
            for nid, node in prompt_json.items():
                if not isinstance(node, dict):
                    continue
                ct = str(node.get("class_type") or "")
                ctl = ct.lower()
                if not any(h in ctl for h in prompt_ct_hints) or "clipseg" in ctl or "cliploader" in ctl:
                    continue
                inputs = node.get("inputs") or {}
                title = str(ui_titles.get(str(nid)) or (node.get("_meta") or {}).get("title") or ct)
                tl = title.lower()
                for k, v in inputs.items():
                    if not isinstance(v, str) or len(v.strip()) < 10:
                        continue
                    role = "negative" if any(w in tl for w in ("neg", "负向", "反向")) else "positive"
                    if any(w in tl for w in ("脸", "face", "hand", "手", "衣", "cloth", "精修", "upscale", "detail")):
                        role = "upscale"
                    prompts.append(
                        {
                            "node_id": str(nid),
                            "node_title": title,
                            "class_type": ct,
                            "input_key": k,
                            "role": role,
                            "text": v,
                        }
                    )
            # Sort so main positive prompt (longest or lowest node_id) comes first
            role_order = {"positive": 0, "prompt": 1, "upscale": 2, "system": 3, "negative": 4}
            prompts.sort(key=lambda p: (role_order.get(p["role"], 9), -len(p["text"])))

        # Pick primary prompt node: prefer positive/prompt with ------ divider, else first positive/prompt, else first prompt
        enriched_nodes = []
        for p in prompts:
            txt = str(p.get("text") or "")
            has_div, fixed_pre, edit_suf = split_divider_prompt(txt)
            enriched_nodes.append(
                {
                    "node_id": str(p.get("node_id")),
                    "node_title": str(p.get("node_title") or p.get("class_type") or ""),
                    "class_type": str(p.get("class_type") or ""),
                    "input_key": str(p.get("input_key") or "text"),
                    "role": str(p.get("role") or "prompt"),
                    "text": txt,
                    "has_divider": has_div,
                    "fixed_prefix": fixed_pre,
                    "editable_suffix": edit_suf,
                }
            )

        primary = None
        for n in enriched_nodes:
            if n["role"] in ("positive", "prompt") and n["has_divider"]:
                primary = n
                break
        if primary is None:
            for n in enriched_nodes:
                if n["role"] in ("positive", "prompt"):
                    primary = n
                    break
        if primary is None and enriched_nodes:
            primary = enriched_nodes[0]

        # Infer model_family from parsed base_model or workflow filename
        model_family = parsed.get("model_family")
        if not model_family:
            from .parser import classify_model_family

            model_family = classify_model_family(fp.stem)

        return {
            "workflow_path": str(fp),
            "workflow_name": fp.stem,
            "model_family": model_family or "",
            "prompt_nodes": enriched_nodes,
            "primary_node": primary,
        }

    async def handle_prompt_converter_status(self, request: web.Request) -> web.Response:
        from .prompt_converter import get_converter_status

        return web.json_response(get_converter_status())

    async def handle_prompt_converter_login(self, request: web.Request) -> web.Response:
        from .prompt_converter import open_login_browser_sync

        body = await request.json() if request.can_read_body else {}
        provider = (body.get("provider") or "gemini").strip().lower()
        res = open_login_browser_sync(provider)
        status = 200 if res.get("ok") else 400
        return web.json_response(res, status=status)

    async def handle_prompt_converter_reset(self, request: web.Request) -> web.Response:
        from .prompt_converter import reset_converter_browser_sync

        res = await asyncio.to_thread(reset_converter_browser_sync)
        return web.json_response(res)

    async def handle_prompt_converter_inspect_workflow(self, request: web.Request) -> web.Response:
        body = await request.json()
        raw_path = (body.get("path") or "").strip()
        if not raw_path:
            return web.json_response({"error": "缺少工作流路径"}, status=400)
        try:
            info = await self._inspect_workflow_prompt_info(raw_path)
            return web.json_response(info)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    async def handle_prompt_converter_convert(self, request: web.Request) -> web.Response:
        import uuid
        from .config import DATA_DIR
        from .prompt_converter import (
            COVERAGE_POLICIES,
            build_conversion_instruction,
            build_side_by_side_pose_composite,
            convert_via_local_qwenvl_sync,
            convert_via_web_llm_sync,
            detect_invalid_llm_output,
            extract_openpose_via_comfy_sync,
            split_coverage_header,
        )

        body: Dict[str, Any] = {}
        saved_ref_image_path: Optional[Path] = None
        saved_ref_image_name: Optional[str] = None

        if (request.content_type or "").lower().startswith("multipart/"):
            reader = await request.multipart()
            while True:
                part = await reader.next()
                if part is None:
                    break
                name = part.name or ""
                if name == "image":
                    data = await part.read(decode=False)
                    if data:
                        orig_name = part.filename or "reference.png"
                        ext = Path(orig_name).suffix.lower()
                        if ext not in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"):
                            ext = ".png"
                        ref_dir = DATA_DIR / "ref_images"
                        ref_dir.mkdir(parents=True, exist_ok=True)
                        saved_ref_image_name = f"ref_{uuid.uuid4().hex[:12]}{ext}"
                        saved_ref_image_path = ref_dir / saved_ref_image_name
                        saved_ref_image_path.write_bytes(data)
                else:
                    body[name] = await part.text()
        else:
            body = await request.json()

        source_text = str(body.get("source_text") or "").strip()
        provider = str(body.get("provider") or "gemini").strip().lower()
        workflow_path = str(body.get("workflow_path") or "").strip()
        target_node_id = str(body.get("target_node_id") or "").strip()
        target_input_key = str(body.get("target_input_key") or "").strip()
        model_family_override = str(body.get("model_family") or "").strip()
        lang_pref = str(body.get("lang_pref") or "auto").strip().lower()
        media_type = str(body.get("media_type") or "").strip().lower()
        comfy_input_image = str(body.get("comfy_input_image") or "").strip()
        raw_has_divider = body.get("has_divider", None)
        raw_show = body.get("show_window", False)
        show_window = raw_show if isinstance(raw_show, bool) else str(raw_show).strip().lower() in ("1", "true", "yes")
        raw_openpose = body.get("use_openpose", False)
        use_openpose = raw_openpose if isinstance(raw_openpose, bool) else str(raw_openpose).strip().lower() in ("1", "true", "yes")

        # If caller referenced an existing ComfyUI/input image (e.g. I2V workflow LoadImage first frame), resolve it safely
        if not saved_ref_image_path and comfy_input_image:
            from .config import COMFY_ROOT

            clean_in = comfy_input_image
            if clean_in.endswith(" [input]"):
                clean_in = clean_in[:-8].strip()
            clean_in = clean_in.replace("\\", "/").lstrip("/")
            if clean_in and ".." not in clean_in.split("/"):
                cand = (COMFY_ROOT / "input" / clean_in).resolve()
                input_root = (COMFY_ROOT / "input").resolve()
                if str(cand).lower().startswith(str(input_root).lower() + os.sep) and cand.is_file():
                    saved_ref_image_path = cand

        if not source_text and not saved_ref_image_path:
            return web.json_response({"error": "请输入原始提示词/一句话想法，或上传一张参考图进行反推"}, status=400)

        has_divider = (
            raw_has_divider
            if isinstance(raw_has_divider, bool)
            else str(raw_has_divider or "").strip().lower() in ("1", "true", "yes")
        )
        fixed_prefix = ""
        detected_family = model_family_override
        chosen_node = None

        if workflow_path:
            try:
                info = await self._inspect_workflow_prompt_info(workflow_path)
                if not detected_family:
                    detected_family = info.get("model_family") or ""
                nodes = info.get("prompt_nodes") or []
                if target_node_id:
                    chosen_node = next(
                        (
                            n
                            for n in nodes
                            if n["node_id"] == target_node_id and (not target_input_key or n["input_key"] == target_input_key)
                        ),
                        None,
                    )
                if chosen_node is None:
                    chosen_node = info.get("primary_node")
                if chosen_node:
                    has_divider = bool(chosen_node.get("has_divider"))
                    fixed_prefix = str(chosen_node.get("fixed_prefix") or "")
                    target_node_id = chosen_node["node_id"]
                    target_input_key = chosen_node["input_key"]
            except Exception as e:
                return web.json_response({"error": f"读取工作流失败: {e}"}, status=400)

        # Optional pre-step: extract local OpenPose/DWPose skeleton (< 1s) before calling VLM!
        pose_saved_name: Optional[str] = None
        comfy_pose_name: Optional[str] = None
        pose_saved_path: Optional[Path] = None
        vlm_primary_image: Optional[str] = str(saved_ref_image_path) if saved_ref_image_path else None
        vlm_extra_image: Optional[str] = None

        if use_openpose and saved_ref_image_path:
            try:
                comfy_url = (self.bridge.state.get("comfy_url") if hasattr(self.bridge, "state") else None) or COMFY_HTTP_URL
                pose_saved_name, comfy_pose_name, pose_saved_path = await asyncio.to_thread(
                    extract_openpose_via_comfy_sync,
                    str(saved_ref_image_path),
                    DATA_DIR / "ref_images",
                    comfy_url,
                )
                if provider == "local_qwenvl":
                    comp_path = DATA_DIR / "ref_images" / f"comp_{uuid.uuid4().hex[:10]}.jpg"
                    vlm_primary_image = await asyncio.to_thread(
                        build_side_by_side_pose_composite,
                        str(saved_ref_image_path),
                        str(pose_saved_path),
                        comp_path,
                    )
                else:
                    vlm_extra_image = str(pose_saved_path)
            except Exception as e:
                return web.json_response({"error": f"OpenPose 骨架提取失败: {e}"}, status=400)

        run_tag = uuid.uuid4().hex[:4].upper()
        instruction = build_conversion_instruction(
            source_text=source_text,
            model_family=detected_family,
            has_divider=has_divider,
            lang_pref=lang_pref,
            has_image=bool(saved_ref_image_path),
            concise=(provider == "local_qwenvl"),
            run_tag=run_tag if provider != "local_qwenvl" else None,
            media_type=media_type,
            has_skeleton=bool(pose_saved_path),
        )

        try:
            if provider == "local_qwenvl":
                converted_part = await asyncio.to_thread(
                    convert_via_local_qwenvl_sync,
                    instruction,
                    vlm_primary_image,
                )
            else:
                converted_part = await asyncio.to_thread(
                    convert_via_web_llm_sync,
                    provider,
                    instruction,
                    show_window,
                    vlm_primary_image,
                    run_tag,
                    vlm_extra_image,
                )
            if not converted_part:
                return web.json_response({"error": "未返回有效内容，请重试或检查模型状态"}, status=500)

            coverage_level, clean_converted = split_coverage_header(converted_part)
            invalid_reason = detect_invalid_llm_output(clean_converted)
            if invalid_reason:
                snippet = clean_converted.strip()[:300]
                return web.json_response(
                    {
                        "error": f"{invalid_reason}\n模型返回：{snippet}" if snippet else invalid_reason,
                        "invalid_output": True,
                        "raw_reply": snippet,
                    },
                    status=422,
                )
            cov_policy = COVERAGE_POLICIES.get(coverage_level or "") or {}
            negative_guard = cov_policy.get("negative_guard") or ""

            if has_divider and fixed_prefix:
                final_prompt = fixed_prefix.rstrip() + "\n\n" + clean_converted.strip()
            else:
                final_prompt = clean_converted.strip()

            return web.json_response(
                {
                    "ok": True,
                    "provider": provider,
                    "model_family": detected_family,
                    "has_divider": has_divider,
                    "fixed_prefix": fixed_prefix,
                    "converted_part": clean_converted.strip(),
                    "final_prompt": final_prompt,
                    "workflow_path": workflow_path,
                    "target_node_id": target_node_id,
                    "target_input_key": target_input_key,
                    "reference_image": saved_ref_image_name,
                    "reference_image_url": f"/api/ref-images/{saved_ref_image_name}" if saved_ref_image_name else None,
                    "openpose_image": comfy_pose_name,
                    "openpose_preview_url": f"/api/ref-images/{pose_saved_name}" if pose_saved_name else None,
                    "coverage_level": coverage_level,
                    "coverage_label_zh": cov_policy.get("label_zh"),
                    "coverage_label_en": cov_policy.get("label_en"),
                    "negative_guard": negative_guard,
                }
            )
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    def _scan_local_lora_entries_sync(self) -> list:
        """Scan all configured LoRA directories and return metadata for every local LoRA file."""
        seen_lower = set()
        out = []
        for loras_dir in self._get_lora_dirs():
            for root, _dirs, files in os.walk(loras_dir):
                for fn in files:
                    if not fn.lower().endswith((".safetensors", ".pt", ".ckpt", ".bin")):
                        continue
                    fp = Path(root) / fn
                    rel = str(fp.relative_to(loras_dir)).replace("\\", "/")
                    key = rel.lower()
                    if key in seen_lower:
                        continue
                    seen_lower.add(key)
                    try:
                        st = fp.stat()
                        fsize = st.st_size
                        mtime = st.st_mtime
                    except OSError:
                        fsize = 0
                        mtime = 0.0
                    folder = rel.rsplit("/", 1)[0] if "/" in rel else ""
                    out.append(
                        {
                            "rel_path": rel,
                            "norm": key,
                            "base": rel.split("/")[-1].lower(),
                            "folder": folder,
                            "file_size": fsize,
                            "mtime": mtime,
                            "abs_path": str(fp),
                        }
                    )
        out.sort(key=lambda x: x["norm"])
        return out

    def _find_local_lora_file_sync(self, lora_name: str) -> Optional[Path]:
        norm = str(lora_name or "").replace("\\", "/").strip().lower()
        base = norm.split("/")[-1]
        if not norm:
            return None
        entries = self._scan_local_lora_entries_sync()
        for e in entries:
            if e["norm"] == norm:
                return Path(e["abs_path"])
        for e in entries:
            if e["base"] == base:
                return Path(e["abs_path"])
        return None

    def _lookup_lora_online_sync(self, lora_name: str) -> Dict[str, Any]:
        """Lookup trigger words & recommended strength bounds on civitai.red (with civitai.com fallback)
        via local .civitai.info, exact SHA256 hash, or high-precision keyword search.
        """
        import hashlib
        import html as _html
        import re
        import urllib.parse
        import urllib.request

        fp = self._find_local_lora_file_sync(lora_name)
        fname = Path(str(lora_name).replace("\\", "/")).name
        stem = Path(fname).stem
        headers = {"User-Agent": f"ComfyVault/{VAULT_VERSION}"}

        def _http_get_json(url: str, timeout: int = 10) -> Optional[Dict[str, Any]]:
            try:
                req = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    return json.loads(resp.read().decode("utf-8", errors="ignore"))
            except Exception:
                return None

        def _strip_html(text: str) -> str:
            if not text:
                return ""
            s = re.sub(r"<br\s*/?>", "\n", text, flags=re.I)
            s = re.sub(r"</p>|</div>|</li>", "\n", s, flags=re.I)
            s = re.sub(r"<[^>]+>", " ", s)
            s = _html.unescape(s)
            s = re.sub(r"[ \t]+", " ", s)
            s = re.sub(r"\n\s*\n+", "\n", s)
            return s.strip()

        def _sha256_file(path: Path) -> str:
            sc = path.with_suffix(".sha256")
            if sc.exists():
                m = re.search(r"([a-fA-F0-9]{64})", sc.read_text(encoding="utf-8", errors="ignore"))
                if m:
                    return m.group(1).upper()
            h = hashlib.sha256()
            with open(path, "rb") as f:
                while True:
                    chunk = f.read(8 * 1024 * 1024)
                    if not chunk:
                        break
                    h.update(chunk)
            return h.hexdigest().upper()

        def _extract_range(desc: str, file_name: str):
            clean = _strip_html(desc)
            patterns = [
                r"(?:lora\s+)?(?:strength|weight|slider|scale|range|recommended|use\s+(?:this\s+lora\s+)?(?:between|at|from)|works?\s+best\s+(?:between|at))[^\n.;]{0,55}?(-?\d+(?:\.\d+)?)\s*(?:to|~|-|–|—|and)\s*(-?\d+(?:\.\d+)?)",
                r"(-?\d+(?:\.\d+)?)\s*(?:to|~|-|–|—)\s*(-?\d+(?:\.\d+)?)\s*(?:lora\s+)?(?:strength|weight)",
                r"min(?:imum)?\s*[:=]?\s*(-?\d+(?:\.\d+)?)[^\n]{0,30}?max(?:imum)?\s*[:=]?\s*(-?\d+(?:\.\d+)?)",
            ]
            for pat in patterns:
                for m in re.finditer(pat, clean, flags=re.I):
                    try:
                        a, b = float(m.group(1)), float(m.group(2))
                    except ValueError:
                        continue
                    if -15.0 <= a <= 15.0 and -15.0 <= b <= 15.0 and a < b:
                        ctx = clean[max(0, m.start() - 25) : min(len(clean), m.end() + 25)]
                        if re.search(r"\b(steps?|cfg|guidance|rank|epoch|batch|clip|fps|sec|seconds|pixel|px|gb|vram|shift|mp|megapixel|sentences?)\b", ctx, re.I):
                            continue
                        return round(a, 2), round(b, 2), ctx.strip().replace("\n", " ")
            m_single = re.search(
                r"(?:recommended|optimal|best|use|runs?\s+great)\s+(?:at\s+)?(?:lora\s+)?(?:strength|weight)?\s*(?:is|of|around|at|:|=)?\s*(-?\d+(?:\.\d+)?)\s*(?:strength|weight)?",
                clean,
                flags=re.I,
            )
            if m_single:
                v = float(m_single.group(1))
                if 0.1 <= v <= 2.0:
                    ctx = clean[max(0, m_single.start() - 10) : min(len(clean), m_single.end() + 25)]
                    if not re.search(r"\b(steps?|cfg|guidance|rank|epoch|mp|megapixel)\b", ctx, re.I):
                        return round(max(0.0, v - 0.3), 2), round(min(2.0, v + 0.3), 2), ctx.strip().replace("\n", " ")
            m_max = re.search(r"max(\d+(?:\.\d+)?)", file_name, re.I)
            if m_max:
                mx = float(m_max.group(1))
                if 1.0 < mx <= 15.0:
                    return round(-mx / 2.0, 2), round(mx, 2), f"filename:{m_max.group(0)}"
            return None, None, ""

        m_trig = re.search(r"\[Trigger=([^\]]+)\]", fname, re.I)
        inline_trigger = m_trig.group(1).strip() if m_trig else ""

        ver_data = None
        model_data = None
        method = None

        # 1. Local .civitai.info sidecar
        if fp and fp.exists():
            ci = fp.with_suffix(".civitai.info")
            if ci.exists():
                try:
                    ver_data = json.loads(ci.read_text(encoding="utf-8", errors="ignore"))
                    model_data = ver_data.get("model") or {}
                    method = "local_civitai_info"
                except Exception:
                    ver_data = None

        # 2. Exact SHA256 hash lookup on civitai.red (fallback civitai.com)
        if not ver_data and fp and fp.exists():
            h = _sha256_file(fp)
            for host in ("https://civitai.red", "https://civitai.com"):
                v = _http_get_json(f"{host}/api/v1/model-versions/by-hash/{h}", timeout=10)
                if v and v.get("id"):
                    ver_data = v
                    method = "sha256"
                    mid = v.get("modelId")
                    if mid:
                        model_data = _http_get_json(f"{host}/api/v1/models/{mid}", timeout=10) or {}
                    break

        # 3. High-precision keyword search on civitai.red
        if not ver_data:
            q0 = re.sub(r"\[[^\]]*\]", " ", stem)
            q1 = re.sub(r"[_\-\s]+(0{3,}\d+|step\d+|epoch[_\-]?\d+|r\d+|rank\d+|bf16|fp16|comfy|comfyui|pruned.*)$", "", q0, flags=re.I)
            q1 = re.sub(r"[_\-]+", " ", q1).strip()
            q1 = re.sub(r"\s+", " ", q1)
            stem_alnum = re.sub(r"[^a-z0-9]", "", stem.lower())
            if q1 and len(q1) >= 3:
                sr = _http_get_json(
                    f"https://civitai.red/api/v1/models?query={urllib.parse.quote(q1)}&types=LORA&limit=5",
                    timeout=10,
                )
                if sr and sr.get("items"):
                    for it in sr["items"]:
                        for mv in it.get("modelVersions") or []:
                            for mf in mv.get("files") or []:
                                mf_stem = re.sub(r"[^a-z0-9]", "", Path(str(mf.get("name") or "")).stem.lower())
                                if mf_stem and (
                                    mf_stem == stem_alnum
                                    or (len(stem_alnum) >= 8 and (stem_alnum in mf_stem or mf_stem in stem_alnum))
                                ):
                                    ver_data = mv
                                    model_data = it
                                    method = "keyword"
                                    break
                            if ver_data:
                                break
                        if ver_data:
                            break

        triggers_list = []
        if inline_trigger:
            triggers_list.append(inline_trigger)

        if not ver_data:
            mn, mx, snip = _extract_range("", fname)
            return {
                "ok": True,
                "found": bool(inline_trigger or mn is not None),
                "match_method": "filename" if (inline_trigger or mn is not None) else None,
                "model_name": None,
                "civitai_url": None,
                "trigger_words": ", ".join(triggers_list),
                "min_strength": mn,
                "max_strength": mx,
                "range_snippet": snip,
            }

        mid = ver_data.get("modelId") or (model_data.get("id") if isinstance(model_data, dict) else None)
        vid = ver_data.get("id")
        mname = (
            (model_data.get("name") if isinstance(model_data, dict) else None)
            or (ver_data.get("model") or {}).get("name")
            or ver_data.get("name")
        )
        civitai_url = f"https://civitai.red/models/{mid}" + (f"?modelVersionId={vid}" if vid else "") if mid else None

        for w in ver_data.get("trainedWords") or []:
            ws = str(w).strip().strip(",")
            if not ws:
                continue
            # If author dumped 10+ booru tags as a single trainedWord string, keep only first 3 core tokens
            parts = [p.strip() for p in ws.split(",") if p.strip()]
            if len(parts) > 6:
                ws = ", ".join(parts[:3])
            if ws.lower() not in [t.lower() for t in triggers_list]:
                triggers_list.append(ws)

        combined_desc = "\n".join(
            [
                str(ver_data.get("description") or ""),
                str((model_data or {}).get("description") or ""),
            ]
        )
        mn, mx, snip = _extract_range(combined_desc, fname)
        return {
            "ok": True,
            "found": True,
            "match_method": method,
            "model_name": mname,
            "civitai_url": civitai_url,
            "trigger_words": ", ".join(triggers_list),
            "min_strength": mn,
            "max_strength": mx,
            "range_snippet": snip,
        }

    async def handle_lora_matrix(self, request: web.Request) -> web.Response:
        def _build_full_matrix() -> list:
            rows = self.db.get_lora_matrix()
            cfg_lookup = self.db.get_lora_configs_lookup()
            local_entries = self._scan_local_lora_entries_sync()

            by_norm = {e["norm"]: e for e in local_entries}
            by_base = {}
            for e in local_entries:
                by_base.setdefault(e["base"], e)

            seen_norm = set()
            seen_base = set()
            for r in rows:
                norm = str(r["lora_name"]).replace("\\", "/").strip().lower()
                base = norm.split("/")[-1]
                seen_norm.add(norm)
                seen_base.add(base)
                entry = by_norm.get(norm) or by_base.get(base)
                r["on_disk"] = bool(entry)
                r["file_size"] = entry["file_size"] if entry else 0
                r["file_mtime"] = entry["mtime"] if entry else 0.0
                r["folder"] = entry["folder"] if entry else (norm.rsplit("/", 1)[0] if "/" in norm else "")

            # Append every local LoRA on disk that hasn't been used in indexed assets yet
            for e in local_entries:
                if e["norm"] in seen_norm or e["base"] in seen_base:
                    continue
                seen_norm.add(e["norm"])
                seen_base.add(e["base"])
                cfg = cfg_lookup.get(e["norm"]) or cfg_lookup.get(e["base"])
                rows.append(
                    {
                        "lora_name": e["rel_path"],
                        "total_count": 0,
                        "pick_count": 0,
                        "pick_rate": 0.0,
                        "avg_strength": 0.0,
                        "min_strength": 0.0,
                        "max_strength": 0.0,
                        "last_used": 0,
                        "trigger_words": (cfg or {}).get("trigger_words", ""),
                        "config_min": (cfg or {}).get("min_strength"),
                        "config_max": (cfg or {}).get("max_strength"),
                        "config_notes": (cfg or {}).get("notes", ""),
                        "on_disk": True,
                        "file_size": e["file_size"],
                        "file_mtime": e["mtime"],
                        "folder": e["folder"],
                        "samples": [],
                    }
                )
            return rows

        data = await asyncio.to_thread(_build_full_matrix)
        return web.json_response({"items": data})

    async def handle_lookup_lora_online(self, request: web.Request) -> web.Response:
        body = await request.json()
        lora_name = str(body.get("lora_name") or "").strip()
        auto_save = bool(body.get("auto_save", False))
        if not lora_name:
            return web.json_response({"error": "缺少 lora_name"}, status=400)
        res = await asyncio.to_thread(self._lookup_lora_online_sync, lora_name)
        saved = False
        if auto_save and res.get("found"):
            cfg_lookup = await asyncio.to_thread(self.db.get_lora_configs_lookup)
            norm = lora_name.replace("\\", "/").strip().lower()
            base = norm.split("/")[-1]
            existing = cfg_lookup.get(norm) or cfg_lookup.get(base) or {}
            tw = res.get("trigger_words") or existing.get("trigger_words") or ""
            mn = res.get("min_strength") if res.get("min_strength") is not None else existing.get("min_strength")
            mx = res.get("max_strength") if res.get("max_strength") is not None else existing.get("max_strength")
            notes = res.get("civitai_url") or existing.get("notes") or ""
            await asyncio.to_thread(self.db.upsert_lora_config, lora_name, tw, mn, mx, notes)
            saved = True
        res["saved"] = saved
        return web.json_response(res)

    async def handle_list_lora_configs(self, request: web.Request) -> web.Response:
        data = await asyncio.to_thread(self.db.list_lora_configs)
        return web.json_response({"items": data})

    async def handle_upsert_lora_config(self, request: web.Request) -> web.Response:
        body = await request.json()
        lora_name = str(body.get("lora_name") or "").strip()
        if not lora_name:
            return web.json_response({"error": "缺少 lora_name"}, status=400)
        raw_min = body.get("min_strength")
        raw_max = body.get("max_strength")
        min_s = float(raw_min) if raw_min is not None and str(raw_min).strip() != "" else None
        max_s = float(raw_max) if raw_max is not None and str(raw_max).strip() != "" else None
        if min_s is not None and max_s is not None and max_s < min_s:
            return web.json_response({"error": "权重上限不能小于下限"}, status=400)
        item = await asyncio.to_thread(
            self.db.upsert_lora_config,
            lora_name,
            str(body.get("trigger_words") or ""),
            min_s,
            max_s,
            str(body.get("notes") or ""),
        )
        return web.json_response({"ok": True, "item": item})

    async def handle_delete_lora_config(self, request: web.Request) -> web.Response:
        body = await request.json()
        lora_name = str(body.get("lora_name") or "").strip()
        if not lora_name:
            return web.json_response({"error": "缺少 lora_name"}, status=400)
        ok = await asyncio.to_thread(self.db.delete_lora_config, lora_name)
        return web.json_response({"ok": ok})

    async def handle_list_snippets(self, request: web.Request) -> web.Response:
        data = await asyncio.to_thread(self.db.list_snippets)
        return web.json_response({"items": data})

    async def handle_create_snippet(self, request: web.Request) -> web.Response:
        body = await request.json()
        if not (body.get("title") or "").strip() or not (body.get("content") or "").strip():
            return web.json_response({"error": "Title and content required"}, status=400)
        item = await asyncio.to_thread(
            self.db.create_snippet,
            body["title"],
            body.get("category", "通用"),
            body["content"],
            body.get("notes", ""),
        )
        return web.json_response(item)

    async def handle_update_snippet(self, request: web.Request) -> web.Response:
        sid = int(request.match_info["id"])
        body = await request.json()
        item = await asyncio.to_thread(
            self.db.update_snippet,
            sid,
            body.get("title", ""),
            body.get("category", "通用"),
            body.get("content", ""),
            body.get("notes", ""),
        )
        return web.json_response(item or {"error": "Not found"})

    async def handle_delete_snippet(self, request: web.Request) -> web.Response:
        sid = int(request.match_info["id"])
        await asyncio.to_thread(self.db.delete_snippet, sid)
        return web.json_response({"ok": True})

    async def handle_ref_image(self, request: web.Request) -> web.StreamResponse:
        from .config import DATA_DIR

        name = Path(request.match_info["name"]).name
        p = DATA_DIR / "ref_images" / name
        if not p.exists() or not p.is_file():
            raise web.HTTPNotFound()
        resp = web.FileResponse(p)
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return resp

    async def handle_thumb(self, request: web.Request) -> web.StreamResponse:
        name = Path(request.match_info["name"]).name
        p = THUMBS_DIR / name
        if not p.exists():
            raise web.HTTPNotFound()
        resp = web.FileResponse(p)
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return resp

    async def handle_thumb_by_id(self, request: web.Request) -> web.StreamResponse:
        asset_id = int(request.match_info["id"])
        row = await asyncio.to_thread(self.db.get_asset_path_row, asset_id)
        if not row:
            raise web.HTTPNotFound()
        fp = self.scanner.resolve_asset_path(row["rel_path"])
        if not fp.exists():
            raise web.HTTPNotFound()
        tname = row.get("thumb_name")
        if not tname or not (THUMBS_DIR / tname).exists():
            async with self.thumb_sem:
                tname = await asyncio.to_thread(
                    ensure_thumbnail, fp, row["rel_path"], row["mtime_ns"], row["file_size"]
                )
            if tname:
                await asyncio.to_thread(self.db.update_thumb, asset_id, tname)
        if tname and (THUMBS_DIR / tname).exists():
            resp = web.FileResponse(THUMBS_DIR / tname)
            resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            return resp
        return web.FileResponse(fp)

    async def handle_media(self, request: web.Request) -> web.StreamResponse:
        asset_id = int(request.match_info["id"])
        row = await asyncio.to_thread(self.db.get_asset_path_row, asset_id)
        if not row:
            raise web.HTTPNotFound()
        fp = self.scanner.resolve_asset_path(row["rel_path"])
        if not fp.exists():
            raise web.HTTPNotFound()
        resp = web.FileResponse(fp)
        resp.headers["Cache-Control"] = "public, max-age=86400"
        return resp

    async def handle_reveal_in_explorer(self, request: web.Request) -> web.Response:
        asset_id = int(request.match_info["id"])
        row = await asyncio.to_thread(self.db.get_asset_path_row, asset_id)
        if not row:
            return web.json_response({"error": "Not found"}, status=404)
        fp = self.scanner.resolve_asset_path(row["rel_path"]).resolve()
        if fp.exists():
            import subprocess

            subprocess.Popen(["explorer", "/select,", str(fp)])
        return web.json_response({"ok": True})

    async def handle_transform_asset(self, request: web.Request) -> web.Response:
        """Apply lossless 90-degree rotations and/or horizontal flip to an image asset, preserving PNG/WebP/JPEG metadata."""
        asset_id = int(request.match_info["id"])
        body = await request.json()
        rotate_cw = int(body.get("rotate_cw", 0)) % 360
        flip_h = bool(body.get("flip_h", False))
        if rotate_cw not in (0, 90, 180, 270):
            return web.json_response({"error": "rotate_cw must be 0, 90, 180, or 270"}, status=400)
        if rotate_cw == 0 and not flip_h:
            return web.json_response({"ok": True, "unchanged": True})

        row = await asyncio.to_thread(self.db.get_asset_path_row, asset_id)
        if not row:
            return web.json_response({"error": "Asset not found"}, status=404)
        if row.get("media_type") != "image":
            return web.json_response({"error": "Only images can be rotated or flipped"}, status=400)

        fp = self.scanner.resolve_asset_path(row["rel_path"]).resolve()
        if not fp.exists() or not fp.is_file():
            return web.json_response({"error": "File not found on disk"}, status=404)

        def _transform_sync() -> Dict[str, Any]:
            from PIL import Image, PngImagePlugin

            ext = fp.suffix.lower()
            with Image.open(fp) as im:
                im.load()
                orig_info = dict(im.info or {})
                orig_exif = im.info.get("exif")
                out = im.copy()

            if flip_h:
                out = out.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
            if rotate_cw == 90:
                out = out.transpose(Image.Transpose.ROTATE_270)
            elif rotate_cw == 180:
                out = out.transpose(Image.Transpose.ROTATE_180)
            elif rotate_cw == 270:
                out = out.transpose(Image.Transpose.ROTATE_90)

            tmp_path = fp.with_name(fp.stem + ".__cv_tmp__" + fp.suffix)
            try:
                if ext == ".png":
                    pnginfo = PngImagePlugin.PngInfo()
                    for k, v in orig_info.items():
                        if isinstance(k, str) and isinstance(v, str):
                            try:
                                pnginfo.add_text(k, v)
                            except Exception:
                                pass
                    out.save(tmp_path, format="PNG", pnginfo=pnginfo)
                elif ext in (".jpg", ".jpeg"):
                    save_kwargs: Dict[str, Any] = {"format": "JPEG", "quality": 95, "subsampling": 0}
                    if orig_exif:
                        save_kwargs["exif"] = orig_exif
                    if out.mode not in ("RGB", "L"):
                        out = out.convert("RGB")
                    out.save(tmp_path, **save_kwargs)
                elif ext == ".webp":
                    save_kwargs = {"format": "WEBP", "quality": 95, "method": 4}
                    if orig_exif:
                        save_kwargs["exif"] = orig_exif
                    out.save(tmp_path, **save_kwargs)
                else:
                    out.save(tmp_path)
                os.replace(tmp_path, fp)
            finally:
                if tmp_path.exists():
                    try:
                        tmp_path.unlink()
                    except Exception:
                        pass

            st = fp.stat()
            new_w, new_h = out.size
            tname = ensure_thumbnail(fp, row["rel_path"], st.st_mtime_ns, st.st_size)
            self.db.update_asset_file_info(asset_id, new_w, new_h, st.st_size, st.st_mtime_ns, tname)
            return {
                "ok": True,
                "id": asset_id,
                "width": new_w,
                "height": new_h,
                "file_size": st.st_size,
                "thumb_url": f"/api/thumbs/{tname}" if tname else f"/api/thumb-by-id/{asset_id}?v={st.st_mtime_ns}",
                "media_url": f"/api/media/{asset_id}?v={st.st_mtime_ns}",
            }

        try:
            res = await asyncio.to_thread(_transform_sync)
            return web.json_response(res)
        except Exception as e:
            return web.json_response({"error": f"Transform failed: {e}"}, status=500)

    def _resolve_safe_folder(self, folder: str) -> Path:
        folder = (folder or "").replace("\\", "/").strip("/")
        if not folder or ".." in folder.split("/"):
            raise ValueError("非法的目录路径")
        target = self.scanner.resolve_asset_path(folder).resolve()
        roots = [r.resolve() for _p, r in self.scanner.get_output_roots()]
        for root in roots:
            if target == root:
                raise ValueError("不允许操作相册根目录")
            if str(target).lower().startswith(str(root).lower() + os.sep):
                return target
        raise ValueError("不允许操作外部路径")

    async def handle_folder_reveal(self, request: web.Request) -> web.Response:
        body = await request.json()
        folder = (body.get("folder") or "").replace("\\", "/").strip("/")
        fp = OUTPUT_DIR.resolve() if not folder else self._resolve_safe_folder(folder)
        if fp.exists():
            import subprocess

            subprocess.Popen(["explorer", str(fp)])
        return web.json_response({"ok": True})

    async def handle_folder_rename(self, request: web.Request) -> web.Response:
        body = await request.json()
        folder = (body.get("folder") or "").replace("\\", "/").strip("/")
        new_name = (body.get("new_name") or "").strip()
        if not new_name or any(ch in new_name for ch in ("/", "\\", ":", "*", "?", '"', "<", ">", "|")):
            return web.json_response({"error": "文件夹名称包含非法字符"}, status=400)
        try:
            src = self._resolve_safe_folder(folder)
            if not src.exists() or not src.is_dir():
                return web.json_response({"error": "文件夹不存在"}, status=404)
            dst = src.parent / new_name
            if dst.exists():
                return web.json_response({"error": "目标文件夹名称已存在"}, status=400)
            await asyncio.to_thread(src.rename, dst)
            new_rel = str(dst.relative_to(OUTPUT_DIR.resolve())).replace("\\", "/")
            updated = await asyncio.to_thread(self.db.rename_folder_records, folder, new_rel)
            return web.json_response({"ok": True, "new_folder": new_rel, "updated": updated})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    async def handle_folder_delete(self, request: web.Request) -> web.Response:
        body = await request.json()
        folder = (body.get("folder") or "").replace("\\", "/").strip("/")
        try:
            target = self._resolve_safe_folder(folder)
            if target.exists():
                ok = await asyncio.to_thread(_send_to_recycle_bin, target)
                if not ok:
                    return web.json_response({"error": "移入回收站失败（可能目录正被占用）"}, status=500)
            removed = await asyncio.to_thread(self.db.delete_folder_records, folder)
            return web.json_response({"ok": True, "removed": removed})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)

    def _vnccs_root(self) -> Path:
        return (COMFY_ROOT / "custom_nodes" / "ComfyUI_VNCCS_Utils").resolve()

    async def handle_pose_studio_poses(self, request: web.Request) -> web.Response:
        from urllib.parse import quote

        pose_root = self._vnccs_root() / "PoseLibrary"
        if not pose_root.exists():
            return web.json_response({"items": [], "total": 0, "installed": False})

        def _scan() -> list:
            items = []
            for p in sorted(pose_root.rglob("*.json")):
                if any(part.startswith(".") for part in p.parts):
                    continue
                if p.name.lower() in ("pose_library.json", "manifest.json", "repositories.json"):
                    continue
                try:
                    rel = p.relative_to(pose_root).as_posix()
                except Exception:
                    continue
                parts = rel.split("/")
                repo = parts[0] if len(parts) > 1 else "local"
                category = parts[-2] if len(parts) >= 2 else "Uncategorized"
                if category in ("poses", "local_user_poses"):
                    category = "精选姿势"
                preview_rel = None
                for ext in (".webp", ".png", ".jpg", ".jpeg"):
                    cand = p.with_suffix(ext)
                    if cand.is_file():
                        preview_rel = cand.relative_to(pose_root).as_posix()
                        break
                items.append(
                    {
                        "id": rel,
                        "name": p.stem,
                        "category": category,
                        "repo": repo,
                        "json_url": f"/api/pose-studio/file/{quote(rel, safe='/')}",
                        "preview_url": f"/api/pose-studio/file/{quote(preview_rel, safe='/')}" if preview_rel else None,
                    }
                )
            items.sort(key=lambda x: (x["category"].lower(), x["name"].lower()))
            return items

        items = await asyncio.to_thread(_scan)
        return web.json_response({"items": items, "total": len(items), "installed": True})

    async def handle_pose_studio_file(self, request: web.Request) -> web.StreamResponse:
        rel = (request.match_info.get("rel") or "").replace("\\", "/").lstrip("/")
        if not rel or ".." in rel.split("/"):
            return web.json_response({"error": "Invalid path"}, status=400)
        pose_root = (self._vnccs_root() / "PoseLibrary").resolve()
        target = (pose_root / rel).resolve()
        if not str(target).lower().startswith(str(pose_root).lower() + os.sep) or not target.is_file():
            return web.json_response({"error": "Not found"}, status=404)
        return web.FileResponse(target)

    async def handle_pose_studio_vnccs_web(self, request: web.Request) -> web.StreamResponse:
        rel = (request.match_info.get("rel") or "").replace("\\", "/").lstrip("/")
        if not rel or ".." in rel.split("/"):
            return web.json_response({"error": "Invalid path"}, status=400)
        web_root = (self._vnccs_root() / "web").resolve()
        target = (web_root / rel).resolve()
        if not str(target).lower().startswith(str(web_root).lower() + os.sep) or not target.is_file():
            return web.json_response({"error": "Not found"}, status=404)
        suf = target.suffix.lower()
        if suf in (".js", ".mjs"):
            return web.Response(body=target.read_bytes(), content_type="application/javascript")
        if suf == ".gz":
            return web.Response(body=target.read_bytes(), content_type="application/octet-stream")
        return web.FileResponse(target)

    async def handle_pose_studio_viewer(self, request: web.Request) -> web.StreamResponse:
        html_path = Path(__file__).parent / "pose_studio_viewer.html"
        if not html_path.is_file():
            return web.Response(text="Pose Studio viewer not found", status=404)
        resp = web.FileResponse(html_path)
        resp.headers["Cache-Control"] = "no-cache"
        return resp

    async def handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=25)
        await ws.prepare(request)
        self.ws_clients.add(ws)
        # Send initial state immediately
        await ws.send_str(
            json.dumps(
                {
                    "type": "init",
                    "data": {
                        "comfy_status": self.bridge.state,
                        "scan_status": self.scanner.status,
                        "thumb_status": self.scanner.thumb_status,
                    },
                },
                ensure_ascii=False,
            )
        )
        try:
            async for msg in ws:
                if msg.type == WSMsgType.ERROR:
                    break
        finally:
            self.ws_clients.discard(ws)
        return ws

    async def handle_spa(self, request: web.Request) -> web.StreamResponse:
        rel = request.match_info.get("tail", "")
        if rel:
            cand = (FRONTEND_DIST / rel).resolve()
            if str(cand).startswith(str(FRONTEND_DIST.resolve())) and cand.is_file():
                resp = web.FileResponse(cand)
                if rel.startswith("assets/"):
                    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
                return resp
        index_html = FRONTEND_DIST / "index.html"
        if index_html.exists():
            resp = web.FileResponse(index_html)
            resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            return resp
        return web.Response(
            text="ComfyVault backend is running. Frontend dist not built yet.",
            content_type="text/plain",
        )

    def create_app(self) -> web.Application:
        app = web.Application(client_max_size=32 * 1024 * 1024)

        async def on_startup(_app: web.Application) -> None:
            self.loop = asyncio.get_running_loop()
            self.scanner.start_watcher()
            self.bridge.start()
            # Trigger initial incremental scan in background
            self.scanner.trigger_scan_background(force_reparse=False)

        async def on_cleanup(_app: web.Application) -> None:
            await self.bridge.stop()
            self.scanner.stop_watcher()
            for ws in list(self.ws_clients):
                await ws.close()

        app.on_startup.append(on_startup)
        app.on_cleanup.append(on_cleanup)

        app.router.add_get("/api/health", self.handle_health)
        app.router.add_get("/api/facets", self.handle_facets)
        app.router.add_get("/api/assets", self.handle_list_assets)
        app.router.add_get("/api/assets/{id:\\d+}", self.handle_asset_detail)
        app.router.add_patch("/api/assets/{id:\\d+}", self.handle_patch_asset)
        app.router.add_post("/api/assets/batch-trash", self.handle_batch_trash)
        app.router.add_post("/api/assets/purge", self.handle_purge_assets)
        app.router.add_get("/api/assets/{id:\\d+}/raw/{kind:(?:prompt|workflow)}", self.handle_raw_json)
        app.router.add_post("/api/assets/{id:\\d+}/tags", self.handle_attach_tag)
        app.router.add_delete("/api/assets/{id:\\d+}/tags/{tag_id:\\d+}", self.handle_detach_tag)
        app.router.add_post("/api/assets/{id:\\d+}/reroll", self.handle_reroll)
        app.router.add_get("/api/assets/{id:\\d+}/remix-context", self.handle_remix_context)
        app.router.add_post("/api/assets/{id:\\d+}/remix", self.handle_remix)
        app.router.add_post("/api/assets/{id:\\d+}/save-prompt", self.handle_save_asset_prompt)
        app.router.add_post("/api/assets/{id:\\d+}/save-as-workflow", self.handle_save_remix_as_workflow)
        app.router.add_post("/api/assets/{id:\\d+}/transform", self.handle_transform_asset)
        app.router.add_post("/api/assets/{id:\\d+}/reveal", self.handle_reveal_in_explorer)
        app.router.add_put("/api/recipes/{recipe_hash}/note", self.handle_save_recipe_note)
        app.router.add_post("/api/tags", self.handle_create_tag)
        app.router.add_post("/api/scan", self.handle_scan)
        app.router.add_post("/api/comfy/interrupt", self.handle_comfy_interrupt)
        app.router.add_post("/api/comfy/control", self.handle_comfy_control)
        app.router.add_post("/api/comfy/upload-image", self.handle_comfy_upload_image)
        app.router.add_post("/api/comfy/import-asset", self.handle_comfy_import_asset)
        app.router.add_get("/api/comfy/input-image", self.handle_comfy_input_image)
        app.router.add_get("/api/comfy/loras", self.handle_comfy_loras)
        app.router.add_get("/api/settings", self.handle_get_settings)
        app.router.add_put("/api/settings", self.handle_put_settings)
        app.router.add_get("/api/workflows/files", self.handle_list_workflow_files)
        app.router.add_post("/api/workflows/icon", self.handle_upload_workflow_icon)
        app.router.add_delete("/api/workflows/icon", self.handle_delete_workflow_icon)
        app.router.add_get("/api/workflow-icons/{name}", self.handle_workflow_icon)
        app.router.add_post("/api/workflows/load-file", self.handle_load_workflow_file)
        app.router.add_post("/api/workflows/save-file", self.handle_save_workflow_file)
        app.router.add_get("/api/workflows/templates", self.handle_list_workflow_templates)
        app.router.add_get("/api/workflows/templates/{wf_hash}", self.handle_get_workflow_template)
        app.router.add_put("/api/workflows/templates/{wf_hash}/name", self.handle_rename_workflow_template)
        app.router.add_post("/api/workflows/run", self.handle_run_workflow)
        app.router.add_post("/api/folders/reveal", self.handle_folder_reveal)
        app.router.add_post("/api/folders/rename", self.handle_folder_rename)
        app.router.add_post("/api/folders/delete", self.handle_folder_delete)
        app.router.add_get("/api/loras/matrix", self.handle_lora_matrix)
        app.router.add_post("/api/loras/lookup-online", self.handle_lookup_lora_online)
        app.router.add_get("/api/loras/configs", self.handle_list_lora_configs)
        app.router.add_put("/api/loras/configs", self.handle_upsert_lora_config)
        app.router.add_delete("/api/loras/configs", self.handle_delete_lora_config)
        app.router.add_get("/api/snippets", self.handle_list_snippets)
        app.router.add_post("/api/snippets", self.handle_create_snippet)
        app.router.add_put("/api/snippets/{id:\\d+}", self.handle_update_snippet)
        app.router.add_delete("/api/snippets/{id:\\d+}", self.handle_delete_snippet)
        app.router.add_get("/api/prompt-converter/status", self.handle_prompt_converter_status)
        app.router.add_post("/api/prompt-converter/login", self.handle_prompt_converter_login)
        app.router.add_post("/api/prompt-converter/reset", self.handle_prompt_converter_reset)
        app.router.add_post("/api/prompt-converter/inspect-workflow", self.handle_prompt_converter_inspect_workflow)
        app.router.add_post("/api/prompt-converter/convert", self.handle_prompt_converter_convert)
        app.router.add_get("/api/pose-studio/poses", self.handle_pose_studio_poses)
        app.router.add_get("/api/pose-studio/file/{rel:.*}", self.handle_pose_studio_file)
        app.router.add_get("/api/pose-studio/vnccs-web/{rel:.*}", self.handle_pose_studio_vnccs_web)
        app.router.add_get("/api/pose-studio/viewer", self.handle_pose_studio_viewer)
        app.router.add_get("/api/thumbs/{name}", self.handle_thumb)
        app.router.add_get("/api/ref-images/{name}", self.handle_ref_image)
        app.router.add_get("/api/thumb-by-id/{id:\\d+}", self.handle_thumb_by_id)
        app.router.add_get("/api/media/{id:\\d+}", self.handle_media)
        app.router.add_get("/ws", self.handle_ws)
        app.router.add_get("/", self.handle_spa)
        app.router.add_get("/{tail:.*}", self.handle_spa)
        return app


def run_server() -> None:
    vault = VaultApp()
    app = vault.create_app()
    print(f"[ComfyVault] Starting server at http://{VAULT_HOST}:{VAULT_PORT} (watching {OUTPUT_DIR})")
    web.run_app(app, host=VAULT_HOST, port=VAULT_PORT, print=None)
