import asyncio
import io
import json
import mimetypes
import re
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional
from urllib.parse import urlparse

try:
    mimetypes.init()
except PermissionError:
    mimetypes.MimeTypes.read_windows_registry = lambda self, strict=True: None  # type: ignore[assignment]
    mimetypes.init(files=[])
    for ext, mtype in (
        (".html", "text/html"),
        (".css", "text/css"),
        (".js", "application/javascript"),
        (".json", "application/json"),
        (".svg", "image/svg+xml"),
        (".png", "image/png"),
    ):
        mimetypes.add_type(mtype, ext)

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .auth import (
    authenticate_user,
    change_user_passwords,
    get_user_by_id,
    init_auth_db,
    register_user,
    verify_jwt,
    verify_user_second_password,
)

from .ai_engine import (
    _build_heuristic_query_plan,
    analyze_and_rewrite_queries,
    analyze_uploaded_media,
    filter_and_rank_threads,
    has_llm_configured,
    invoke_model_once,
    normalize_scientific_text,
    parse_model_profiles,
    prepare_attachments_payload,
    resolve_role_models,
    stream_battery_synthesis,
)
from .collector import (
    authenticated_viewer,
    collect_single_browser_forum,
    collect_single_thread_url,
    login_manager,
    normalize_canonical_thread_url,
    search_reddit_forum,
)
from .database import (
    STORAGE_STATE_PATH,
    UPLOAD_DIR,
    add_forum,
    add_lab_note,
    delete_forum,
    delete_lab_note,
    delete_qa_history,
    delete_thread,
    ensure_dirs,
    get_conn,
    get_forum,
    get_settings,
    get_stats,
    init_db,
    list_forums,
    list_lab_notes,
    list_note_categories,
    list_qa_history,
    list_threads,
    save_qa_history,
    save_thread_with_replies,
    search_local_experience,
    toggle_thread_star,
    update_forum,
    update_lab_note,
    update_settings,
)
from .mcp_bridge import (
    extract_notebook_id,
    list_notebooklm_notebooks,
    nlm_auth_tracker,
    query_generic_mcp_connector,
    query_notebooklm_connector,
    start_notebooklm_login,
)

BASE_DIR = Path(__file__).resolve().parent.parent
WEB_DIR = BASE_DIR / "web"
COMPANION_DIR = BASE_DIR / "companion-extension"

app = FastAPI(title="we-can-find", version="4.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
def on_startup() -> None:
    init_db()
    init_auth_db()


# ---------------------------------------------------------------------------
# Request Schemas
# ---------------------------------------------------------------------------


class RegisterRequest(BaseModel):
    username: str
    password: str
    second_password: str


class LoginRequest(BaseModel):
    username: str
    password: str
    second_password: Optional[str] = None


class VerifySecondRequest(BaseModel):
    second_password: str


class ChangePasswordsRequest(BaseModel):
    old_password: str
    old_second_password: str
    new_password: Optional[str] = None
    new_second_password: Optional[str] = None


class QueryRewriteRequest(BaseModel):
    question: str
    user_settings: Optional[Dict[str, Any]] = None
    previous_context: str = ""
    media_summary: str = ""
    is_followup: bool = False
    stateless: bool = True


class AskRequest(BaseModel):
    question: str
    live_collect: bool = True
    forum_ids: Optional[List[int]] = None
    previous_context: str = ""
    reuse_citations: Optional[List[Dict[str, Any]]] = None
    attachments: Optional[List[Dict[str, Any]]] = None
    is_followup: bool = False
    parent_qa_id: Optional[int] = None
    # Stage 1+ Stateless Per-Visitor Passthrough Fields (zero server persistence!)
    stateless: bool = False
    user_settings: Optional[Dict[str, Any]] = None
    user_forums: Optional[List[Dict[str, Any]]] = None
    user_cookies: Optional[Dict[str, Any]] = None
    client_collected_threads: Optional[List[Dict[str, Any]]] = None
    precomputed_plan: Optional[Dict[str, Any]] = None


class CollectUrlRequest(BaseModel):
    url: str
    forum_name: str = ""
    stateless: bool = False
    user_cookies: Optional[Dict[str, Any]] = None


class ForumCreateRequest(BaseModel):
    name: str
    source_type: str = "web_forum"
    base_url: str
    search_url_template: str = ""
    lang: str = "zh"
    requires_login: bool = True
    enabled: bool = True
    max_results: int = 5
    config_json: str = "{}"
    notes: str = ""


class ForumUpdateRequest(BaseModel):
    name: Optional[str] = None
    source_type: Optional[str] = None
    base_url: Optional[str] = None
    search_url_template: Optional[str] = None
    lang: Optional[str] = None
    requires_login: Optional[int] = None
    enabled: Optional[int] = None
    max_results: Optional[int] = None
    config_json: Optional[str] = None
    notes: Optional[str] = None


class BindNotebookRequest(BaseModel):
    notebook_id: str
    title: str = ""


class LabNoteCreateRequest(BaseModel):
    title: str
    category: str = "未分类"
    content: str
    user_comment: str = ""
    source_name: str = ""
    source_url: str = ""
    origin: str = "self"
    citations: Optional[List[Dict[str, Any]]] = None


class LabNoteUpdateRequest(BaseModel):
    title: Optional[str] = None
    category: Optional[str] = None
    content: Optional[str] = None
    user_comment: Optional[str] = None
    source_name: Optional[str] = None
    source_url: Optional[str] = None


class LabNoteImportRequest(BaseModel):
    filename: str = ""
    raw_content: str


class OpenUrlRequest(BaseModel):
    url: str


class SettingsUpdateRequest(BaseModel):
    llm_provider: Optional[str] = None
    llm_base_url: Optional[str] = None
    llm_api_key: Optional[str] = None
    llm_model: Optional[str] = None
    max_threads_per_forum: Optional[str] = None
    collab_mode: Optional[str] = None
    models_json: Optional[str] = None


class TestProfileRequest(BaseModel):
    provider: str = "openai_compatible"
    base_url: str = ""
    api_key: str = ""
    model: str = ""


# ---------------------------------------------------------------------------
# Multi-User Open Registration & Dual-Password Auth (D1-Isomorphic)
# ---------------------------------------------------------------------------


def _extract_bearer_user(authorization: Optional[str]) -> Dict[str, Any]:
    raw = (authorization or "").strip()
    if not raw.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="请先登录账号")
    token = raw[7:].strip()
    payload = verify_jwt(token)
    if not payload or not payload.get("sub"):
        raise HTTPException(status_code=401, detail="登录状态已过期，请重新登录")
    user = get_user_by_id(int(payload["sub"]))
    if not user:
        raise HTTPException(status_code=401, detail="账号不存在或已失效")
    return user


def _normalize_stateless_settings(raw: Optional[Dict[str, Any]]) -> Dict[str, str]:
    """Converts per-request visitor settings into the exact dict format used by ai_engine."""
    out: Dict[str, str] = {
        "llm_provider": "openai_compatible",
        "llm_base_url": "",
        "llm_api_key": "",
        "llm_model": "",
        "collab_mode": "0",
        "models_json": "[]",
    }
    if not isinstance(raw, dict):
        return out
    for k in ("llm_provider", "llm_base_url", "llm_api_key", "llm_model", "collab_mode", "max_threads_per_forum"):
        if raw.get(k) is not None:
            out[k] = str(raw[k])
    mj = raw.get("models_json")
    if isinstance(mj, list):
        out["models_json"] = json.dumps(mj, ensure_ascii=False)
    elif isinstance(mj, str) and mj.strip():
        out["models_json"] = mj
    elif isinstance(raw.get("profiles"), list):
        out["models_json"] = json.dumps(raw["profiles"], ensure_ascii=False)

    # Sync primary fields from models_json when present
    try:
        arr = json.loads(out["models_json"])
        if isinstance(arr, list) and arr:
            prim = next((x for x in arr if isinstance(x, dict) and x.get("is_primary")), arr[0])
            if isinstance(prim, dict):
                out["llm_provider"] = str(prim.get("provider") or out["llm_provider"] or "openai_compatible")
                out["llm_base_url"] = str(prim.get("base_url") or out["llm_base_url"])
                out["llm_api_key"] = str(prim.get("api_key") or out["llm_api_key"])
                out["llm_model"] = str(prim.get("model") or out["llm_model"])
    except Exception:
        pass
    return out


def _pick_platform_cookies(user_cookies: Optional[Dict[str, Any]], host_low: str) -> Any:
    if not isinstance(user_cookies, dict) or not user_cookies:
        return None
    if "xiaohongshu.com" in host_low:
        return user_cookies.get("xiaohongshu") or user_cookies.get("xiaohongshu.com")
    if "zhihu.com" in host_low:
        return user_cookies.get("zhihu") or user_cookies.get("zhihu.com")
    if "muchong.com" in host_low:
        return user_cookies.get("muchong") or user_cookies.get("muchong.com")
    if "notebooklm.google.com" in host_low:
        return user_cookies.get("notebooklm") or user_cookies.get("notebooklm.google.com")
    for k, v in user_cookies.items():
        if k and (k in host_low or host_low in k):
            return v
    return None


@app.post("/api/auth/register")
async def api_auth_register(req: RegisterRequest) -> Dict[str, Any]:
    user, err = register_user(req.username, req.password, req.second_password)
    if err or not user:
        raise HTTPException(status_code=400, detail=err or "注册失败")
    return {"ok": True, "user": user, "token": user["token"]}


@app.post("/api/auth/login")
async def api_auth_login(req: LoginRequest) -> Dict[str, Any]:
    user, err = authenticate_user(req.username, req.password, req.second_password)
    if err or not user:
        raise HTTPException(status_code=401, detail=err or "登录失败")
    return {"ok": True, "user": user, "token": user["token"]}


@app.get("/api/auth/me")
async def api_auth_me(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    user = _extract_bearer_user(authorization)
    return {"ok": True, "user": user}


@app.post("/api/auth/verify-second")
async def api_auth_verify_second(
    req: VerifySecondRequest, authorization: Optional[str] = Header(default=None)
) -> Dict[str, Any]:
    user = _extract_bearer_user(authorization)
    if not verify_user_second_password(int(user["id"]), req.second_password):
        raise HTTPException(status_code=403, detail="二次密码不正确，无法解锁本地加密存档")
    return {"ok": True, "username": user["username"]}


@app.post("/api/auth/change-passwords")
async def api_auth_change_passwords(
    req: ChangePasswordsRequest, authorization: Optional[str] = Header(default=None)
) -> Dict[str, Any]:
    user = _extract_bearer_user(authorization)
    ok, err = change_user_passwords(
        int(user["id"]),
        req.old_password,
        req.old_second_password,
        req.new_password,
        req.new_second_password,
    )
    if not ok:
        raise HTTPException(status_code=400, detail=err or "修改密码失败")
    return {"ok": True}


@app.get("/api/companion/download")
async def api_download_companion_zip() -> StreamingResponse:
    """Packs `companion-extension/` into an auditable zip for 1-click Chrome/Edge installation."""
    if not COMPANION_DIR.exists():
        raise HTTPException(status_code=404, detail="未找到浏览器伴侣扩展目录")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(COMPANION_DIR.rglob("*")):
            if p.is_file() and "__pycache__" not in p.parts:
                rel = p.relative_to(COMPANION_DIR)
                # Store directly at zip root so Windows "Extract All" creates one clean folder containing manifest.json
                zf.write(p, arcname=rel.as_posix())
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="search-all-companion.zip"'},
    )


@app.get("/api/legacy-export")
async def api_legacy_export(authorization: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    """Read-only export of pre-existing local `experience.db` so the owner can migrate into a local Vault folder."""
    _extract_bearer_user(authorization)
    settings = get_settings()
    forums = list_forums(only_enabled=False)
    notes = list_lab_notes()
    history = list_qa_history(limit=100)
    threads = list_threads()
    return {
        "ok": True,
        "settings": settings,
        "profiles": parse_model_profiles(settings),
        "forums": forums,
        "lab_notes": notes,
        "qa_history": history,
        "threads": threads,
    }


@app.post("/api/query-rewrite")
async def api_query_rewrite(req: QueryRewriteRequest) -> Dict[str, Any]:
    """Stateless query-rewriting endpoint so frontend can drive companion-extension Xiaohongshu co-collection."""
    q = (req.question or "").strip()
    if not q:
        raise HTTPException(status_code=400, detail="问题不能为空")
    eff_settings = _normalize_stateless_settings(req.user_settings) if req.stateless else get_settings()
    plan = await analyze_and_rewrite_queries(
        question=q,
        settings=eff_settings,
        previous_context=req.previous_context if req.is_followup else "",
        media_summary=req.media_summary or "",
    )
    return {"ok": True, "plan": plan}


# ---------------------------------------------------------------------------
# System, Multi-Model Settings & Unlimited File/Video Upload
# ---------------------------------------------------------------------------


def _combined_login_state() -> Dict[str, Any]:
    st = login_manager.get_state()
    if nlm_auth_tracker.running:
        return {
            "running": True,
            "kind": "notebooklm",
            "message": nlm_auth_tracker.message,
            "has_saved_session": st["has_saved_session"],
        }
    st["kind"] = "browser"
    return st


def _get_logged_in_domains(forums: List[Dict[str, Any]]) -> List[str]:
    domains: set = set()
    for f in forums:
        if f.get("login_status") == "logged_in" and f.get("source_type") != "notebooklm":
            host = urlparse(f.get("base_url") or "").netloc.lower().replace("www.", "")
            if host:
                domains.add(host)
                if "xiaohongshu.com" in host:
                    domains.add("rednote.com")
                    domains.add("xhslink.com")
    if STORAGE_STATE_PATH.exists():
        try:
            st_data = json.loads(STORAGE_STATE_PATH.read_text(encoding="utf-8", errors="ignore"))
            for ck in st_data.get("cookies") or []:
                dom = str(ck.get("domain") or "").lstrip(".").lower()
                if any(k in dom for k in ("xiaohongshu.com", "zhihu.com", "muchong.com", "keinsci.com", "sciencenet.cn")):
                    domains.add(dom)
                    if "xiaohongshu.com" in dom:
                        domains.add("rednote.com")
        except Exception:
            pass
    return sorted(domains)


@app.get("/api/stats")
async def api_stats() -> Dict[str, Any]:
    settings = get_settings()
    forums = list_forums(only_enabled=False)
    profiles = parse_model_profiles(settings)
    collab_on = settings.get("collab_mode") == "1"
    primary_m, _, _ = resolve_role_models(settings)
    active_label = "未配置模型"
    if profiles:
        if collab_on and len(profiles) > 1:
            active_label = f"多模型协同 ({len(profiles)})"
        elif primary_m:
            active_label = primary_m.get("name") or primary_m.get("model") or "已连接"

    return {
        "stats": get_stats(),
        "forums": forums,
        "logged_in_domains": _get_logged_in_domains(forums),
        "note_categories": list_note_categories(),
        "login": _combined_login_state(),
        "ai_configured": has_llm_configured(settings),
        "collab_mode": collab_on,
        "models_count": len(profiles),
        "llm_model": active_label,
    }


@app.get("/api/settings")
async def api_get_settings() -> Dict[str, Any]:
    s = get_settings()
    return {
        "settings": s,
        "profiles": parse_model_profiles(s),
        "ai_configured": has_llm_configured(s),
    }


@app.post("/api/settings")
async def api_save_settings(req: SettingsUpdateRequest) -> Dict[str, Any]:
    payload = {k: v for k, v in req.model_dump().items() if v is not None}
    # Sync primary model fields if `models_json` was updated
    if "models_json" in payload:
        try:
            arr = json.loads(payload["models_json"])
            if isinstance(arr, list) and arr:
                prim = next((x for x in arr if x.get("is_primary")), arr[0])
                payload["llm_provider"] = prim.get("provider") or "openai_compatible"
                payload["llm_base_url"] = prim.get("base_url") or ""
                payload["llm_api_key"] = prim.get("api_key") or ""
                payload["llm_model"] = prim.get("model") or ""
        except Exception:
            pass
    updated = update_settings(payload)
    return {
        "ok": True,
        "settings": updated,
        "profiles": parse_model_profiles(updated),
        "ai_configured": has_llm_configured(updated),
    }


@app.post("/api/settings/test-profile")
async def api_test_profile(req: TestProfileRequest) -> Dict[str, Any]:
    prof = req.model_dump()
    try:
        reply = await invoke_model_once(
            prof,
            "你是 we-can-find 智能检索助手，请用几个字简短回复「连接正常」。",
            "测试连接",
            temperature=0.1,
            timeout=20.0,
        )
        return {"ok": True, "reply": reply}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@app.post("/api/upload")
async def api_upload_attachments(
    files: List[UploadFile] = File(...),
    authorization: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    """
    Streams any number and any size of uploaded images, documents, data tables, or videos
    in 1MB chunks directly to `data/uploads/` without memory or size limits!
    Also reaps stale orphaned uploads older than 2 hours so server disk stays clean.
    """
    if authorization:
        _extract_bearer_user(authorization)
    ensure_dirs()

    # Reap abandoned uploads older than 2 hours
    now_ts = time.time()
    try:
        for old_p in UPLOAD_DIR.iterdir():
            if old_p.is_file() and (now_ts - old_p.stat().st_mtime) > 7200:
                old_p.unlink(missing_ok=True)
    except Exception:
        pass

    saved_items: List[Dict[str, Any]] = []
    chunk_size = 1024 * 1024  # 1 MB streaming buffer

    for uf in files:
        orig_name = uf.filename or "attachment"
        safe_name = re.sub(r"[^\w\-. \u4e00-\u9fff]", "_", orig_name)
        uid = uuid.uuid4().hex[:10]
        dest_path = UPLOAD_DIR / f"{uid}_{safe_name}"
        total_bytes = 0

        with dest_path.open("wb") as out_f:
            while True:
                chunk = await uf.read(chunk_size)
                if not chunk:
                    break
                out_f.write(chunk)
                total_bytes += len(chunk)

        ext = dest_path.suffix.lower()
        if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"):
            kind = "image"
        elif ext in (".mp4", ".mov", ".avi", ".mkv", ".webm", ".m4v", ".flv", ".wmv"):
            kind = "video"
        else:
            kind = "doc"

        saved_items.append(
            {
                "id": uid,
                "filename": orig_name,
                "size": total_bytes,
                "kind": kind,
                "path": str(dest_path),
            }
        )

    return {"ok": True, "files": saved_items}


@app.post("/api/open-url")
async def api_open_authenticated_url(req: OpenUrlRequest) -> Dict[str, Any]:
    return await asyncio.to_thread(authenticated_viewer.open_url, req.url)


# ---------------------------------------------------------------------------
# Connectors & NotebookLM Endpoints
# ---------------------------------------------------------------------------


@app.get("/api/forums")
async def api_list_forums() -> Dict[str, Any]:
    return {"forums": list_forums(only_enabled=False), "login": _combined_login_state()}


@app.post("/api/forums")
async def api_add_forum(req: ForumCreateRequest) -> Dict[str, Any]:
    if not req.name.strip():
        raise HTTPException(status_code=400, detail="数据源名称不能为空")
    src_type = (req.source_type or "web_forum").strip()
    url = (req.base_url or "").strip()

    if "notebooklm.google.com" in url.lower():
        src_type = "notebooklm"

    cfg_str = req.config_json or "{}"
    if src_type == "notebooklm":
        try:
            cfg = json.loads(cfg_str)
        except Exception:
            cfg = {}
        if not cfg.get("notebook_id") and "notebooklm.google.com/notebook/" in url:
            cfg["notebook_id"] = extract_notebook_id(url)
        nb_id = cfg.get("notebook_id") or ""
        if not url:
            url = f"https://notebooklm.google.com/notebook/{nb_id}" if nb_id else "https://notebooklm.google.com"
        cfg_str = json.dumps(cfg, ensure_ascii=False)
    elif src_type == "web_forum":
        if not url:
            raise HTTPException(status_code=400, detail="请填写网址")
        if not url.startswith(("http://", "https://")):
            url = "https://" + url
    else:
        url = url or f"mcp://{req.name.strip()}"

    created = add_forum(
        name=req.name,
        source_type=src_type,
        base_url=url,
        search_url_template=req.search_url_template,
        lang=req.lang,
        requires_login=1 if req.requires_login else 0,
        enabled=1 if req.enabled else 0,
        max_results=max(1, int(req.max_results or 5)),
        config_json=cfg_str,
        notes=req.notes,
    )
    return {"ok": True, "forum": created}


@app.put("/api/forums/{forum_id}")
async def api_update_forum(forum_id: int, req: ForumUpdateRequest) -> Dict[str, Any]:
    fields = {k: v for k, v in req.model_dump().items() if v is not None}
    if "max_results" in fields:
        fields["max_results"] = max(1, int(fields["max_results"]))
    if "base_url" in fields:
        u = str(fields["base_url"]).strip()
        if "notebooklm.google.com/notebook/" in u:
            fields["source_type"] = "notebooklm"
            try:
                cfg = json.loads(fields.get("config_json") or "{}")
            except Exception:
                cfg = {}
            cfg["notebook_id"] = extract_notebook_id(u)
            fields["config_json"] = json.dumps(cfg, ensure_ascii=False)
        elif u and not u.startswith(("http://", "https://", "mcp://")):
            fields["base_url"] = "https://" + u
    updated = update_forum(forum_id, fields)
    if not updated:
        raise HTTPException(status_code=404, detail="未找到该数据源")
    return {"ok": True, "forum": updated}


@app.delete("/api/forums/{forum_id}")
async def api_delete_forum(forum_id: int) -> Dict[str, Any]:
    ok = delete_forum(forum_id)
    if not ok:
        raise HTTPException(status_code=404, detail="未找到该数据源")
    return {"ok": True}


@app.post("/api/forums/{forum_id}/login")
async def api_start_forum_login(forum_id: int) -> Dict[str, Any]:
    forum = get_forum(forum_id)
    if not forum:
        raise HTTPException(status_code=404, detail="未找到该数据源")
    if forum.get("source_type") == "notebooklm":
        return await asyncio.to_thread(start_notebooklm_login, forum_id, True)
    return await asyncio.to_thread(login_manager.start_interactive_login, forum_id, forum["base_url"])


@app.post("/api/forums/login/finish")
async def api_finish_forum_login() -> Dict[str, Any]:
    return await asyncio.to_thread(login_manager.finish_login)


@app.get("/api/forums/login/state")
async def api_login_state() -> Dict[str, Any]:
    return _combined_login_state()


@app.post("/api/notebooklm/login")
async def api_nlm_direct_login() -> Dict[str, Any]:
    return await asyncio.to_thread(start_notebooklm_login, None, True)


@app.get("/api/notebooklm/notebooks")
async def api_list_notebooklm_notebooks() -> Dict[str, Any]:
    return await asyncio.to_thread(list_notebooklm_notebooks)


@app.post("/api/notebooklm/bind")
async def api_bind_notebooklm(req: BindNotebookRequest) -> Dict[str, Any]:
    nb_id = extract_notebook_id(req.notebook_id)
    if not nb_id:
        raise HTTPException(status_code=400, detail="无效的 Notebook ID")
    url = f"https://notebooklm.google.com/notebook/{nb_id}"
    display_name = f"NotebookLM · {req.title.strip()}" if req.title.strip() else f"NotebookLM ({nb_id[:8]})"
    cfg_str = json.dumps({"notebook_id": nb_id}, ensure_ascii=False)

    existing_forums = list_forums(only_enabled=False)
    for f in existing_forums:
        if f.get("source_type") == "notebooklm":
            if nb_id in (f.get("config_json") or "") or nb_id in (f.get("base_url") or ""):
                updated = update_forum(f["id"], {"name": display_name, "enabled": 1, "login_status": "logged_in"})
                return {"ok": True, "forum": updated}

    created = add_forum(
        name=display_name,
        source_type="notebooklm",
        base_url=url,
        lang="zh",
        requires_login=1,
        enabled=1,
        config_json=cfg_str,
        notes="绑定特定科研笔记本检索",
    )
    update_forum(created["id"], {"login_status": "logged_in"})
    return {"ok": True, "forum": get_forum(created["id"])}


# ---------------------------------------------------------------------------
# SSE Real-Time Research Pipeline (/api/ask/stream)
# ---------------------------------------------------------------------------


def _aggregate_thread_into_card(th: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """
    Converts ONE collected thread/note/notebook (with 1..N floors/answers/comments)
    into ONE unified citation card so 1 post = 1 card (never splitting 5 posts into 11+ cards),
    while preserving all key floors and comment exchanges cleanly inside `reply_content`.
    """
    replies = [r for r in (th.get("replies") or []) if (r.get("content") or "").strip()]
    q_body = normalize_scientific_text((th.get("question_content") or "").strip())
    if not replies and not q_body:
        return None

    t_url = th.get("url") or ""
    forum_id = th.get("forum_id")
    forum_name = th.get("forum_name") or "科研论坛"
    title = normalize_scientific_text(th.get("title") or t_url)

    if len(replies) == 1:
        r0 = replies[0]
        body = normalize_scientific_text(r0.get("content") or "")
        if q_body and q_body[:40] not in body and len(q_body) >= 16:
            body = f"【主帖描述】{q_body[:400]}\n\n{body}"
        return {
            "forum_id": forum_id,
            "forum_name": forum_name,
            "thread_title": title,
            "thread_url": t_url,
            "question_content": q_body[:500],
            "floor_label": r0.get("floor_label") or "正文",
            "reply_author": r0.get("author") or th.get("author") or "",
            "reply_content": body[:4800],
            "votes": r0.get("votes") or "",
            "direct_url": r0.get("direct_url") or t_url,
        }

    # Multiple answers / floors / comments -> merge cleanly into 1 multi-floor card!
    parts: List[str] = []
    if q_body and len(q_body) >= 16:
        op_auth = f" @{th.get('author')}" if th.get("author") else ""
        parts.append(f"【主帖提问{op_auth}】\n{q_body[:420]}")

    for r in replies[:6]:
        fl = r.get("floor_label") or "回帖"
        au = f" · @{r['author']}" if r.get("author") else ""
        vt = f" ({r['votes']})" if r.get("votes") else ""
        c_txt = normalize_scientific_text(r.get("content") or "")
        if r.get("author") and c_txt.startswith(f"@{r['author']}"):
            au = ""
        parts.append(f"【{fl}{au}{vt}】\n{c_txt[:1200]}")

    first_fl = (replies[0].get("floor_label") or "") if replies else ""
    if first_fl == "笔记正文" and len(replies) > 1:
        agg_label = f"正文 + {len(replies) - 1} 条评论交流"
    elif "回答" in first_fl:
        agg_label = f"聚合 {len(replies)} 个回答"
    else:
        agg_label = f"共 {len(replies)} 条楼层/评论"

    top_author = th.get("author") or (replies[0].get("author") if replies else "") or ""
    top_votes = (replies[0].get("votes") if replies else "") or ""
    primary_direct = (replies[0].get("direct_url") if replies else "") or t_url

    return {
        "forum_id": forum_id,
        "forum_name": forum_name,
        "thread_title": title,
        "thread_url": t_url,
        "question_content": q_body[:500],
        "floor_label": agg_label,
        "reply_author": top_author,
        "reply_content": "\n\n".join(parts)[:5200],
        "votes": top_votes,
        "direct_url": primary_direct,
    }


def _sse_pack(event_dict: Dict[str, Any]) -> str:
    return f"data: {json.dumps(event_dict, ensure_ascii=False)}\n\n"


@app.post("/api/ask/stream")
async def api_ask_stream(req: AskRequest) -> StreamingResponse:
    question = req.question.strip()
    if not question and not req.attachments:
        raise HTTPException(status_code=400, detail="请输入问题或上传附件")
    if not question and req.attachments:
        question = "请分析我上传的图谱/视频/文档内容，并检索总结相关的电池实验经验与机理。"

    async def event_generator() -> AsyncGenerator[str, None]:
        t_start = time.monotonic()
        is_stateless = bool(req.stateless)
        settings = _normalize_stateless_settings(req.user_settings) if is_stateless else get_settings()
        _, vision_profile, _ = resolve_role_models(settings)

        # Stage 1: Multimodal File / Image / Video Understanding (if attachments uploaded)
        media_summary = ""
        vision_images: List[Dict[str, str]] = []
        if req.attachments:
            yield _sse_pack(
                {
                    "type": "status",
                    "message": f"正在解析上传的 {len(req.attachments)} 个多模态附件（支持图片/视频抽帧/文档数据）...",
                }
            )
            try:
                doc_text, vision_images = await asyncio.to_thread(prepare_attachments_payload, req.attachments)
                if vision_images:
                    v_label = (vision_profile.get("name") or vision_profile.get("model")) if vision_profile else "视觉模型"
                    yield _sse_pack({"type": "status", "message": f"正在调用 [{v_label}] 识别图谱与视频关键帧特征..."})
                media_summary = await analyze_uploaded_media(question, doc_text, vision_images, vision_profile)
            finally:
                # Zero-retention cleanup: remove visitor's temporary uploaded files in stateless mode!
                if is_stateless:
                    upload_root = UPLOAD_DIR.resolve()
                    for att in req.attachments or []:
                        p_str = str((att or {}).get("path") or "")
                        if not p_str:
                            continue
                        try:
                            p_obj = Path(p_str).resolve()
                            if upload_root in p_obj.parents and p_obj.is_file():
                                p_obj.unlink(missing_ok=True)
                        except Exception:
                            pass

        # Stage 2: Deep Question Intent Analysis & Multi-Platform Precision Query Rewriting!
        if isinstance(req.precomputed_plan, dict) and req.precomputed_plan.get("zh_queries"):
            rewrite_res = req.precomputed_plan
        elif req.live_collect:
            yield _sse_pack({"type": "status", "message": "正在深度剖析实验问题并定制各平台专业检索式..."})
            rewrite_res = await analyze_and_rewrite_queries(
                question=question,
                settings=settings,
                previous_context=req.previous_context if req.is_followup else "",
                media_summary=media_summary,
            )
        else:
            rewrite_res = _build_heuristic_query_plan(question)

        zh_queries = rewrite_res["zh_queries"]
        xhs_queries = rewrite_res.get("xhs_queries") or zh_queries
        en_queries = rewrite_res.get("en_queries") or [rewrite_res["en_query"]]
        en_query = rewrite_res["en_query"]
        tokens = rewrite_res["core_tokens"]
        must_match_any = rewrite_res["must_match_any"]

        yield _sse_pack(
            {
                "type": "keywords",
                "keywords_zh": " / ".join(zh_queries),
                "keywords_en": en_query,
                "intent": rewrite_res.get("intent_summary") or "",
            }
        )

        # Manage continuous citation numbering across multi-turn follow-ups (1 Post = 1 Card!)
        all_citations: List[Dict[str, Any]] = []
        collected_threads_for_client: List[Dict[str, Any]] = []
        seen_thread_urls: set = set()
        newly_collected_threads = 0

        if req.reuse_citations:
            for prev_c in req.reuse_citations:
                canon_u = normalize_canonical_thread_url(prev_c.get("thread_url") or prev_c.get("direct_url") or "")
                if canon_u:
                    seen_thread_urls.add(canon_u)
                all_citations.append(prev_c)

        def register_new_citation(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
            raw_u = item.get("thread_url") or item.get("direct_url") or ""
            canon_u = normalize_canonical_thread_url(raw_u) or f"{item.get('forum_name')}:{item.get('thread_title')}"
            if canon_u in seen_thread_urls:
                return None
            seen_thread_urls.add(canon_u)
            c_obj = {
                "index": len(all_citations) + 1,
                "forum_id": item.get("forum_id"),
                "forum_name": item.get("forum_name") or "",
                "thread_title": normalize_scientific_text(item.get("thread_title") or ""),
                "thread_url": raw_u,
                "question_content": normalize_scientific_text((item.get("question_content") or "")[:500]),
                "floor_label": item.get("floor_label") or "回帖",
                "reply_author": item.get("reply_author") or "",
                "reply_content": normalize_scientific_text(item.get("reply_content") or ""),
                "votes": item.get("votes") or "",
                "direct_url": item.get("direct_url") or raw_u,
            }
            all_citations.append(c_obj)
            return c_obj

        source_receipts_final: List[Dict[str, Any]] = []

        # Stage 3: Concurrent Per-Source Retrieval with Strict Per-Source Quota & Explicit Receipts!
        if req.live_collect:
            if is_stateless:
                raw_user_forums = req.user_forums or []
                enabled_forums = [
                    dict(f)
                    for f in raw_user_forums
                    if isinstance(f, dict) and bool(f.get("enabled", True))
                ]
            else:
                enabled_forums = list_forums(only_enabled=True)

            if req.forum_ids is not None:
                allowed = set(int(x) for x in req.forum_ids)
                enabled_forums = [f for f in enabled_forums if int(f.get("id") or 0) in allowed]

            # Group any companion-extension co-collected threads by forum_id or host
            client_threads_by_fid: Dict[int, List[Dict[str, Any]]] = {}
            client_xhs_threads: List[Dict[str, Any]] = []
            client_zhihu_threads: List[Dict[str, Any]] = []
            for c_th in req.client_collected_threads or []:
                if not isinstance(c_th, dict):
                    continue
                c_fid = c_th.get("forum_id")
                c_url = str(c_th.get("url") or "").lower()
                c_fname = str(c_th.get("forum_name") or "").lower()
                if c_fid is not None:
                    try:
                        client_threads_by_fid.setdefault(int(c_fid), []).append(c_th)
                    except Exception:
                        pass
                if "xiaohongshu.com" in c_url or "xhs" in c_fname or "小红书" in c_fname:
                    client_xhs_threads.append(c_th)
                elif "zhihu.com" in c_url or "知乎" in c_fname:
                    client_zhihu_threads.append(c_th)

            if enabled_forums:
                names_str = "、".join(f["name"].split("·")[0].strip() for f in enabled_forums[:6])
                yield _sse_pack({"type": "status", "message": f"正在并发检索：{names_str} ..."})

                source_targets: Dict[int, int] = {
                    int(f["id"]): max(1, int(f.get("max_results") or 5)) for f in enabled_forums
                }
                source_counts: Dict[int, int] = {int(f["id"]): 0 for f in enabled_forums}

                # Immediately announce all checked sources to UI so every source shows live status
                yield _sse_pack(
                    {
                        "type": "source_init",
                        "sources": [
                            {
                                "forum_id": int(f["id"]),
                                "forum_name": f["name"],
                                "target": source_targets[int(f["id"])],
                            }
                            for f in enabled_forums
                        ],
                    }
                )

                mcp_query = f"{zh_queries[0]} ({question})" if req.is_followup else question

                queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue()
                browser_sem = asyncio.Semaphore(3)

                async def run_client_collected_source(
                    f_cfg: Dict[str, Any], raw_cands: List[Dict[str, Any]], fallback_queries: List[str]
                ) -> None:
                    fid = int(f_cfg["id"])
                    f_max = source_targets[fid]
                    merged_raw: List[Dict[str, Any]] = []
                    seen_u: set = set()
                    for item in raw_cands:
                        item["forum_id"] = fid
                        item["forum_name"] = item.get("forum_name") or f_cfg["name"]
                        cu = normalize_canonical_thread_url(item.get("url") or "")
                        if cu and cu not in seen_u:
                            seen_u.add(cu)
                        merged_raw.append(item)

                    # Hybrid recall safety net: if companion extension returned fewer candidates than `f_max`
                    # (e.g. background tab slowed down or extension wasn't refreshed yet), top up cleanly
                    # using the visitor's own cookies in an isolated ephemeral collector!
                    extra_note = ""
                    if len(merged_raw) < f_max:
                        host_l = urlparse(f_cfg.get("base_url") or "").netloc.lower()
                        u_ck = _pick_platform_cookies(req.user_cookies, host_l) if is_stateless else None
                        if u_ck or "zhihu.com" in host_l:
                            async with browser_sem:
                                top_cands, extra_note = await asyncio.to_thread(
                                    collect_single_browser_forum,
                                    f_cfg,
                                    fallback_queries,
                                    rewrite_res,
                                    u_ck,
                                    is_stateless,
                                )
                            for tc in top_cands or []:
                                cu = normalize_canonical_thread_url(tc.get("url") or "")
                                if cu and cu in seen_u:
                                    continue
                                if cu:
                                    seen_u.add(cu)
                                tc["forum_id"] = fid
                                tc["forum_name"] = tc.get("forum_name") or f_cfg["name"]
                                merged_raw.append(tc)

                    curated = await filter_and_rank_threads(
                        question, merged_raw, f_max, rewrite_res, settings
                    )
                    for cth in curated[:f_max]:
                        cth["forum_id"] = fid
                        await queue.put({"kind": "thread", "forum_id": fid, "data": cth})
                    await queue.put(
                        {
                            "kind": "source_done",
                            "forum_id": fid,
                            "forum_name": f_cfg["name"],
                            "raw_fetched": len(merged_raw),
                            "note": extra_note or ("由本机浏览器伴侣实采并经 AI 相关性筛选" if merged_raw else ""),
                        }
                    )

                async def run_nlm_source(f_cfg: Dict[str, Any]) -> None:
                    fid = int(f_cfg["id"])
                    f_max = source_targets[fid]
                    if is_stateless:
                        # Strict isolation: NEVER query host owner's local MCP notebooks for another visitor
                        # unless the visitor explicitly enabled local host bridge in config_json.
                        try:
                            cfg_obj = json.loads(f_cfg.get("config_json") or "{}")
                        except Exception:
                            cfg_obj = {}
                        nlm_ck = _pick_platform_cookies(req.user_cookies, "notebooklm.google.com")
                        if not cfg_obj.get("allow_local_mcp"):
                            msg = (
                                "已检测到个人 Google 登录态（云端无状态 Worker 模式将通过伴侣直连检索，当前本地预览请开启本地 NotebookLM 桥接或在伴侣扩展内查看）"
                                if nlm_ck
                                else "请在数据源页同步你自己的 Google NotebookLM 登录态，或绑定笔记本后检索（多用户模式下不会共享站长笔记本）"
                            )
                            await queue.put(
                                {
                                    "kind": "source_done",
                                    "forum_id": fid,
                                    "forum_name": f_cfg["name"],
                                    "raw_fetched": 0,
                                    "note": msg,
                                }
                            )
                            return

                    items, note = await asyncio.to_thread(query_notebooklm_connector, f_cfg, mcp_query)
                    valid_items = items or []
                    curated_nlm = await filter_and_rank_threads(
                        question, valid_items, f_max, rewrite_res, settings
                    )
                    for it in curated_nlm[:f_max]:
                        it["forum_id"] = fid
                        await queue.put({"kind": "thread", "forum_id": fid, "data": it})
                    await queue.put(
                        {
                            "kind": "source_done",
                            "forum_id": fid,
                            "forum_name": f_cfg["name"],
                            "raw_fetched": len(valid_items),
                            "note": note or "",
                        }
                    )

                async def run_generic_mcp_source(f_cfg: Dict[str, Any]) -> None:
                    fid = int(f_cfg["id"])
                    if is_stateless:
                        await queue.put(
                            {
                                "kind": "source_done",
                                "forum_id": fid,
                                "forum_name": f_cfg["name"],
                                "raw_fetched": 0,
                                "note": "多用户无状态模式暂不开放宿主机本地 stdio MCP",
                            }
                        )
                        return
                    th, note = await asyncio.to_thread(query_generic_mcp_connector, f_cfg, mcp_query)
                    if th:
                        th["forum_id"] = fid
                        await queue.put({"kind": "thread", "forum_id": fid, "data": th})
                    await queue.put(
                        {
                            "kind": "source_done",
                            "forum_id": fid,
                            "forum_name": f_cfg["name"],
                            "raw_fetched": 1 if th else 0,
                            "note": note or "",
                        }
                    )

                async def run_reddit_source(f_cfg: Dict[str, Any], q_en_list: List[str]) -> None:
                    fid = int(f_cfg["id"])
                    f_max = source_targets[fid]
                    overfetch_n = min(26, max(f_max * 2 + 4, 10))
                    raw_cands, r_note = await asyncio.to_thread(
                        search_reddit_forum, f_cfg, q_en_list, overfetch_n, rewrite_res
                    )
                    curated = await filter_and_rank_threads(
                        question, raw_cands, f_max, rewrite_res, settings
                    )
                    for rth in curated[:f_max]:
                        rth["forum_id"] = fid
                        await queue.put({"kind": "thread", "forum_id": fid, "data": rth})
                    await queue.put(
                        {
                            "kind": "source_done",
                            "forum_id": fid,
                            "forum_name": f_cfg["name"],
                            "raw_fetched": len(raw_cands),
                            "note": r_note or "",
                        }
                    )

                async def run_single_browser_source(f_cfg: Dict[str, Any], q_variants: List[str]) -> None:
                    fid = int(f_cfg["id"])
                    f_max = source_targets[fid]
                    host_l = urlparse(f_cfg.get("base_url") or "").netloc.lower()
                    u_ck = _pick_platform_cookies(req.user_cookies, host_l) if is_stateless else None
                    async with browser_sem:
                        raw_cands, b_note = await asyncio.to_thread(
                            collect_single_browser_forum,
                            f_cfg,
                            q_variants,
                            rewrite_res,
                            u_ck,
                            is_stateless,
                        )
                    curated = await filter_and_rank_threads(
                        question, raw_cands, f_max, rewrite_res, settings
                    )
                    for cth in curated[:f_max]:
                        cth["forum_id"] = fid
                        await queue.put({"kind": "thread", "forum_id": fid, "data": cth})
                    await queue.put(
                        {
                            "kind": "source_done",
                            "forum_id": fid,
                            "forum_name": f_cfg["name"],
                            "raw_fetched": len(raw_cands),
                            "note": b_note or "",
                        }
                    )

                tasks: List[asyncio.Task] = []
                for f in enabled_forums:
                    fid = int(f["id"])
                    src_type = f.get("source_type") or "web_forum"
                    host_low = urlparse(f.get("base_url") or "").netloc.lower()

                    pre_collected = client_threads_by_fid.get(fid)
                    if not pre_collected and "xiaohongshu.com" in host_low and client_xhs_threads:
                        pre_collected = client_xhs_threads
                    elif not pre_collected and "zhihu.com" in host_low and client_zhihu_threads:
                        pre_collected = client_zhihu_threads

                    if pre_collected:
                        fb_qs = xhs_queries if "xiaohongshu.com" in host_low else (en_queries if f.get("lang") == "en" else zh_queries)
                        tasks.append(asyncio.create_task(run_client_collected_source(f, pre_collected, fb_qs)))
                    elif src_type == "notebooklm":
                        tasks.append(asyncio.create_task(run_nlm_source(f)))
                    elif src_type == "mcp_stdio":
                        tasks.append(asyncio.create_task(run_generic_mcp_source(f)))
                    elif "reddit.com" in host_low:
                        tasks.append(asyncio.create_task(run_reddit_source(f, en_queries)))
                    elif "xiaohongshu.com" in host_low:
                        tasks.append(asyncio.create_task(run_single_browser_source(f, xhs_queries)))
                    else:
                        q_variants = en_queries if f.get("lang") == "en" else zh_queries
                        tasks.append(asyncio.create_task(run_single_browser_source(f, q_variants)))

                async def wait_all_tasks() -> None:
                    if tasks:
                        await asyncio.gather(*tasks, return_exceptions=True)
                    await queue.put({"kind": "all_done"})

                watcher = asyncio.create_task(wait_all_tasks())

                while True:
                    ev = await queue.get()
                    if ev["kind"] == "all_done":
                        break
                    elif ev["kind"] == "thread":
                        fid = ev.get("forum_id")
                        th = ev["data"]
                        if fid is not None and source_counts.get(fid, 0) >= source_targets.get(fid, 5):
                            continue

                        agg_card = _aggregate_thread_into_card(th)
                        if not agg_card:
                            continue

                        added = register_new_citation(agg_card)
                        if not added:
                            continue

                        if fid is not None:
                            source_counts[fid] = source_counts.get(fid, 0) + 1

                        if is_stateless:
                            collected_threads_for_client.append(
                                {
                                    "forum_id": fid,
                                    "forum_name": th.get("forum_name") or "科研论坛",
                                    "title": normalize_scientific_text(th.get("title") or th.get("url") or ""),
                                    "url": th.get("url") or "",
                                    "author": th.get("author") or "",
                                    "question_content": normalize_scientific_text(th.get("question_content") or ""),
                                    "replies": th.get("replies") or [],
                                    "tags": zh_queries[0],
                                }
                            )
                        else:
                            save_thread_with_replies(
                                forum_id=fid,
                                forum_name=th.get("forum_name") or "科研论坛",
                                title=th.get("title") or th["url"],
                                url=th["url"],
                                author=th.get("author") or "",
                                question_content=th.get("question_content") or "",
                                replies=th.get("replies") or [],
                                tags=zh_queries[0],
                            )
                        newly_collected_threads += 1
                        yield _sse_pack({"type": "citation", "citation": added})

                    elif ev["kind"] == "source_done":
                        fid = ev["forum_id"]
                        fname = ev["forum_name"]
                        cnt = source_counts.get(fid, 0)
                        tgt = source_targets.get(fid, 5)
                        raw_fetched = int(ev.get("raw_fetched") or 0)
                        raw_note = (ev.get("note") or "").strip()

                        if raw_note and any(k in raw_note for k in ("登录", "验证", "过期", "授权")):
                            yield _sse_pack({"type": "warning", "message": raw_note})

                        if cnt == 0:
                            if raw_fetched > 0:
                                raw_note = f"共检索 {raw_fetched} 篇候选帖，均不符合本问题专业相关性要求（已自动筛除无关噪音）"
                            elif not raw_note:
                                raw_note = "未检索到与当前实验问题匹配的原帖"
                        elif raw_fetched > cnt:
                            raw_note = f"深度多检 {raw_fetched} 篇候选帖，筛除无关内容后精选 {cnt} 篇高匹配度原帖"
                        elif 0 < cnt < tgt and not raw_note:
                            raw_note = f"共匹配到 {cnt} 篇高质量相关结果（已全部展示）"

                        rec_obj = {
                            "forum_id": fid,
                            "forum_name": fname,
                            "count": cnt,
                            "target": tgt,
                            "raw_fetched": raw_fetched,
                            "note": raw_note,
                        }
                        source_receipts_final.append(rec_obj)
                        yield _sse_pack({"type": "source_receipt", "receipt": rec_obj})

                await watcher

        # Stateless local-only search (`live_collect=False`): emit visitor's own local-vault matches!
        elif is_stateless and req.client_collected_threads and not req.reuse_citations:
            for l_th in req.client_collected_threads[:16]:
                if not isinstance(l_th, dict):
                    continue
                agg_c = _aggregate_thread_into_card(l_th)
                if agg_c:
                    added = register_new_citation(agg_c)
                    if added:
                        yield _sse_pack({"type": "citation", "citation": added})

        # Only query server local DB when live collection is turned OFF and NOT stateless!
        elif not req.reuse_citations and not is_stateless:
            local_hits = search_local_experience(must_match_any or tokens, limit=20)
            grouped_local: Dict[str, Dict[str, Any]] = {}
            for hit in local_hits:
                u_key = hit.get("thread_url") or ""
                if u_key not in grouped_local:
                    grouped_local[u_key] = {
                        "forum_id": None,
                        "forum_name": hit.get("forum_name") or "本地经验库",
                        "title": hit.get("thread_title") or u_key,
                        "url": u_key,
                        "author": "",
                        "question_content": hit.get("question_content") or "",
                        "replies": [],
                    }
                grouped_local[u_key]["replies"].append(
                    {
                        "floor_label": hit.get("floor_label") or "回帖",
                        "author": hit.get("reply_author") or "",
                        "content": hit.get("reply_content") or "",
                        "votes": hit.get("votes") or "",
                        "direct_url": hit.get("direct_url") or u_key,
                    }
                )
            for g_th in grouped_local.values():
                agg_c = _aggregate_thread_into_card(g_th)
                if agg_c:
                    added = register_new_citation(agg_c)
                    if added:
                        yield _sse_pack({"type": "citation", "citation": added})

        # Stage 4: Stream Authoritative Synthesis (with optional Multi-Model Collaboration)
        yield _sse_pack(
            {
                "type": "status",
                "message": f"正在综合 {len(all_citations)} 条溯源记录撰写解答...",
            }
        )

        synth_q: asyncio.Queue[Optional[Dict[str, str]]] = asyncio.Queue()

        async def _emit_substatus(msg: str) -> None:
            await synth_q.put({"type": "status", "message": msg})

        async def _run_synth() -> None:
            try:
                async for delta in stream_battery_synthesis(
                    question=question,
                    citations=all_citations,
                    settings=settings,
                    previous_context=req.previous_context,
                    media_summary=media_summary,
                    vision_images=vision_images,
                    on_status=_emit_substatus,
                ):
                    await synth_q.put({"type": "delta", "text": delta})
            finally:
                await synth_q.put(None)

        synth_task = asyncio.create_task(_run_synth())
        full_answer_parts: List[str] = []
        while True:
            item_ev = await synth_q.get()
            if item_ev is None:
                break
            if item_ev["type"] == "status":
                yield _sse_pack(item_ev)
            else:
                full_answer_parts.append(item_ev["text"])
                yield _sse_pack(item_ev)
        await synth_task

        final_turn_answer = normalize_scientific_text("".join(full_answer_parts))
        duration_sec = round(time.monotonic() - t_start, 2)

        if is_stateless:
            # Stateless mode: ZERO writes to server experience.db! Return full payload for visitor's local folder.
            yield _sse_pack(
                {
                    "type": "done",
                    "id": req.parent_qa_id or int(time.time() * 1000),
                    "stateless": True,
                    "answer": final_turn_answer,
                    "citations": all_citations,
                    "collected_threads": collected_threads_for_client,
                    "keywords_zh": " / ".join(zh_queries),
                    "keywords_en": en_query,
                    "duration_sec": duration_sec,
                    "newly_collected_threads": newly_collected_threads,
                    "citations_count": len(all_citations),
                    "source_receipts": source_receipts_final,
                }
            )
            return

        # Legacy local mode: persist history to server experience.db
        if req.is_followup and req.parent_qa_id:
            qa_id = req.parent_qa_id
            with get_conn() as conn:
                row = conn.execute("SELECT ai_answer FROM qa_history WHERE id = ?", (qa_id,)).fetchone()
                if row:
                    merged_md = f"{row['ai_answer']}\n\n---\n\n### 追问：{question}\n\n{final_turn_answer}"
                    conn.execute(
                        "UPDATE qa_history SET ai_answer = ?, citations_json = ? WHERE id = ?",
                        (merged_md, json.dumps(all_citations, ensure_ascii=False), qa_id),
                    )
                else:
                    qa_id = save_qa_history(question, " / ".join(zh_queries), en_query, final_turn_answer, all_citations, "auto")
        else:
            qa_id = save_qa_history(
                question=question,
                keywords_zh=" / ".join(zh_queries),
                keywords_en=en_query,
                ai_answer=final_turn_answer,
                citations=all_citations,
                research_mode="auto",
            )

        yield _sse_pack(
            {
                "type": "done",
                "id": qa_id,
                "answer": final_turn_answer,
                "keywords_zh": " / ".join(zh_queries),
                "keywords_en": en_query,
                "duration_sec": duration_sec,
                "newly_collected_threads": newly_collected_threads,
                "citations_count": len(all_citations),
                "source_receipts": source_receipts_final,
                "stats": get_stats(),
            }
        )

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------------------------------------------------------------------
# Saved Threads & Lab Notes Endpoints
# ---------------------------------------------------------------------------


@app.post("/api/collect-url")
async def api_collect_single_url(req: CollectUrlRequest) -> Dict[str, Any]:
    url = req.url.strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="请输入完整的 http:// 或 https:// 帖子网址")

    host_l = urlparse(url).netloc.lower()
    u_ck = _pick_platform_cookies(req.user_cookies, host_l) if req.stateless else None
    parsed, err = await asyncio.to_thread(
        collect_single_thread_url, url, req.forum_name.strip(), u_ck, bool(req.stateless)
    )
    if err or not parsed:
        raise HTTPException(status_code=422, detail=err or "未能解析该帖子")

    parsed["title"] = normalize_scientific_text(parsed.get("title") or url)
    parsed["question_content"] = normalize_scientific_text(parsed.get("question_content") or "")
    for r in parsed.get("replies") or []:
        r["content"] = normalize_scientific_text(r.get("content") or "")

    if req.stateless:
        # Stateless mode: ZERO writes to server experience.db; return full parsed thread for visitor's LocalVault!
        return {
            "ok": True,
            "stateless": True,
            "title": parsed["title"],
            "replies_count": len(parsed.get("replies") or []),
            "thread": parsed,
        }

    thread_id = save_thread_with_replies(
        forum_id=None,
        forum_name=parsed["forum_name"],
        title=parsed["title"],
        url=parsed["url"],
        author=parsed.get("author") or "",
        question_content=parsed.get("question_content") or "",
        replies=parsed.get("replies") or [],
    )
    return {
        "ok": True,
        "thread_id": thread_id,
        "title": parsed["title"],
        "replies_count": len(parsed.get("replies") or []),
        "thread": parsed,
        "stats": get_stats(),
    }


@app.get("/api/threads")
async def api_list_threads(q: str = "", starred: bool = False) -> Dict[str, Any]:
    threads = list_threads(search_text=q, starred_only=starred)
    for t in threads:
        t["title"] = normalize_scientific_text(t.get("title") or "")
        for r in t.get("replies") or []:
            r["content"] = normalize_scientific_text(r.get("content") or "")
    return {"threads": threads}


@app.post("/api/threads/{thread_id}/star")
async def api_star_thread(thread_id: int) -> Dict[str, Any]:
    new_val = toggle_thread_star(thread_id)
    if new_val is None:
        raise HTTPException(status_code=404, detail="帖子不存在")
    return {"ok": True, "is_starred": new_val}


@app.delete("/api/threads/{thread_id}")
async def api_remove_thread(thread_id: int) -> Dict[str, Any]:
    ok = delete_thread(thread_id)
    if not ok:
        raise HTTPException(status_code=404, detail="帖子不存在")
    return {"ok": True, "stats": get_stats()}


@app.get("/api/notes")
async def api_get_notes(category: str = "", q: str = "") -> Dict[str, Any]:
    notes = list_lab_notes(category=category, search_text=q)
    for n in notes:
        n["content"] = normalize_scientific_text(n.get("content") or "")
    return {"notes": notes, "categories": list_note_categories()}


@app.post("/api/notes")
async def api_create_note(req: LabNoteCreateRequest) -> Dict[str, Any]:
    if not req.title.strip() or not req.content.strip():
        raise HTTPException(status_code=400, detail="笔记标题和内容不能为空")
    note = add_lab_note(
        title=req.title,
        category=req.category,
        content=normalize_scientific_text(req.content),
        user_comment=req.user_comment,
        source_name=req.source_name,
        source_url=req.source_url,
        origin=req.origin,
        citations=req.citations,
    )
    return {"ok": True, "note": note, "categories": list_note_categories(), "stats": get_stats()}


@app.put("/api/notes/{note_id}")
async def api_edit_note(note_id: int, req: LabNoteUpdateRequest) -> Dict[str, Any]:
    payload = {k: v for k, v in req.model_dump().items() if v is not None}
    if "content" in payload:
        payload["content"] = normalize_scientific_text(payload["content"])
    updated = update_lab_note(note_id, payload)
    if not updated:
        raise HTTPException(status_code=404, detail="笔记不存在")
    return {"ok": True, "note": updated, "categories": list_note_categories()}


@app.post("/api/notes/import")
async def api_import_notes(req: LabNoteImportRequest) -> Dict[str, Any]:
    raw = (req.raw_content or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="导入文件内容为空")

    imported_count = 0
    if raw.startswith(("{", "[")):
        try:
            parsed = json.loads(raw)
            items = []
            if isinstance(parsed, list):
                items = parsed
            elif isinstance(parsed, dict):
                items = parsed.get("notes") if isinstance(parsed.get("notes"), list) else [parsed]

            for it in items:
                if not isinstance(it, dict):
                    continue
                title = str(it.get("title") or "").strip()
                content = str(it.get("content") or "").strip()
                if not title or not content:
                    continue
                add_lab_note(
                    title=title,
                    category=str(it.get("category") or "导入分享"),
                    content=normalize_scientific_text(content),
                    user_comment=str(it.get("user_comment") or ""),
                    source_name=str(it.get("source_name") or "他山之石·外部导入"),
                    source_url=str(it.get("source_url") or ""),
                    origin="imported",
                    citations=it.get("citations") if isinstance(it.get("citations"), list) else [],
                )
                imported_count += 1
            if imported_count > 0:
                return {"ok": True, "imported_count": imported_count, "categories": list_note_categories(), "stats": get_stats()}
        except Exception:
            pass

    lines = raw.splitlines()
    md_title = (req.filename or "导入的实验笔记").replace(".ebnote.json", "").replace(".md", "").strip()
    body_start = 0
    for idx, ln in enumerate(lines):
        if ln.strip().startswith("#"):
            md_title = ln.strip().lstrip("#").strip() or md_title
            body_start = idx + 1
            break
    md_body = "\n".join(lines[body_start:]).strip() or raw
    add_lab_note(
        title=md_title[:100],
        category="外部导入笔记",
        content=normalize_scientific_text(md_body),
        user_comment=f"自文件 {req.filename or 'Markdown'} 导入",
        source_name="外部导入",
        source_url="",
        origin="imported",
    )
    return {"ok": True, "imported_count": 1, "categories": list_note_categories(), "stats": get_stats()}


@app.delete("/api/notes/{note_id}")
async def api_remove_note(note_id: int) -> Dict[str, Any]:
    ok = delete_lab_note(note_id)
    if not ok:
        raise HTTPException(status_code=404, detail="笔记不存在")
    return {"ok": True, "stats": get_stats()}


@app.get("/api/history")
async def api_qa_history() -> Dict[str, Any]:
    hist = list_qa_history(limit=35)
    for h in hist:
        h["ai_answer"] = normalize_scientific_text(h.get("ai_answer") or "")
        for c in h.get("citations") or []:
            c["reply_content"] = normalize_scientific_text(c.get("reply_content") or "")
    return {"history": hist}


@app.delete("/api/history/{qa_id}")
async def api_remove_qa_history(qa_id: int) -> Dict[str, Any]:
    delete_qa_history(qa_id)
    return {"ok": True, "stats": get_stats()}


# ---------------------------------------------------------------------------
# Frontend Static Hosting
# ---------------------------------------------------------------------------

if WEB_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static")


@app.get("/")
async def serve_index():
    return FileResponse(str(WEB_DIR / "index.html"))
