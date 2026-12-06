import base64
import json
import queue
import re
import threading
import time
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional, Tuple, Union
from urllib.parse import parse_qs, quote, quote_plus, unquote, urljoin, urlparse

from bs4 import BeautifulSoup
from curl_cffi import requests as cffi_requests
from playwright.sync_api import sync_playwright

from .ai_engine import (
    LAB_BATTERY_POSITIVE_MARKERS,
    is_candidate_title_promising,
    normalize_scientific_text,
)
from .database import PROFILE_DIR, STORAGE_STATE_PATH, ensure_dirs, update_forum

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

CHROME_CLIENT_HINTS = {
    "Sec-CH-UA": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"Windows"',
}

CLIENT_SIG_RE = re.compile(
    r"(发自小木虫\s*(?:IOS|iOS|Android|安卓|iPhone|iPad|手机)?\s*客户端|发自手机版|来自\s*\S+\s*客户端)",
    re.IGNORECASE,
)

WATER_PATTERNS = [
    r"^(帮顶|顶一下|顶顶|同问|同求|插眼|蹲|蹲蹲|蹲一个|求私|求分享|滴滴|mark|马克|学习了|路过帮顶|祝福|祝好|沙发|板凳|感谢|感谢分享|赞|好帖|祝成功.*)[！!。.~～\s]*$",
    r"(顺便领|蹭个|蹭金币|散金币|领金币|赚金币|祝福楼主|祝楼主顺利|顶帖支持|感谢分享金币|祝成功征稿)",
    r"^(请问.*解决了吗|请问楼主找到原因了吗|同问.*原因)[？?！!。.\s]*$",
]


def is_meaningful_reply(text: str, min_len: int = 12) -> bool:
    cleaned = CLIENT_SIG_RE.sub("", text or "")
    cleaned = re.sub(r"\[[^\]]{1,8}R\]", "", cleaned)
    t = re.sub(r"\s+", " ", cleaned).strip()
    if len(t) < min_len:
        return False
    for pat in WATER_PATTERNS:
        if re.search(pat, t, re.IGNORECASE) and len(t) < 56:
            return False
    return True


def clean_text(text: str) -> str:
    if not text:
        return ""
    cleaned = CLIENT_SIG_RE.sub("", normalize_scientific_text(text))
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in cleaned.splitlines()]
    lines = [ln for ln in lines if ln]
    return "\n".join(lines).strip()


def normalize_xhs_url(url: str) -> str:
    """
    Ensures Xiaohongshu links stay on `www.xiaohongshu.com` (where `.xiaohongshu.com` login
    cookies live) instead of unauthenticated `rednote.com` redirects.
    """
    u = (url or "").strip()
    if "rednote.com/" in u:
        u = re.sub(r"https?://(?:www\.)?rednote\.com/(?:discovery/item|explore)/", "https://www.xiaohongshu.com/explore/", u)
    return u


def decode_search_redirect_url(href: str, data_mdurl: str = "") -> str:
    if data_mdurl and data_mdurl.startswith(("http://", "https://")):
        return data_mdurl.strip()
    if not href:
        return ""
    try:
        parsed = urlparse(href)
        host = parsed.netloc.lower()
        if "bing.com" in host and "/ck/a" in parsed.path:
            qs = parse_qs(parsed.query)
            u_vals = qs.get("u") or []
            if u_vals:
                u_raw = u_vals[0]
                if u_raw.startswith(("a1", "a0")):
                    b64 = u_raw[2:]
                    pad = "=" * ((4 - len(b64) % 4) % 4)
                    decoded = base64.urlsafe_b64decode(b64 + pad).decode("utf-8", errors="ignore")
                    if decoded.startswith(("http://", "https://")):
                        return decoded
        if "so.com" in host and "/link" in parsed.path:
            qs = parse_qs(parsed.query)
            for key in ("m", "u", "url"):
                if qs.get(key):
                    cand = unquote(qs[key][0])
                    if cand.startswith(("http://", "https://")):
                        return cand
        if any(k in parsed.query for k in ("url=", "uddg=", "u=")):
            qs = parse_qs(parsed.query)
            for key in ("url", "target", "uddg", "u"):
                if qs.get(key):
                    candidate = unquote(qs[key][0])
                    if candidate.startswith(("http://", "https://")):
                        return candidate
    except Exception:
        pass
    return href


def normalize_canonical_thread_url(url: str) -> str:
    """Normalizes mobile/paginated forum URLs to canonical PC thread URLs to prevent duplicates."""
    u = (url or "").strip().split("#")[0]
    if not u:
        return ""
    m_mc = re.search(r"https?://(?:m\.|www\.)?muchong\.com/t-(\d+)", u, re.IGNORECASE)
    if m_mc:
        return f"https://muchong.com/t-{m_mc.group(1)}-1"
    m_mc_tid = re.search(r"https?://(?:m\.|www\.)?muchong\.com/bbs/viewthread\.php\?.*tid=(\d+)", u, re.IGNORECASE)
    if m_mc_tid:
        return f"https://muchong.com/t-{m_mc_tid.group(1)}-1"
    m_mc_html = re.search(r"https?://(?:m\.|www\.)?muchong\.com(/html/\d+/\d+)(?:_\d+)?\.html", u, re.IGNORECASE)
    if m_mc_html:
        return f"https://muchong.com{m_mc_html.group(1)}.html"
    m_zh = re.match(r"(https?://www\.zhihu\.com/question/\d+)", u, re.IGNORECASE)
    if m_zh:
        return m_zh.group(1)
    return normalize_xhs_url(u)


def detect_access_gate(html: str, title: str, url: str) -> Optional[str]:
    """
    Strictly respects access & anti-bot gates: never attempts to solve or bypass CAPTCHAs.
    """
    lower_html = (html or "")[:15000].lower()
    lower_title = (title or "").lower()
    lower_url = (url or "").lower()

    if "zhihu.com/signin" in lower_url or "unhuman" in lower_url:
        return "知乎需刷新登录态，请在数据源页点击登录"
    if "xiaohongshu.com/website-login/captcha" in lower_url:
        return "小红书触发安全验证，请在数据源页点击浏览器登录手动确认后重试"

    captcha_markers = [
        "cf-turnstile",
        "challenges.cloudflare.com",
        "g-recaptcha",
        "hcaptcha",
        "verify you are human",
        "安全验证",
        "人机验证",
        "滑动验证",
    ]
    for m in captcha_markers:
        if m in lower_title:
            return "触发安全验证，请打开可见浏览器手动完成"
        if m in lower_html:
            plain_len = len(clean_text(BeautifulSoup(html[:12000], "lxml").get_text()))
            if plain_len < 360:
                return "触发安全验证，请打开可见浏览器手动完成"

    login_titles = ["登录 - 知乎", "欢迎登录", "请先登录", "提示信息 - 小木虫"]
    for lt in login_titles:
        if lt.lower() in lower_title:
            return "该数据源需登录态，请先点击浏览器登录"

    return None


def _launch_browser_channel(pw, headless: bool = True):
    launch_args = ["--disable-blink-features=AutomationControlled"]
    for channel in ("chrome", "msedge", None):
        try:
            kwargs: Dict[str, Any] = {"headless": headless, "args": launch_args}
            if channel:
                kwargs["channel"] = channel
            return pw.chromium.launch(**kwargs)
        except Exception:
            continue
    raise RuntimeError("未能启动本机浏览器（Chrome / Edge）")


def parse_cookie_dict(raw_cookies: Any, target_domain: str = "") -> Dict[str, str]:
    """
    Parses visitor-supplied cookies (Header string `a=1; b=2`, dict `{a: 1}`, or
    list of Chrome extension cookie objects `[{name, value, domain}]`) strictly in memory.
    """
    out: Dict[str, str] = {}
    if not raw_cookies:
        return out
    td = (target_domain or "").lower().lstrip(".")

    if isinstance(raw_cookies, str):
        for part in raw_cookies.split(";"):
            part = part.strip()
            if "=" in part:
                k, v = part.split("=", 1)
                k = k.strip()
                if k:
                    out[k] = v.strip()
        return out

    if isinstance(raw_cookies, dict):
        # Support lossless companion bundle `{ cookieHeader, cookiesList }`
        if isinstance(raw_cookies.get("cookiesList"), list) and raw_cookies["cookiesList"]:
            return parse_cookie_dict(raw_cookies["cookiesList"], target_domain=target_domain)
        if isinstance(raw_cookies.get("cookieHeader"), str) and raw_cookies["cookieHeader"].strip():
            return parse_cookie_dict(raw_cookies["cookieHeader"], target_domain="")
        # Could be domain-keyed map `{"zhihu.com": "..."}` or flat `{name: value}`
        if td:
            for k, v in raw_cookies.items():
                if td in str(k).lower():
                    return parse_cookie_dict(v, target_domain="")
        for k, v in raw_cookies.items():
            if isinstance(v, (str, int, float)):
                out[str(k)] = str(v)
        return out

    if isinstance(raw_cookies, list):
        for item in raw_cookies:
            if not isinstance(item, dict):
                continue
            dom = str(item.get("domain") or "").lower().lstrip(".")
            if td and dom and td not in dom and dom not in td:
                continue
            name = str(item.get("name") or "").strip()
            val = str(item.get("value") or "")
            if name:
                out[name] = val
    return out


def cookies_to_playwright_list(raw_cookies: Any, fallback_domain: str) -> List[Dict[str, Any]]:
    """Converts visitor's per-request cookies into Playwright `add_cookies` format (ephemeral memory only)."""
    result: List[Dict[str, Any]] = []
    fb_dom = "." + fallback_domain.lower().lstrip(".").replace("www.", "")
    if isinstance(raw_cookies, dict) and isinstance(raw_cookies.get("cookiesList"), list) and raw_cookies["cookiesList"]:
        raw_cookies = raw_cookies["cookiesList"]

    if isinstance(raw_cookies, list):
        for item in raw_cookies:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            dom = str(item.get("domain") or fb_dom).strip()
            if not dom:
                dom = fb_dom
            ck_entry: Dict[str, Any] = {
                "name": str(item["name"]),
                "value": str(item.get("value") or ""),
                "domain": dom,
                "path": str(item.get("path") or "/"),
                "secure": bool(item.get("secure", True)),
                "httpOnly": bool(item.get("httpOnly", False)),
            }
            if item.get("expirationDate"):
                try:
                    ck_entry["expires"] = float(item["expirationDate"])
                except Exception:
                    pass
            result.append(ck_entry)
        return result

    kv = parse_cookie_dict(raw_cookies, fallback_domain)
    for k, v in kv.items():
        result.append(
            {
                "name": k,
                "value": v,
                "domain": fb_dom,
                "path": "/",
                "secure": True,
                "httpOnly": False,
            }
        )
    return result


def _configure_scraping_context(
    browser,
    allow_images_for_xhs: bool = False,
    user_cookies: Any = None,
    stateless: bool = False,
    cookie_domain: str = "",
):
    ctx_kwargs: Dict[str, Any] = {
        "user_agent": USER_AGENT,
        "extra_http_headers": CHROME_CLIENT_HINTS,
        "viewport": {"width": 1400, "height": 900},
        "locale": "zh-CN",
    }
    # In stateless multi-user mode, NEVER read the host's global `storage_state.json`!
    if not stateless and STORAGE_STATE_PATH.exists():
        ctx_kwargs["storage_state"] = str(STORAGE_STATE_PATH)

    context = browser.new_context(**ctx_kwargs)
    if user_cookies and cookie_domain:
        pw_cookies = cookies_to_playwright_list(user_cookies, cookie_domain)
        if pw_cookies:
            try:
                context.add_cookies(pw_cookies)
            except Exception:
                pass
    context.add_init_script(
        "Object.defineProperty(navigator, 'webdriver', {get: () => undefined});"
    )

    def _route_handler(route):
        rtype = route.request.resource_type
        req_url = route.request.url.lower()
        # Keep images/fonts on Xiaohongshu so its waterfall layout & click cards render properly
        if "xiaohongshu.com" in req_url or "xhscdn.com" in req_url or allow_images_for_xhs:
            if rtype == "media":
                route.abort()
            else:
                route.continue_()
            return
        if rtype in ("image", "media", "font"):
            route.abort()
        else:
            route.continue_()

    context.route("**/*", _route_handler)
    return context


class LoginSessionManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active_forum_id: Optional[int] = None
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._status_msg: str = "idle"

    def get_state(self) -> Dict[str, Any]:
        return {
            "active_forum_id": self._active_forum_id,
            "running": self._thread is not None and self._thread.is_alive(),
            "message": self._status_msg,
            "has_saved_session": STORAGE_STATE_PATH.exists(),
        }

    def start_interactive_login(self, forum_id: int, target_url: str) -> Dict[str, Any]:
        with self._lock:
            if self._thread and self._thread.is_alive():
                return {
                    "ok": False,
                    "message": "当前已有登录浏览器窗口正在打开，请先完成并关闭该窗口。",
                    "active_forum_id": self._active_forum_id,
                }
            self._stop_event.clear()
            self._active_forum_id = forum_id
            self._status_msg = "已打开浏览器窗口，请手动完成登录（关闭窗口或点击右侧按钮即可保存）。"
            self._thread = threading.Thread(
                target=self._run_login_window,
                args=(forum_id, target_url),
                daemon=True,
            )
            self._thread.start()
            return {"ok": True, "running": True, "message": self._status_msg, "active_forum_id": forum_id}

    def finish_login(self) -> Dict[str, Any]:
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=8.0)
        return {"ok": True, "message": "已保存登录状态", "state": self.get_state()}

    def _run_login_window(self, forum_id: int, target_url: str) -> None:
        ensure_dirs()
        try:
            with sync_playwright() as pw:
                ctx = None
                for channel in ("chrome", "msedge", None):
                    try:
                        kwargs: Dict[str, Any] = {
                            "user_data_dir": str(PROFILE_DIR),
                            "headless": False,
                            "no_viewport": True,
                            "args": ["--start-maximized", "--disable-blink-features=AutomationControlled"],
                        }
                        if channel:
                            kwargs["channel"] = channel
                        ctx = pw.chromium.launch_persistent_context(**kwargs)
                        break
                    except Exception:
                        continue

                if ctx is None:
                    self._status_msg = "无法启动 Chrome 或 Edge"
                    self._active_forum_id = None
                    return

                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                try:
                    page.goto(target_url, wait_until="domcontentloaded", timeout=45000)
                except Exception:
                    pass

                while not self._stop_event.is_set():
                    try:
                        open_pages = [p for p in ctx.pages if not p.is_closed()]
                        if not open_pages:
                            break
                        ctx.storage_state(path=str(STORAGE_STATE_PATH))
                    except Exception:
                        break
                    time.sleep(1.2)

                try:
                    ctx.storage_state(path=str(STORAGE_STATE_PATH))
                except Exception:
                    pass
                try:
                    ctx.close()
                except Exception:
                    pass

            now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            update_forum(forum_id, {"login_status": "logged_in", "last_login_at": now})
            self._status_msg = f"登录已保存 ({now})"
        except Exception as exc:
            self._status_msg = f"登录窗口提示: {exc}"
        finally:
            self._active_forum_id = None


login_manager = LoginSessionManager()


def _maximize_and_focus_page(context, page) -> None:
    """
    Uses Chrome DevTools Protocol (CDP) to ensure the browser window is in true native
    maximized state (`no_viewport=True` fills 100% of screen with zero right-side white void)
    and brings the window & tab cleanly to the foreground on Windows.
    """
    try:
        cdp = context.new_cdp_session(page)
        win_info = cdp.send("Browser.getWindowForTarget")
        wid = win_info.get("windowId")
        if wid is not None:
            # If minimized, restore first then maximize so Windows brings it to front
            cur_state = (win_info.get("bounds") or {}).get("windowState")
            if cur_state == "minimized":
                cdp.send("Browser.setWindowBounds", {"windowId": wid, "bounds": {"windowState": "normal"}})
            cdp.send("Browser.setWindowBounds", {"windowId": wid, "bounds": {"windowState": "maximized"}})
        cdp.send("Page.bringToFront")
        cdp.detach()
    except Exception:
        pass
    try:
        page.bring_to_front()
    except Exception:
        pass


class AuthenticatedViewerManager:
    """
    Maintains a warm, naturally maximized (`no_viewport=True`) Chrome/Edge session window
    initialized with `data/storage_state.json`.
    Uses non-blocking `wait_until='commit'` + CDP window maximize/focus so clicking「原文 ↗」
    pops up full-screen and silky-smooth in <0.15s without shrunk viewport borders!
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._url_queue: "queue.Queue[str]" = queue.Queue()
        self._thread: Optional[threading.Thread] = None

    def open_url(self, raw_url: str) -> Dict[str, Any]:
        target_url = normalize_xhs_url(raw_url)
        if not target_url.startswith(("http://", "https://")):
            return {"ok": False, "message": "无效的链接地址"}

        with self._lock:
            self._url_queue.put(target_url)
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._viewer_worker, daemon=True)
                self._thread.start()
        return {"ok": True, "url": target_url}

    def _viewer_worker(self) -> None:
        ensure_dirs()
        try:
            with sync_playwright() as pw:
                browser = None
                for channel in ("chrome", "msedge", None):
                    try:
                        kwargs: Dict[str, Any] = {
                            "headless": False,
                            "args": [
                                "--start-maximized",
                                "--disable-blink-features=AutomationControlled",
                                "--force-device-scale-factor=1",
                            ],
                        }
                        if channel:
                            kwargs["channel"] = channel
                        browser = pw.chromium.launch(**kwargs)
                        break
                    except Exception:
                        continue

                if browser is None:
                    return

                # CRITICAL FIX: `no_viewport=True` (NOT `viewport=None`!) disables Playwright's 1280x720
                # fixed viewport emulation so the page naturally fills 100% of the maximized screen!
                ctx_kwargs: Dict[str, Any] = {
                    "no_viewport": True,
                    "locale": "zh-CN",
                    "user_agent": USER_AGENT,
                }
                if STORAGE_STATE_PATH.exists():
                    ctx_kwargs["storage_state"] = str(STORAGE_STATE_PATH)

                context = browser.new_context(**ctx_kwargs)
                context.add_init_script(
                    "Object.defineProperty(navigator, 'webdriver', {get: () => undefined});"
                )

                first_tab_used = False
                while True:
                    try:
                        next_url = self._url_queue.get(timeout=0.5)
                        open_pages = [p for p in context.pages if not p.is_closed()]
                        if not first_tab_used and open_pages:
                            page = open_pages[0]
                            first_tab_used = True
                        else:
                            page = context.new_page()
                            first_tab_used = True
                        _maximize_and_focus_page(context, page)
                        try:
                            # `wait_until='commit'` renders progressively right in front of the user without blocking!
                            page.goto(next_url, wait_until="commit", timeout=25000)
                        except Exception:
                            pass
                    except queue.Empty:
                        open_pages = [p for p in context.pages if not p.is_closed()]
                        if first_tab_used and not open_pages:
                            break

                try:
                    context.storage_state(path=str(STORAGE_STATE_PATH))
                except Exception:
                    pass
                try:
                    context.close()
                    browser.close()
                except Exception:
                    pass
        except Exception:
            pass


authenticated_viewer = AuthenticatedViewerManager()


# ---------------------------------------------------------------------------
# Dedicated Xiaohongshu (小红书) Note Body + Comments Section Collector!
# ---------------------------------------------------------------------------


def _build_academic_query_variants(queries: List[str], for_xhs: bool = False) -> List[str]:
    """
    Produces clean, research-anchored 2~3 word search variants WITHOUT introducing
    consumer-ambiguous terms like '纽扣电池' (mom/baby safety) or bare '扣电' (utility bill)!
    """
    filler = {"原因", "怎么办", "为什么", "请问", "求助", "经常", "老是", "什么", "如何", "怎么"}
    primary: List[str] = []
    secondary: List[str] = []

    def _push(bucket: List[str], raw_s: str) -> None:
        s = raw_s.replace("纽扣电池", "扣式电池")
        if "扣电" in s and "扣式电池" not in s and not any(k in s for k in ("锂", "极片", "隔膜", "组装", "手套箱", "半电池", "短路", "电压")):
            s = s.replace("扣电", "扣式电池")
        s_clean = re.sub(r"\s+", " ", s).strip()
        if for_xhs and s_clean and not any(
            k in s_clean.lower() for k in ("电池", "扣电", "手套箱", "锂", "电化学", "极片", "隔膜", "浆料", "lfp", "ncm", "eis", "sei")
        ):
            s_clean = f"锂电池 {s_clean}"
        if s_clean and s_clean not in primary and s_clean not in secondary:
            bucket.append(s_clean)

    for q in queries:
        words = [w for w in q.split() if w and w not in filler]
        if len(words) >= 2:
            _push(primary, " ".join(words[:2]))
        if words:
            _push(primary, " ".join(words[:3]))
        _push(secondary, q)

    return (primary + secondary)[:5]


def _extract_xhs_note_from_state_and_dom(
    nid: str,
    nt: Dict[str, str],
    forum: Dict[str, Any],
    detail_html: str,
    feed_notes_by_id: Dict[str, Dict[str, Any]],
    comments_by_note_id: Dict[str, List[Dict[str, Any]]],
    query_plan: Optional[Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    detail_soup = BeautifulSoup(detail_html, "lxml")
    nc_json = feed_notes_by_id.get(nid) or {}

    title = (
        nc_json.get("title")
        or (clean_text(detail_soup.select_one("#noteContainer #detail-title, #detail-title").get_text()) if detail_soup.select_one("#noteContainer #detail-title, #detail-title") else "")
        or nt["title"]
        or "小红书科研笔记"
    )
    if not is_candidate_title_promising(title, query_plan):
        return None

    author = (
        (nc_json.get("user") or {}).get("nickname")
        or (clean_text(detail_soup.select_one("#noteContainer .author-wrapper .username, .author-wrapper .username").get_text()) if detail_soup.select_one("#noteContainer .author-wrapper .username, .author-wrapper .username") else "")
        or nt["author"]
    )
    desc_el = detail_soup.select_one("#noteContainer #detail-desc, #detail-desc, .note-content .desc")
    desc = nc_json.get("desc") or (clean_text(desc_el.get_text("\n")) if desc_el else "")
    likes = ((nc_json.get("interact_info") or {}).get("liked_count")) or ""

    replies: List[Dict[str, Any]] = []
    body_text = clean_text(desc)
    body_no_tags = re.sub(r"#\S+", "", body_text).strip()
    if is_meaningful_reply(body_no_tags, min_len=14):
        replies.append(
            {
                "floor_number": 1,
                "floor_label": "笔记正文",
                "author": author,
                "content": body_text[:3000],
                "votes": f"赞 {likes}" if likes else "",
                "direct_url": nt["url"],
            }
        )

    raw_comms = comments_by_note_id.get(nid) or []
    comm_texts_added = set()

    if raw_comms:
        for c_item in raw_comms:
            c_user = ((c_item.get("user_info") or {}).get("nickname")) or "网友"
            c_body = clean_text(c_item.get("content") or "")
            c_likes = c_item.get("like_count") or ""
            sub_lines = []
            for sub in c_item.get("sub_comments") or []:
                s_user = ((sub.get("user_info") or {}).get("nickname")) or "回复"
                s_body = clean_text(sub.get("content") or "")
                if s_body and len(s_body) >= 3:
                    sub_lines.append(f"  ↳ @{s_user}：{s_body}")

            combined = f"@{c_user}：{c_body}"
            if sub_lines:
                combined += "\n" + "\n".join(sub_lines[:5])

            if (is_meaningful_reply(c_body, min_len=6) or (sub_lines and len(combined) >= 18)) and combined[:40] not in comm_texts_added:
                comm_texts_added.add(combined[:40])
                replies.append(
                    {
                        "floor_number": len(replies) + 1,
                        "floor_label": f"评论区交流 #{len(comm_texts_added)}",
                        "author": c_user,
                        "content": combined[:2200],
                        "votes": f"赞 {c_likes}" if str(c_likes) not in ("", "0") else "",
                        "direct_url": nt["url"],
                    }
                )
            if len(comm_texts_added) >= 6:
                break
    else:
        for p_comm in detail_soup.select("#noteContainer .parent-comment, #noteContainer .comment-item, .parent-comment, .comment-item"):
            c_text_el = p_comm.select_one(".content, .note-text")
            if not c_text_el:
                continue
            c_body = clean_text(c_text_el.get_text("\n"))
            if not is_meaningful_reply(c_body, min_len=6):
                continue
            c_auth_el = p_comm.select_one(".author .name, .name")
            c_auth = clean_text(c_auth_el.get_text()) if c_auth_el else ""
            if c_body[:40] in comm_texts_added:
                continue
            comm_texts_added.add(c_body[:40])
            replies.append(
                {
                    "floor_number": len(replies) + 1,
                    "floor_label": f"评论区交流 #{len(comm_texts_added)}",
                    "author": c_auth,
                    "content": (f"@{c_auth}：{c_body}" if c_auth else c_body)[:2000],
                    "votes": "",
                    "direct_url": nt["url"],
                }
            )
            if len(comm_texts_added) >= 6:
                break

    if not replies:
        return None

    return {
        "_nid": nid,
        "forum_id": forum["id"],
        "forum_name": forum["name"],
        "title": title,
        "url": nt["url"],
        "author": author,
        "question_content": body_text[:450] if (body_text and replies[0].get("floor_label") != "笔记正文") else "",
        "replies": replies,
    }


def collect_xiaohongshu_forum(
    context,
    forum: Dict[str, Any],
    queries: List[str],
    max_notes: int = 10,
    query_plan: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """
    Opens Xiaohongshu search results and clicks cards IN-PLACE inside the search page modal
    (`#noteContainer`) so Xiaohongshu's signed `/feed` + `/comment/page` XHRs succeed on every
    single note consecutively without losing session context!
    """
    collected: List[Dict[str, Any]] = []
    warnings: List[str] = []
    page = context.new_page()

    feed_notes_by_id: Dict[str, Dict[str, Any]] = {}
    comments_by_note_id: Dict[str, List[Dict[str, Any]]] = {}
    search_items_meta: List[Dict[str, Any]] = []

    def _on_xhs_response(resp) -> None:
        u = resp.url
        try:
            if "/api/sns/web/v1/search/notes" in u and resp.status == 200:
                body = resp.json()
                for it in (body.get("data") or {}).get("items") or []:
                    nid = it.get("id")
                    nc = it.get("note_card") or {}
                    tok = it.get("xsec_token") or ""
                    if nid and nc and tok and re.fullmatch(r"[0-9a-fA-F]{24}", str(nid)):
                        search_items_meta.append(
                            {
                                "id": str(nid),
                                "xsec_token": tok,
                                "title": nc.get("display_title") or "",
                                "author": (nc.get("user") or {}).get("nickname") or "",
                            }
                        )
            elif "/api/sns/web/v1/feed" in u and resp.status == 200:
                body = resp.json()
                for it in (body.get("data") or {}).get("items") or []:
                    nid = it.get("id")
                    nc = it.get("note_card") or {}
                    if nid and nc:
                        feed_notes_by_id[str(nid)] = nc
            elif ("/api/sns/web/v2/comment/page" in u or "/api/sns/web/v1/comment/page" in u) and resp.status == 200:
                parsed_q = parse_qs(urlparse(u).query)
                nid_list = parsed_q.get("note_id") or []
                body = resp.json()
                comms = (body.get("data") or {}).get("comments") or []
                if nid_list and comms:
                    nid = str(nid_list[0])
                    comments_by_note_id.setdefault(nid, []).extend(comms)
        except Exception:
            pass

    page.on("response", _on_xhs_response)
    xhs_queries = _build_academic_query_variants(queries, for_xhs=True)

    try:
        for q in xhs_queries[:3]:
            if len(collected) >= max_notes:
                break
            search_items_meta.clear()
            s_url = f"https://www.xiaohongshu.com/search_result?keyword={quote(q)}&source=web_search_result_notes"
            page.goto(s_url, wait_until="domcontentloaded", timeout=18000)
            try:
                page.wait_for_selector("section.note-item a[href*='xsec_token'], section.note-item a.cover", timeout=7500)
            except Exception:
                page.wait_for_timeout(1800)
            page.wait_for_timeout(700)

            gate = detect_access_gate(page.content(), page.title(), page.url)
            if gate:
                warnings.append(f"【{forum['name']}】{gate}")
                break

            seen_nids = {c.get("_nid") for c in collected}

            # Multi-batch waterfall loop: click visible cards right inside search page, then scroll for more!
            max_batches = min(5, max(2, (max_notes - len(collected) + 4) // 4))
            deferred_direct_notes: List[Dict[str, str]] = []

            for batch_idx in range(max_batches):
                if len(collected) >= max_notes:
                    break

                soup = BeautifulSoup(page.content(), "lxml")
                batch_targets: List[Dict[str, str]] = []

                for sec in soup.select("section.note-item"):
                    a_cov = sec.select_one("a[href*='xsec_token']") or sec.select_one("a.cover[href]")
                    if not a_cov:
                        continue
                    href = a_cov.get("href") or ""
                    m_id = re.search(r"/(?:search_result|explore)/([0-9a-fA-F]{24})", href)
                    if not m_id:
                        continue
                    nid = m_id.group(1)
                    if nid in seen_nids:
                        continue
                    qs = parse_qs(urlparse(href).query)
                    tok = (qs.get("xsec_token") or [""])[0]
                    if not tok:
                        sm_match = next((x for x in search_items_meta if x["id"] == nid), None)
                        tok = sm_match["xsec_token"] if sm_match else ""
                    if not tok:
                        continue
                    title_el = sec.select_one(".title span, a.title")
                    cand_title = clean_text(title_el.get_text()) if title_el else ""
                    if not is_candidate_title_promising(cand_title, query_plan):
                        seen_nids.add(nid)
                        continue
                    seen_nids.add(nid)
                    author_el = sec.select_one(".author .name, .name")
                    direct_explore = f"https://www.xiaohongshu.com/explore/{nid}?xsec_token={quote(tok)}&xsec_source=pc_search"
                    batch_targets.append(
                        {
                            "id": nid,
                            "url": direct_explore,
                            "title": cand_title,
                            "author": clean_text(author_el.get_text()) if author_el else "",
                        }
                    )

                for nt in batch_targets:
                    if len(collected) >= max_notes:
                        break
                    nid = nt["id"]
                    clicked_ok = False
                    try:
                        # CRITICAL: match ONLY visible `a.cover` (never the hidden SEO `<a href='/explore/...'>`!)
                        card_loc = page.locator(f"section.note-item a.cover[href*='{nid}']").first
                        if card_loc.count() > 0:
                            card_loc.scroll_into_view_if_needed(timeout=2000)
                            card_loc.click(timeout=2500)
                            try:
                                page.wait_for_selector(
                                    "#noteContainer #detail-desc, #noteContainer .comments-container",
                                    timeout=4000,
                                )
                            except Exception:
                                page.wait_for_timeout(800)

                            page.wait_for_timeout(600)
                            try:
                                page.evaluate(
                                    """() => {
                                        const sc = document.querySelector('#noteContainer .note-scroller, .note-scroller');
                                        if (sc) sc.scrollTop = 450;
                                    }"""
                                )
                                page.wait_for_timeout(450)
                            except Exception:
                                pass

                            item = _extract_xhs_note_from_state_and_dom(
                                nid, nt, forum, page.content(), feed_notes_by_id, comments_by_note_id, query_plan
                            )
                            if item:
                                collected.append(item)
                                clicked_ok = True

                            try:
                                close_btn = page.locator(".close-circle, .note-detail-mask .close-box").first
                                if close_btn.count() > 0 and close_btn.is_visible():
                                    close_btn.click(timeout=1500)
                                else:
                                    page.keyboard.press("Escape")
                                page.wait_for_timeout(250)
                            except Exception:
                                pass
                    except Exception:
                        try:
                            page.keyboard.press("Escape")
                        except Exception:
                            pass

                    if not clicked_ok:
                        deferred_direct_notes.append(nt)

                if len(collected) >= max_notes:
                    break

                # Scroll down waterfall to load next batch of cards
                try:
                    page.mouse.wheel(0, 1450)
                    page.wait_for_timeout(850)
                except Exception:
                    break

            # Also include any XHR search items that weren't in visible DOM yet
            for sm in search_items_meta:
                if len(deferred_direct_notes) >= max_notes:
                    break
                nid = sm["id"]
                tok = sm.get("xsec_token") or ""
                cand_title = clean_text(sm.get("title") or "")
                if not tok or nid in seen_nids or not is_candidate_title_promising(cand_title, query_plan):
                    continue
                seen_nids.add(nid)
                deferred_direct_notes.append(
                    {
                        "id": nid,
                        "url": f"https://www.xiaohongshu.com/explore/{nid}?xsec_token={quote(tok)}&xsec_source=pc_search",
                        "title": cand_title,
                        "author": sm.get("author") or "",
                    }
                )

            # Fallback direct navigation ONLY if modal clicks didn't reach `max_notes`
            for nt in deferred_direct_notes:
                if len(collected) >= max_notes:
                    break
                nid = nt["id"]
                try:
                    page.goto(nt["url"], wait_until="domcontentloaded", timeout=14000)
                    try:
                        page.wait_for_selector("#detail-desc, .comments-container", timeout=4000)
                    except Exception:
                        pass
                    page.wait_for_timeout(700)
                    item = _extract_xhs_note_from_state_and_dom(
                        nid, nt, forum, page.content(), feed_notes_by_id, comments_by_note_id, query_plan
                    )
                    if item:
                        collected.append(item)
                except Exception:
                    continue
    except Exception as exc:
        warnings.append(f"【{forum['name']}】检索提示: {exc}")
    finally:
        try:
            page.close()
        except Exception:
            pass

    return collected, warnings


# ---------------------------------------------------------------------------
# Specialized & Universal Forum Thread / Floor Parsers
# ---------------------------------------------------------------------------


def parse_muchong_or_discuz(html: str, url: str) -> Tuple[str, str, str, List[Dict[str, Any]]]:
    soup = BeautifulSoup(html, "lxml")
    title_el = (
        soup.select_one("#thread_subject")
        or soup.select_one("h1.ts, h1")
        or soup.find("title")
    )
    title = clean_text(title_el.get_text()) if title_el else url
    title = re.sub(r"\s+", " ", title)
    title = re.sub(r"\s*已有\s*\d+\s*人参与.*$", "", title)
    title = re.sub(r"[-_—]\s*(小木虫|计算化学公社|科学网|电化学|木虫).*$", "", title).strip()

    question_content = ""
    op_author = ""
    replies: List[Dict[str, Any]] = []
    seen_sigs = set()

    # Check non-overlapping floor container selectors in priority order to avoid nested duplicates
    post_blocks = []
    for sel in (
        "tbody[id^='pid']",
        "div[id^='post_']",
        "table.plhin",
        "div.plc_post, div.pls_post",
        "div.forum_Mix, .reply_list li",
        "td.line_content, .t_fsz, .postmessage, .pcb",
    ):
        found = soup.select(sel)
        if found:
            post_blocks = found
            break

    for idx, block in enumerate(post_blocks, start=1):
        body_el = (
            block.select_one("td[id^='postmessage_']")
            or block.select_one("td.line_content")
            or block.select_one(".t_f")
            or block.select_one(".t_fsz")
            or block.select_one(".reply_content, .pcb")
            or block
        )
        for noise in body_el.select("script, style, .jammer, span[style*='display:none'], .a_pr, .pstatus, blockquote"):
            noise.decompose()

        text = clean_text(body_el.get_text("\n"))
        sig = re.sub(r"\s+", "", text)[:85]
        if not sig or sig in seen_sigs:
            continue
        seen_sigs.add(sig)

        author_el = block.select_one(".authi a.xw1, .pls .authi a, .username, a[href*='uid=']")
        author = clean_text(author_el.get_text()) if author_el else ""

        floor_el = block.select_one("a[id^='postnum'] em, .pi strong a, .floor")
        floor_label = clean_text(floor_el.get_text()) if floor_el else f"{idx}楼"
        if floor_label.isdigit():
            floor_label = f"{floor_label}楼"

        pid_attr = block.get("id") or ""
        direct_url = f"{url.split('#')[0]}#{pid_attr}" if pid_attr else url

        if idx == 1 and not question_content:
            question_content = text[:2000]
            op_author = author
            continue

        if is_meaningful_reply(text, min_len=8):
            replies.append(
                {
                    "floor_number": len(replies) + 2,
                    "floor_label": floor_label if floor_label != "1楼" else f"{len(replies) + 2}楼",
                    "author": author,
                    "content": text[:3000],
                    "votes": "应助回帖" if "最佳" in block.get_text()[:80] else "",
                    "direct_url": direct_url,
                }
            )

    if not replies and question_content and is_meaningful_reply(question_content, min_len=10):
        replies.append(
            {
                "floor_number": 1,
                "floor_label": "主帖经验整理",
                "author": op_author,
                "content": question_content,
                "votes": "",
                "direct_url": url,
            }
        )

    return title, op_author, question_content, replies


def parse_zhihu(html: str, url: str) -> Tuple[str, str, str, List[Dict[str, Any]]]:
    soup = BeautifulSoup(html, "lxml")
    title_el = (
        soup.select_one("h1.QuestionHeader-title")
        or soup.select_one("h1.Post-Title")
        or soup.select_one("h1")
        or soup.find("title")
    )
    title = clean_text(title_el.get_text()) if title_el else url
    title = re.sub(r"\s*-\s*知乎.*$", "", title).strip()

    desc_el = soup.select_one(".QuestionRichText")
    question_content = clean_text(desc_el.get_text("\n"))[:2000] if desc_el else ""

    replies: List[Dict[str, Any]] = []
    seen_sigs = set()
    # Select non-nested AnswerItem first (avoids matching both outer `.List-item` and inner `.AnswerItem`!)
    answer_items = soup.select(".ContentItem.AnswerItem, .AnswerCard")
    if not answer_items:
        answer_items = soup.select(".List-item")

    for item in answer_items:
        rich = item.select_one(".RichContent-inner, .RichText")
        if not rich:
            continue
        text = clean_text(rich.get_text("\n"))
        if not is_meaningful_reply(text, min_len=20):
            continue
        sig = re.sub(r"\s+", "", text)[:90]
        if sig in seen_sigs:
            continue
        seen_sigs.add(sig)

        author_el = item.select_one(".AuthorInfo-name") or item.select_one("meta[itemprop='name']")
        author = ""
        if author_el:
            author = author_el.get("content") or clean_text(author_el.get_text())

        vote_btn = item.select_one(".VoteButton--up")
        votes = clean_text(vote_btn.get_text()) if vote_btn else ""

        ans_meta = item.select_one("meta[itemprop='url']")
        direct_url = ans_meta.get("content") if (ans_meta and ans_meta.get("content")) else url
        if direct_url.startswith("//"):
            direct_url = "https:" + direct_url

        replies.append(
            {
                "floor_number": len(replies) + 1,
                "floor_label": f"回答 #{len(replies) + 1}",
                "author": author,
                "content": text[:3600],
                "votes": votes,
                "direct_url": direct_url,
            }
        )
        if len(replies) >= 5:
            break

    # Zhuanlan full article extraction
    if not replies:
        post_rich = soup.select_one(".Post-RichTextContainer, .RichText.ztext")
        if post_rich:
            p_text = clean_text(post_rich.get_text("\n"))
            if is_meaningful_reply(p_text, min_len=25):
                author_el = soup.select_one(".AuthorInfo-name, .UserLink-link")
                author = clean_text(author_el.get_text()) if author_el else ""
                replies.append(
                    {
                        "floor_number": 1,
                        "floor_label": "专栏全文",
                        "author": author,
                        "content": p_text[:4000],
                        "votes": "",
                        "direct_url": url,
                    }
                )

    return title, "", question_content, replies


def parse_generic_forum_html(html: str, url: str) -> Tuple[str, str, str, List[Dict[str, Any]]]:
    soup = BeautifulSoup(html, "lxml")
    for tag in soup.select("script, style, nav, header, footer, aside, .sidebar, .ads, .advertisement"):
        tag.decompose()

    title_el = soup.select_one("h1") or soup.find("title")
    title = clean_text(title_el.get_text()) if title_el else url

    candidate_selectors = [
        "article.message",
        "div.topic-post",
        "div[id^='post-']",
        "div[id^='post_']",
        "li[id^='post-']",
        ".post-container",
        ".reply-item",
        ".comment-item",
        ".comment-body",
        "article",
    ]

    blocks = []
    for sel in candidate_selectors:
        found = soup.select(sel)
        if len(found) >= 2:
            blocks = found
            break

    question_content = ""
    op_author = ""
    replies: List[Dict[str, Any]] = []

    if blocks:
        for idx, blk in enumerate(blocks, start=1):
            text = clean_text(blk.get_text("\n"))
            if not text:
                continue
            author_el = blk.select_one(".username, .author, [rel='author'], .user-name")
            author = clean_text(author_el.get_text()) if author_el else ""
            blk_id = blk.get("id") or ""
            direct_url = f"{url.split('#')[0]}#{blk_id}" if blk_id else url

            if idx == 1:
                question_content = text[:2000]
                op_author = author
                continue

            if is_meaningful_reply(text):
                replies.append(
                    {
                        "floor_number": len(replies) + 1,
                        "floor_label": f"回帖 #{len(replies) + 1}",
                        "author": author,
                        "content": text[:3000],
                        "votes": "",
                        "direct_url": direct_url,
                    }
                )
    else:
        main_el = soup.select_one("main, #content, .content, .main-content, body")
        body_text = clean_text(main_el.get_text("\n")) if main_el else ""
        if is_meaningful_reply(body_text):
            replies.append(
                {
                    "floor_number": 1,
                    "floor_label": "正文摘录",
                    "author": "",
                    "content": body_text[:3500],
                    "votes": "",
                    "direct_url": url,
                }
            )

    return title, op_author, question_content, replies


def parse_forum_page(html: str, url: str) -> Tuple[str, str, str, List[Dict[str, Any]]]:
    domain = urlparse(url).netloc.lower()
    if "muchong.com" in domain or "keinsci.com" in domain or "discuz" in html[:5000].lower():
        return parse_muchong_or_discuz(html, url)
    if "zhihu.com" in domain:
        return parse_zhihu(html, url)
    return parse_generic_forum_html(html, url)


# ---------------------------------------------------------------------------
# Reddit Extractor with Chrome TLS Impersonation (Fixes HTTP 403!)
# ---------------------------------------------------------------------------


def fetch_reddit_thread_json(thread_url: str, session: cffi_requests.Session) -> Optional[Dict[str, Any]]:
    clean = thread_url.split("?")[0].rstrip("/")
    json_url = clean + ".json?limit=20&sort=top"
    resp = session.get(json_url, timeout=7)
    if resp.status_code != 200:
        return None
    data = resp.json()
    if not isinstance(data, list) or len(data) < 2:
        return None

    post_data = data[0]["data"]["children"][0]["data"]
    title = post_data.get("title") or clean
    op_author = post_data.get("author") or ""
    question_content = clean_text(post_data.get("selftext") or "")[:2500]
    permalink_base = "https://www.reddit.com" + (post_data.get("permalink") or "")

    replies: List[Dict[str, Any]] = []
    comments = data[1]["data"].get("children", [])
    for c in comments:
        if c.get("kind") != "t1":
            continue
        cd = c.get("data", {})
        body = clean_text(cd.get("body") or "")
        if body in ("[deleted]", "[removed]") or not is_meaningful_reply(body):
            continue
        author = cd.get("author") or ""
        if author.lower() == "automoderator":
            continue
        score = cd.get("score", 0)
        c_permalink = "https://www.reddit.com" + cd.get("permalink", "") if cd.get("permalink") else permalink_base
        replies.append(
            {
                "floor_number": len(replies) + 1,
                "floor_label": f"Comment #{len(replies) + 1}",
                "author": f"u/{author}" if author else "",
                "content": body[:3000],
                "votes": f"↑ {score}" if score else "",
                "direct_url": c_permalink,
            }
        )
        if len(replies) >= 5:
            break

    return {
        "title": title,
        "url": permalink_base or thread_url,
        "author": f"u/{op_author}" if op_author else "",
        "question_content": question_content,
        "replies": replies,
    }


def search_reddit_forum(
    forum: Dict[str, Any],
    queries: Union[str, List[str]],
    max_threads: int = 8,
    query_plan: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    """
    Over-fetches Reddit practitioner discussions across multiple tailored English queries
    so downstream AI & heuristic screening can pick the highest-quality matching threads.
    """
    collected: List[Dict[str, Any]] = []
    seen_urls: set = set()
    pool_target = max(8, int(max_threads or 8))
    fetch_limit = min(100, max(30, pool_target * 2))
    tmpl = forum.get("search_url_template") or "https://www.reddit.com/r/batteries/search.json?q={query}&restrict_sr=on&sort=relevance"

    raw_list = [queries] if isinstance(queries, str) else list(queries or [])
    q_candidates: List[str] = []
    for rq in raw_list:
        en_words = [w for w in rq.split() if len(w) >= 2]
        if len(en_words) > 4:
            s4 = " ".join(en_words[:4])
            if s4 not in q_candidates:
                q_candidates.append(s4)
        if rq.strip() and rq.strip() not in q_candidates:
            q_candidates.append(rq.strip())
        if len(en_words) >= 3:
            s3 = " ".join(en_words[:3])
            if s3 not in q_candidates:
                q_candidates.append(s3)
        if len(en_words) >= 2:
            s2 = " ".join(en_words[:2])
            if s2 not in q_candidates:
                q_candidates.append(s2)

    last_status_note: Optional[str] = None
    try:
        with cffi_requests.Session(impersonate="chrome") as session:
            for q_try in q_candidates[:4]:
                if len(collected) >= pool_target:
                    break
                search_url = tmpl.replace("{query}", quote_plus(q_try))
                if "limit=" not in search_url:
                    search_url += ("&" if "?" in search_url else "?") + f"limit={fetch_limit}"

                resp = session.get(search_url, timeout=8)
                if resp.status_code != 200:
                    last_status_note = f"HTTP {resp.status_code}"
                    continue

                payload = resp.json()
                children = payload.get("data", {}).get("children", [])
                for child in children[: (pool_target - len(collected)) + 5]:
                    cd = child.get("data", {})
                    cand_title = cd.get("title") or ""
                    if not is_candidate_title_promising(cand_title, query_plan):
                        continue
                    permalink = cd.get("permalink")
                    if not permalink:
                        continue
                    full_url = "https://www.reddit.com" + permalink
                    if full_url in seen_urls:
                        continue
                    seen_urls.add(full_url)
                    parsed = fetch_reddit_thread_json(full_url, session)
                    if parsed and (parsed.get("replies") or is_meaningful_reply(parsed.get("question_content") or "", min_len=30)):
                        if not parsed.get("replies"):
                            parsed["replies"] = [
                                {
                                    "floor_number": 1,
                                    "floor_label": "OP Post",
                                    "author": parsed.get("author") or "",
                                    "content": parsed["question_content"],
                                    "votes": "",
                                    "direct_url": parsed["url"],
                                }
                            ]
                        parsed["forum_id"] = forum.get("id")
                        parsed["forum_name"] = forum.get("name") or "Reddit"
                        collected.append(parsed)
                    if len(collected) >= pool_target:
                        break

        if not collected:
            return [], last_status_note or "该版块未命中与当前问题相关的英文讨论帖"
        return collected, None
    except Exception as exc:
        return collected, f"网络请求受限 ({exc})"


# ---------------------------------------------------------------------------
# Multi-Engine Discovery (Chrome TLS `curl_cffi` + Anti-Headless Playwright)
# ---------------------------------------------------------------------------


def _is_likely_thread_link(href: str, base_domain: str) -> bool:
    if not href or href.startswith(("javascript:", "mailto:", "#")):
        return False
    parsed = urlparse(href)
    host = parsed.netloc.lower()
    if base_domain not in host:
        return False
    path = parsed.path.lower()
    full_pq = path + ("?" + parsed.query if parsed.query else "")

    if "xiaohongshu.com" in host:
        return bool(re.search(r"/(?:explore|search_result|discovery/item)/[0-9a-fA-F]{24}", path))
    if "muchong.com" in host:
        if any(bad in path for bad in ("/f-", "/bbs/index", "/bbs/search")):
            return False
        return bool(re.search(r"(/t-\d+|viewthread\.php\?.*tid=\d+|/html/\d+/[\d_]+\.html)", full_pq))
    if "zhihu.com" in host:
        return "/question/" in path or "zhuanlan.zhihu.com" in host or "/p/" in path
    if "keinsci.com" in host:
        return "thread-" in path or "viewthread.php" in full_pq
    if "reddit.com" in host:
        return "/comments/" in path

    bad_parts = ("/login", "/signin", "/register", "/signup", "/member", "/people/", "/org/", "/tag/", "/topic/")
    if any(bp in path for bp in bad_parts):
        return False
    return len(path.strip("/")) > 4


def _auto_infer_search_template(base_url: str) -> str:
    domain = urlparse(base_url).netloc.lower()
    if "zhihu.com" in domain:
        return "https://www.zhihu.com/search?type=content&q={query}"
    if "researchgate.net" in domain:
        return "https://www.researchgate.net/search/question?q={query}"
    return ""


def _quick_snippet_score(title: str, snippet: str, query_plan: Optional[Dict[str, Any]]) -> float:
    """Fast pre-ranking of search result cards BEFORE opening inner pages."""
    if not is_candidate_title_promising(title, query_plan):
        return -100.0
    combined = f"{title} {snippet}".lower()
    t_low = (title or "").lower()
    sc = 0.0
    if query_plan:
        for s in query_plan.get("subject_anchors") or []:
            sl = s.lower()
            if sl in t_low:
                sc += 18.0
            elif sl in combined:
                sc += 8.0
        for tp in query_plan.get("topic_anchors") or []:
            tl = tp.lower()
            if tl in t_low:
                sc += 18.0
            elif tl in combined:
                sc += 8.0
    sc += min(18.0, sum(3.5 for m in LAB_BATTERY_POSITIVE_MARKERS if m in combined))
    return sc


def _build_domain_search_expressions(domain: str, queries: List[str]) -> List[str]:
    """
    Defeats search-engine `site:` anti-scraper blocks by pairing natural site-name queries
    (e.g. '小木虫 扣式电池 短路') FIRST alongside `site:muchong.com` queries!
    """
    site_alias_map = {
        "muchong.com": "小木虫",
        "keinsci.com": "计算化学公社",
        "sciencenet.cn": "科学网",
        "zhihu.com": "知乎",
    }
    alias = next((v for k, v in site_alias_map.items() if k in domain), "")
    exprs: List[str] = []
    for q in queries[:3]:
        if alias:
            nat = f"{alias} {q}"
            if nat not in exprs:
                exprs.append(nat)
        st = f"site:{domain} {q}"
        if st not in exprs:
            exprs.append(st)
    return exprs


def _resolve_sogou_link(sess: cffi_requests.Session, href: str) -> str:
    if not href:
        return ""
    if href.startswith(("http://", "https://")) and "sogou.com" not in href:
        return href
    full_sg = urljoin("https://www.sogou.com", href)
    try:
        r = sess.get(full_sg, timeout=4, allow_redirects=True)
        if "sogou.com" not in r.url:
            return r.url
        m = re.search(r'(?:replace|href)\s*\(?\s*["\'](https?://[^"\']+)["\']', r.text)
        if m:
            return m.group(1)
    except Exception:
        pass
    return ""


def _discover_urls_via_cffi(
    domain: str,
    queries: List[str],
    max_links: int = 14,
    query_plan: Optional[Dict[str, Any]] = None,
) -> List[str]:
    """
    Discovers forum thread URLs across FOUR mainland-accessible search engines (360 Search,
    Sogou, Baidu Mobile, and cookie-warmed Bing CN) using both natural site-name queries
    ('小木虫 ...') and `site:` queries so Muchong & custom forums reliably find high-recall hits!
    """
    scored_links: Dict[str, float] = {}
    search_exprs = _build_domain_search_expressions(domain, queries)
    req_headers = {"Accept-Language": "zh-CN,zh;q=0.9"}

    site_alias_map = {
        "muchong.com": "小木虫",
        "keinsci.com": "计算化学公社",
        "sciencenet.cn": "科学网",
        "zhihu.com": "知乎",
    }
    alias = next((v for k, v in site_alias_map.items() if k in domain), "")

    try:
        with cffi_requests.Session(impersonate="chrome") as sess:
            # Warm Bing session cookie once so `cn.bing.com` serves organic SERPs cleanly
            try:
                sess.get("https://cn.bing.com/", headers=req_headers, timeout=4)
            except Exception:
                pass

            for s_expr in search_exprs[:4]:
                if len(scored_links) >= max_links:
                    break

                # 1) Sogou Search (`www.sogou.com/web` — fastest & richest indexing of Muchong / Zhihu / Discuz!)
                try:
                    r_sg = sess.get(
                        f"https://www.sogou.com/web?query={quote_plus(s_expr)}",
                        headers=req_headers,
                        timeout=6,
                    )
                    if r_sg.status_code == 200:
                        soup = BeautifulSoup(r_sg.text, "lxml")
                        sogou_resolves = 0
                        for blk in soup.select("div.vrwrap, div.rb"):
                            a = blk.select_one("h3 a[href]")
                            if not a:
                                continue
                            blk_txt = clean_text(blk.get_text())
                            if domain not in blk_txt.lower() and (not alias or alias not in blk_txt):
                                continue
                            cand_t = clean_text(a.get_text())
                            q_sc = _quick_snippet_score(cand_t, blk_txt[:220], query_plan)
                            if q_sc < 0:
                                continue
                            raw_h = a.get("href") or ""
                            resolved = _resolve_sogou_link(sess, raw_h) if sogou_resolves < 10 else ""
                            sogou_resolves += 1
                            real_u = normalize_canonical_thread_url(resolved)
                            if _is_likely_thread_link(real_u, domain):
                                scored_links[real_u] = max(scored_links.get(real_u, -99.0), q_sc)
                            if len(scored_links) >= max_links:
                                break
                except Exception:
                    pass

                if len(scored_links) >= max_links:
                    break

                # 2) Bing CN (`cn.bing.com/search`)
                try:
                    r_bing = sess.get(
                        f"https://cn.bing.com/search?q={quote_plus(s_expr)}",
                        headers=req_headers,
                        timeout=6,
                    )
                    if r_bing.status_code == 200:
                        soup = BeautifulSoup(r_bing.text, "lxml")
                        for li in soup.select("li.b_algo"):
                            a = li.select_one("h2 a[href]")
                            if not a:
                                continue
                            cand_t = clean_text(a.get_text())
                            snip_el = li.select_one(".b_caption p")
                            cand_s = clean_text(snip_el.get_text()) if snip_el else ""
                            q_sc = _quick_snippet_score(cand_t, cand_s, query_plan)
                            if q_sc < 0:
                                continue
                            raw_h = urljoin("https://cn.bing.com", a.get("href") or "")
                            real_u = normalize_canonical_thread_url(decode_search_redirect_url(raw_h))
                            if _is_likely_thread_link(real_u, domain):
                                scored_links[real_u] = max(scored_links.get(real_u, -99.0), q_sc)
                except Exception:
                    pass

                if len(scored_links) >= max_links:
                    break

                # 4) Baidu Mobile (`m.baidu.com` — exposes raw `mu` target URL inside `data-log`!)
                try:
                    r_mbd = sess.get(
                        f"https://m.baidu.com/s?word={quote(s_expr)}",
                        headers={
                            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
                            "Accept-Language": "zh-CN,zh;q=0.9",
                        },
                        timeout=6,
                    )
                    if r_mbd.status_code == 200 and "wappass" not in r_mbd.url:
                        soup = BeautifulSoup(r_mbd.text, "lxml")
                        for res_el in soup.select("div.c-result[data-log]"):
                            dlog = res_el.get("data-log") or ""
                            m_mu = re.search(r"['\"]mu['\"]\s*:\s*['\"](https?://[^'\"]+)['\"]", dlog)
                            if not m_mu:
                                continue
                            real_u = normalize_canonical_thread_url(m_mu.group(1))
                            if not _is_likely_thread_link(real_u, domain):
                                continue
                            h3 = res_el.select_one("h3, .c-title")
                            cand_t = clean_text(h3.get_text()) if h3 else ""
                            q_sc = _quick_snippet_score(cand_t, clean_text(res_el.get_text())[:200], query_plan)
                            if q_sc >= 0:
                                scored_links[real_u] = max(scored_links.get(real_u, -99.0), q_sc)
                except Exception:
                    pass
    except Exception:
        pass

    ranked = sorted(scored_links.items(), key=lambda kv: kv[1], reverse=True)
    return [u for u, _ in ranked[:max_links]]


def _discover_urls_multi_engine(
    page,
    domain: str,
    queries: List[str],
    max_links: int = 12,
    query_plan: Optional[Dict[str, Any]] = None,
) -> List[str]:
    """
    Combines fast `curl_cffi` 4-engine search with Playwright browser fallback on 360 Search
    and Bing CN using natural site-name expressions ('小木虫 ...') + `site:` expressions!
    """
    expanded_qs = _build_academic_query_variants(queries, for_xhs=False)
    links = _discover_urls_via_cffi(domain, expanded_qs, max_links=max_links, query_plan=query_plan)
    if len(links) >= max_links:
        return links

    search_exprs = _build_domain_search_expressions(domain, expanded_qs)
    for s_expr in search_exprs[:4]:
        if len(links) >= max_links:
            break
        # Browser 1: 360 Search (`so.com`)
        try:
            page.goto(f"https://www.so.com/s?q={quote_plus(s_expr)}", wait_until="domcontentloaded", timeout=9000)
            try:
                page.wait_for_selector("li.res-list h3 a", timeout=2500)
            except Exception:
                pass
            soup = BeautifulSoup(page.content(), "lxml")
            for li in soup.select("li.res-list"):
                a = li.select_one("h3 a")
                if not a or not is_candidate_title_promising(clean_text(a.get_text()), query_plan):
                    continue
                real_u = normalize_canonical_thread_url(
                    decode_search_redirect_url(a.get("href") or "", a.get("data-mdurl") or "")
                )
                if _is_likely_thread_link(real_u, domain) and real_u not in links:
                    links.append(real_u)
                if len(links) >= max_links:
                    break
        except Exception:
            pass

        if len(links) >= max_links:
            break

        # Browser 2: Bing CN (`cn.bing.com`)
        try:
            page.goto(f"https://cn.bing.com/search?q={quote_plus(s_expr)}", wait_until="domcontentloaded", timeout=9500)
            try:
                page.wait_for_selector("li.b_algo h2 a", timeout=2500)
            except Exception:
                pass
            soup = BeautifulSoup(page.content(), "lxml")
            for li in soup.select("li.b_algo"):
                a = li.select_one("h2 a[href]")
                if not a or not is_candidate_title_promising(clean_text(a.get_text()), query_plan):
                    continue
                raw_h = urljoin("https://cn.bing.com", a.get("href") or "")
                real_href = normalize_canonical_thread_url(decode_search_redirect_url(raw_h))
                if _is_likely_thread_link(real_href, domain) and real_href not in links:
                    links.append(real_href)
                if len(links) >= max_links:
                    break
        except Exception:
            continue

    return links


def _try_interactive_site_search(page, base_url: str, base_domain: str, query: str, max_links: int = 8) -> List[str]:
    links: List[str] = []
    if "muchong.com" in base_domain:
        # Muchong homepage has conference banners rather than local thread search; skip homepage scrape!
        return links
    search_selectors = [
        "input#scbar_txt",
        "input[name='srchtxt']",
        "input[type='search']",
        "input[name='q']",
        "input[name='kw']",
        "input[name='wd']",
        "input[name='keyword']",
        "input[name='keywords']",
        "input[placeholder*='搜索']",
        "input[placeholder*='检索']",
        "input[placeholder*='Search' i]",
    ]
    try:
        page.goto(base_url, wait_until="domcontentloaded", timeout=11000)
        prev_url = page.url
        for sel in search_selectors:
            loc = page.locator(sel).first
            if loc.count() > 0 and loc.is_visible():
                loc.click(timeout=1500)
                loc.fill(query, timeout=1500)
                loc.press("Enter")
                page.wait_for_timeout(1500)
                if page.url == prev_url:
                    break
                soup = BeautifulSoup(page.content(), "lxml")
                for a in soup.select("a[href]"):
                    full_href = normalize_canonical_thread_url(urljoin(page.url, a.get("href") or ""))
                    if _is_likely_thread_link(full_href, base_domain) and full_href not in links:
                        links.append(full_href)
                    if len(links) >= max_links:
                        break
                break
    except Exception:
        pass
    return links


def _collect_forum_in_context(
    context,
    forum: Dict[str, Any],
    query_variants: List[str],
    overfetch_limit: int = 10,
    query_plan: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """
    Over-fetches up to `overfetch_limit` promising candidate threads for ONE forum,
    pre-ranking search cards BEFORE opening inner pages so off-topic posts are skipped early!
    """
    results: List[Dict[str, Any]] = []
    warnings: List[str] = []

    q_list = [q.strip() for q in query_variants if q and q.strip()]
    if not q_list:
        return [], ["未生成有效检索词"]

    base_url = forum["base_url"]
    base_domain = urlparse(base_url).netloc.lower().replace("www.", "")

    if "xiaohongshu.com" in base_domain:
        return collect_xiaohongshu_forum(
            context,
            forum,
            q_list,
            max_notes=overfetch_limit,
            query_plan=query_plan,
        )

    page = context.new_page()
    scored_candidates: Dict[str, float] = {}
    zhihu_fallback_cards: Dict[str, Dict[str, Any]] = {}
    expanded_qs = _build_academic_query_variants(q_list, for_xhs=False)

    try:
        tmpl = (forum.get("search_url_template") or "").strip() or _auto_infer_search_template(base_url)
        if tmpl and "{query}" in tmpl:
            for q_try in expanded_qs[:3]:
                if len(scored_candidates) >= overfetch_limit + 6:
                    break
                s_url = tmpl.replace("{query}", quote_plus(q_try))
                try:
                    page.goto(s_url, wait_until="domcontentloaded", timeout=14000)
                    if "zhihu.com" in base_domain:
                        try:
                            page.wait_for_selector(".SearchResult-Card, h2.ContentItem-title a", timeout=4500)
                        except Exception:
                            pass
                        zh_scrolls = min(12, max(1, (overfetch_limit - len(scored_candidates) + 3) // 5))
                        for _ in range(zh_scrolls):
                            page.mouse.wheel(0, 1800)
                            page.wait_for_timeout(600)
                    else:
                        page.wait_for_timeout(800)

                    html = page.content()
                    gate = detect_access_gate(html, page.title(), page.url)
                    if gate:
                        warnings.append(f"【{forum['name']}】{gate}")
                        break

                    soup = BeautifulSoup(html, "lxml")
                    for card in soup.select(".SearchResult-Card, .List-item"):
                        a_title = card.select_one("h2.ContentItem-title a[href]")
                        rich_el = card.select_one(".RichContent-inner, .RichText")
                        if a_title:
                            cand_title = clean_text(a_title.get_text())
                            snippet = re.sub(r"阅读全文.*$", "", clean_text(rich_el.get_text("\n"))).strip() if rich_el else ""
                            q_sc = _quick_snippet_score(cand_title, snippet, query_plan)
                            if q_sc < 0:
                                continue
                            raw_h = a_title.get("href") or ""
                            if raw_h.startswith("//"):
                                raw_h = "https:" + raw_h
                            full_h = urljoin(page.url, raw_h).split("#")[0]
                            norm_u = normalize_canonical_thread_url(full_h)
                            if _is_likely_thread_link(norm_u, base_domain):
                                scored_candidates[norm_u] = max(scored_candidates.get(norm_u, -99.0), q_sc)
                            if snippet and is_meaningful_reply(snippet, min_len=24) and norm_u not in zhihu_fallback_cards:
                                zhihu_fallback_cards[norm_u] = {
                                    "forum_id": forum["id"],
                                    "forum_name": forum["name"],
                                    "title": cand_title,
                                    "url": norm_u,
                                    "author": "",
                                    "question_content": "",
                                    "replies": [
                                        {
                                            "floor_number": 1,
                                            "floor_label": "精选回答摘要",
                                            "author": "",
                                            "content": snippet[:2500],
                                            "votes": "",
                                            "direct_url": full_h,
                                        }
                                    ],
                                }

                    if not scored_candidates:
                        for a in soup.select("a[href]"):
                            cand_title = clean_text(a.get_text())
                            if not is_candidate_title_promising(cand_title, query_plan):
                                continue
                            raw_h = a.get("href") or ""
                            if raw_h.startswith("//"):
                                raw_h = "https:" + raw_h
                            full_href = normalize_canonical_thread_url(urljoin(page.url, raw_h))
                            if _is_likely_thread_link(full_href, base_domain):
                                scored_candidates[full_href] = _quick_snippet_score(cand_title, "", query_plan)
                            if len(scored_candidates) >= overfetch_limit + 6:
                                break
                except Exception:
                    continue

        # Multi-engine discovery (`curl_cffi` Bing/360/DDG + Playwright Bing) for Muchong, Keinsci, etc.
        if len(scored_candidates) < overfetch_limit:
            extra = _discover_urls_multi_engine(
                page, base_domain, q_list, max_links=overfetch_limit + 6, query_plan=query_plan
            )
            for rank_idx, u in enumerate(extra):
                if u not in scored_candidates:
                    scored_candidates[u] = max(1.0, 35.0 - rank_idx)

        if not scored_candidates and not tmpl:
            probed = _try_interactive_site_search(page, base_url, base_domain, expanded_qs[0], max_links=overfetch_limit + 4)
            for u in probed:
                if u not in scored_candidates:
                    scored_candidates[u] = 10.0

        # Sort candidate URLs by pre-rank relevance score BEFORE opening inner pages!
        candidate_urls = [u for u, _ in sorted(scored_candidates.items(), key=lambda kv: kv[1], reverse=True)]

        already_urls: set = set()
        for t_url in candidate_urls:
            if len(results) >= overfetch_limit:
                break
            canon_t = normalize_canonical_thread_url(t_url)
            if canon_t in already_urls:
                continue
            try:
                page.goto(t_url, wait_until="domcontentloaded", timeout=13000)
                if "zhihu.com" in base_domain:
                    try:
                        page.wait_for_selector(".RichContent-inner, .Post-RichTextContainer", timeout=3500)
                    except Exception:
                        pass
                else:
                    page.wait_for_timeout(600)

                html = page.content()
                final_url = page.url
                canon_final = normalize_canonical_thread_url(final_url)
                if canon_final in already_urls:
                    continue

                gate = detect_access_gate(html, page.title(), final_url)
                if gate:
                    if t_url in zhihu_fallback_cards:
                        results.append(zhihu_fallback_cards[t_url])
                        already_urls.add(canon_t)
                    else:
                        warnings.append(f"【{forum['name']}】{gate}")
                    continue

                title, op_author, q_body, replies = parse_forum_page(html, final_url)
                if not is_candidate_title_promising(title, query_plan):
                    continue
                if replies:
                    results.append(
                        {
                            "forum_id": forum["id"],
                            "forum_name": forum["name"],
                            "title": title,
                            "url": final_url,
                            "author": op_author,
                            "question_content": q_body,
                            "replies": replies[:6],
                        }
                    )
                    already_urls.add(canon_t)
                    already_urls.add(canon_final)
                elif t_url in zhihu_fallback_cards:
                    results.append(zhihu_fallback_cards[t_url])
                    already_urls.add(canon_t)
            except Exception:
                if t_url in zhihu_fallback_cards:
                    results.append(zhihu_fallback_cards[t_url])
                    already_urls.add(canon_t)
                continue
    finally:
        try:
            page.close()
        except Exception:
            pass

    return results, warnings


def _discover_muchong_native(
    sess: cffi_requests.Session,
    queries: List[str],
    max_links: int = 16,
    query_plan: Optional[Dict[str, Any]] = None,
) -> List[str]:
    """
    Directly queries Muchong's own native search (`muchong.com/bbs/search.php`) using
    GBK URL encoding — completely immune to third-party search-engine CAPTCHAs!
    Pre-scores all ~30 thread cards per page and filters out sponsored equipment ads.
    """
    ad_noise = ("锂优", "模切机", "分选机", "卷绕机", "滚槽", "分切机", "搅拌机", "点焊机", "球磨机为什么")
    native_qs: List[str] = []
    for q in queries[:3]:
        if q and q not in native_qs:
            native_qs.append(q)
        if "扣式电池" in q:
            alt = q.replace("扣式电池", "纽扣电池")
            if alt not in native_qs:
                native_qs.append(alt)

    scored: Dict[str, float] = {}
    for q in native_qs[:4]:
        try:
            q_gbk = quote(q, encoding="gb18030", errors="ignore")
            r = sess.get(f"https://muchong.com/bbs/search.php?wd={q_gbk}&type=thread", timeout=7)
            if r.status_code != 200:
                continue
            html = r.content.decode("gb18030", errors="ignore")
            soup = BeautifulSoup(html, "lxml")
            for a in soup.select("a[href*='/t-']"):
                href = normalize_canonical_thread_url(urljoin("https://muchong.com/", a.get("href") or ""))
                if not _is_likely_thread_link(href, "muchong.com"):
                    continue
                t = clean_text(a.get_text(" ", strip=True))
                if not t or len(t) < 6 or any(ad in t for ad in ad_noise):
                    continue
                sc = _quick_snippet_score(t, "", query_plan)
                if sc < 0:
                    continue
                scored[href] = max(scored.get(href, -99.0), sc + 6.0)
        except Exception:
            continue

    ranked = sorted(scored.items(), key=lambda kv: kv[1], reverse=True)
    return [u for u, _ in ranked[:max_links]]


def collect_muchong_fast(
    forum: Dict[str, Any],
    query_variants: List[str],
    overfetch_limit: int = 10,
    query_plan: Optional[Dict[str, Any]] = None,
    user_cookies: Any = None,
    stateless: bool = False,
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    """
    Ultra-fast Muchong (`muchong.com`) collector using `curl_cffi` Chrome TLS + automatic
    GB18030 decoding (~1s per thread, completely stateless when `stateless=True`!).
    Combines Muchong's native GBK site search (immune to search-engine CAPTCHAs!) with
    multi-engine discovery so recall stays consistently high.
    """
    expanded_qs = _build_academic_query_variants(query_variants, for_xhs=False)
    cookies: Dict[str, str] = parse_cookie_dict(user_cookies, "muchong.com")
    if not stateless and not cookies and STORAGE_STATE_PATH.exists():
        try:
            st = json.loads(STORAGE_STATE_PATH.read_text(encoding="utf-8", errors="ignore"))
            for c in st.get("cookies") or []:
                if "muchong.com" in (c.get("domain") or ""):
                    cookies[c["name"]] = c["value"]
        except Exception:
            pass

    results: List[Dict[str, Any]] = []
    seen_urls: set = set()
    try:
        with cffi_requests.Session(impersonate="chrome") as sess:
            urls = _discover_muchong_native(sess, expanded_qs, max_links=overfetch_limit + 6, query_plan=query_plan)
            if len(urls) < overfetch_limit:
                extra_urls = _discover_urls_via_cffi(
                    "muchong.com", expanded_qs, max_links=overfetch_limit + 4, query_plan=query_plan
                )
                for eu in extra_urls:
                    if eu not in urls:
                        urls.append(eu)
            if not urls:
                return [], "未检索到相关小木虫原帖链接"

            for u in urls:
                if len(results) >= overfetch_limit:
                    break
                canon = normalize_canonical_thread_url(u)
                if canon in seen_urls:
                    continue
                try:
                    r = sess.get(u, cookies=cookies, timeout=7, allow_redirects=True)
                    if r.status_code != 200:
                        continue
                    head_probe = r.content[:2000].decode("ascii", errors="ignore").lower()
                    if "gbk" in head_probe or "gb2312" in head_probe or "gb18030" in head_probe:
                        html = r.content.decode("gb18030", errors="ignore")
                    else:
                        html = r.text
                    title, op_author, q_body, replies = parse_muchong_or_discuz(html, r.url)
                    if not is_candidate_title_promising(title, query_plan):
                        continue
                    if replies:
                        results.append(
                            {
                                "forum_id": forum["id"],
                                "forum_name": forum["name"],
                                "title": title,
                                "url": r.url,
                                "author": op_author,
                                "question_content": q_body,
                                "replies": replies[:6],
                            }
                        )
                        seen_urls.add(canon)
                        seen_urls.add(normalize_canonical_thread_url(r.url))
                except Exception:
                    continue
    except Exception as exc:
        return results, f"小木虫抓取异常: {exc}"

    if not results:
        return [], "小木虫候选帖均未提取到有效技术回帖"
    return results, None


def collect_zhihu_http_stateless(
    forum: Dict[str, Any],
    query_variants: List[str],
    overfetch_limit: int = 10,
    query_plan: Optional[Dict[str, Any]] = None,
    user_cookies: Any = None,
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    """
    Pure-HTTP stateless Zhihu collector (identical architecture to Cloudflare Workers!).
    Uses visitor's own Zhihu Cookie in memory to fetch full question answers & Zhuanlan articles
    without spinning up any Chrome browser!
    """
    expanded_qs = _build_academic_query_variants(query_variants, for_xhs=False)
    cookies = parse_cookie_dict(user_cookies, "zhihu.com")
    req_hdrs = {
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Referer": "https://www.zhihu.com/",
    }

    scored_urls: Dict[str, float] = {}
    api_fallback_cards: Dict[str, Dict[str, Any]] = {}
    results: List[Dict[str, Any]] = []

    try:
        with cffi_requests.Session(impersonate="chrome") as sess:
            # 1) Try Zhihu official Search JSON API if visitor supplied Zhihu cookies
            if cookies:
                for q_try in expanded_qs[:2]:
                    if len(scored_urls) >= overfetch_limit + 4:
                        break
                    try:
                        s_api = f"https://www.zhihu.com/api/v4/search_v3?t=general&q={quote_plus(q_try)}&offset=0&limit=16"
                        r_s = sess.get(s_api, cookies=cookies, headers=req_hdrs, timeout=7)
                        if r_s.status_code == 200:
                            data = r_s.json()
                            for entry in data.get("data") or []:
                                obj = entry.get("object") or {}
                                otype = obj.get("type") or ""
                                if otype == "answer":
                                    q_obj = obj.get("question") or {}
                                    qid = q_obj.get("id")
                                    if not qid:
                                        continue
                                    norm_u = f"https://www.zhihu.com/question/{qid}"
                                    title = clean_text(BeautifulSoup(q_obj.get("name") or "", "lxml").get_text())
                                    excerpt = clean_text(BeautifulSoup(obj.get("content") or obj.get("excerpt") or "", "lxml").get_text("\n"))
                                elif otype == "article":
                                    aid = obj.get("id")
                                    if not aid:
                                        continue
                                    norm_u = f"https://zhuanlan.zhihu.com/p/{aid}"
                                    title = clean_text(BeautifulSoup(obj.get("title") or "", "lxml").get_text())
                                    excerpt = clean_text(BeautifulSoup(obj.get("content") or obj.get("excerpt") or "", "lxml").get_text("\n"))
                                else:
                                    continue

                                q_sc = _quick_snippet_score(title, excerpt[:240], query_plan)
                                if q_sc < 0:
                                    continue
                                scored_urls[norm_u] = max(scored_urls.get(norm_u, -99.0), q_sc + 12.0)
                                if is_meaningful_reply(excerpt, min_len=24) and norm_u not in api_fallback_cards:
                                    auth = (obj.get("author") or {}).get("name") or ""
                                    votes = obj.get("voteup_count") or 0
                                    api_fallback_cards[norm_u] = {
                                        "forum_id": forum["id"],
                                        "forum_name": forum["name"],
                                        "title": title,
                                        "url": norm_u,
                                        "author": auth,
                                        "question_content": "",
                                        "replies": [
                                            {
                                                "floor_number": 1,
                                                "floor_label": "专栏全文" if otype == "article" else "回答 #1",
                                                "author": auth,
                                                "content": excerpt[:3800],
                                                "votes": f"赞同 {votes}" if votes else "",
                                                "direct_url": norm_u,
                                            }
                                        ],
                                    }
                    except Exception:
                        continue

            # 2) Supplement Zhihu URLs via fast multi-engine discovery (Sogou + Bing CN)
            if len(scored_urls) < overfetch_limit:
                disc = _discover_urls_via_cffi("zhihu.com", expanded_qs, max_links=overfetch_limit + 4, query_plan=query_plan)
                for idx_u, u in enumerate(disc):
                    if u not in scored_urls:
                        scored_urls[u] = max(1.0, 30.0 - idx_u)

            ranked_urls = [u for u, _ in sorted(scored_urls.items(), key=lambda kv: kv[1], reverse=True)]
            seen_u: set = set()

            for u in ranked_urls:
                if len(results) >= overfetch_limit:
                    break
                canon = normalize_canonical_thread_url(u)
                if canon in seen_u:
                    continue
                seen_u.add(canon)

                # Fetch full Question Answers via Zhihu JSON API
                m_q = re.match(r"https?://www\.zhihu\.com/question/(\d+)", canon)
                m_p = re.match(r"https?://zhuanlan\.zhihu\.com/p/(\d+)", canon)
                fetched_item = None

                if m_q:
                    qid = m_q.group(1)
                    try:
                        ans_api = (
                            f"https://www.zhihu.com/api/v4/questions/{qid}/answers"
                            "?limit=5&sort_by=default&include=content,voteup_count,author"
                        )
                        ra = sess.get(ans_api, cookies=cookies, headers=req_hdrs, timeout=7)
                        if ra.status_code == 200:
                            a_data = ra.json().get("data") or []
                            replies: List[Dict[str, Any]] = []
                            q_title = ""
                            for a_obj in a_data:
                                if not q_title:
                                    q_title = clean_text((a_obj.get("question") or {}).get("title") or "")
                                body = clean_text(BeautifulSoup(a_obj.get("content") or "", "lxml").get_text("\n"))
                                if not is_meaningful_reply(body, min_len=20):
                                    continue
                                auth = (a_obj.get("author") or {}).get("name") or ""
                                v_cnt = a_obj.get("voteup_count") or 0
                                aid = a_obj.get("id") or ""
                                replies.append(
                                    {
                                        "floor_number": len(replies) + 1,
                                        "floor_label": f"回答 #{len(replies) + 1}",
                                        "author": auth,
                                        "content": body[:3600],
                                        "votes": f"赞同 {v_cnt}" if v_cnt else "",
                                        "direct_url": f"https://www.zhihu.com/question/{qid}/answer/{aid}" if aid else canon,
                                    }
                                )
                            if replies and is_candidate_title_promising(q_title, query_plan):
                                fetched_item = {
                                    "forum_id": forum["id"],
                                    "forum_name": forum["name"],
                                    "title": q_title or canon,
                                    "url": canon,
                                    "author": "",
                                    "question_content": "",
                                    "replies": replies[:5],
                                }
                    except Exception:
                        pass
                elif m_p:
                    pid = m_p.group(1)
                    try:
                        rp = sess.get(f"https://zhuanlan.zhihu.com/api/articles/{pid}", cookies=cookies, headers=req_hdrs, timeout=7)
                        if rp.status_code == 200:
                            p_obj = rp.json()
                            p_title = clean_text(p_obj.get("title") or "")
                            p_body = clean_text(BeautifulSoup(p_obj.get("content") or "", "lxml").get_text("\n"))
                            if is_meaningful_reply(p_body, min_len=25) and is_candidate_title_promising(p_title, query_plan):
                                auth = (p_obj.get("author") or {}).get("name") or ""
                                fetched_item = {
                                    "forum_id": forum["id"],
                                    "forum_name": forum["name"],
                                    "title": p_title or canon,
                                    "url": canon,
                                    "author": auth,
                                    "question_content": "",
                                    "replies": [
                                        {
                                            "floor_number": 1,
                                            "floor_label": "专栏全文",
                                            "author": auth,
                                            "content": p_body[:4000],
                                            "votes": f"赞同 {p_obj.get('voteup_count')}" if p_obj.get("voteup_count") else "",
                                            "direct_url": canon,
                                        }
                                    ],
                                }
                    except Exception:
                        pass

                # HTML fallback if JSON API returned 403/401
                if not fetched_item:
                    try:
                        rh = sess.get(canon, cookies=cookies, headers=req_hdrs, timeout=7)
                        if rh.status_code == 200 and not detect_access_gate(rh.text, "", rh.url):
                            t_h, op_h, q_h, reps_h = parse_zhihu(rh.text, rh.url)
                            if reps_h and is_candidate_title_promising(t_h, query_plan):
                                fetched_item = {
                                    "forum_id": forum["id"],
                                    "forum_name": forum["name"],
                                    "title": t_h,
                                    "url": rh.url,
                                    "author": op_h,
                                    "question_content": q_h,
                                    "replies": reps_h[:5],
                                }
                    except Exception:
                        pass

                if fetched_item:
                    results.append(fetched_item)
                elif canon in api_fallback_cards:
                    results.append(api_fallback_cards[canon])
    except Exception as exc:
        return results, f"知乎纯 HTTP 采集提示: {exc}"

    if not results:
        return [], "知乎暂未命中或需同步你的知乎登录 Cookie"
    return results, None


def collect_single_browser_forum(
    forum: Dict[str, Any],
    query_variants: List[str],
    query_plan: Optional[Dict[str, Any]] = None,
    user_cookies: Any = None,
    stateless: bool = False,
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    """
    Over-fetches candidate threads in an isolated per-request session:
    - Muchong: pure-HTTP `curl_cffi` + GB18030
    - Zhihu: pure-HTTP stateless API first (isolated ephemeral Playwright fallback only if needed)
    - Xiaohongshu: prefers companion extension in visitor's own browser; if invoked directly in
      Stage 1 local mode with visitor cookies, runs an ephemeral isolated Playwright context!
    """
    ensure_dirs()
    target_max = max(1, int(forum.get("max_results") or 5))
    overfetch_limit = min(20, max(target_max + 4, 9))
    base_low = (forum.get("base_url") or "").lower()
    base_domain = urlparse(forum.get("base_url") or "").netloc.lower().replace("www.", "")

    if "muchong.com" in base_low:
        return collect_muchong_fast(
            forum, query_variants, overfetch_limit=overfetch_limit, query_plan=query_plan,
            user_cookies=user_cookies, stateless=stateless,
        )

    if "zhihu.com" in base_low:
        zh_items, zh_note = collect_zhihu_http_stateless(
            forum, query_variants, overfetch_limit=overfetch_limit, query_plan=query_plan,
            user_cookies=user_cookies,
        )
        # Only short-circuit when pure HTTP already hit at least `target_max` solid threads;
        # otherwise fall through to isolated Playwright browser extraction (handles Zhihu JS/x-zse-96 cleanly)!
        if len(zh_items) >= target_max:
            return zh_items, zh_note

    is_xhs = "xiaohongshu.com" in base_low
    if is_xhs and stateless and not parse_cookie_dict(user_cookies, "xiaohongshu.com"):
        return [], "请安装浏览器伴侣扩展或在数据源页同步你的小红书登录态后检索"

    try:
        with sync_playwright() as pw:
            browser = _launch_browser_channel(pw, headless=True)
            context = _configure_scraping_context(
                browser,
                allow_images_for_xhs=is_xhs,
                user_cookies=user_cookies,
                stateless=stateless,
                cookie_domain=base_domain,
            )
            try:
                items, warns = _collect_forum_in_context(
                    context,
                    forum,
                    query_variants,
                    overfetch_limit=overfetch_limit,
                    query_plan=query_plan,
                )
            finally:
                try:
                    context.close()
                    browser.close()
                except Exception:
                    pass
        if items:
            return items, (warns[0] if warns else None)
        if warns:
            return [], warns[0]
        return [], "未检索到与当前实验问题匹配的原帖"
    except Exception as exc:
        return [], f"浏览器检索异常: {exc}"


def search_and_collect_with_browser(
    forums_and_queries: List[Tuple[Dict[str, Any], List[str]]],
    max_threads_per_forum: int = 5,
    on_thread_found: Optional[Callable[[Dict[str, Any]], None]] = None,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    results: List[Dict[str, Any]] = []
    warnings: List[str] = []
    if not forums_and_queries:
        return results, warnings

    ensure_dirs()
    try:
        with sync_playwright() as pw:
            browser = _launch_browser_channel(pw, headless=True)
            context = _configure_scraping_context(browser)
            try:
                for forum, query_variants in forums_and_queries:
                    f_items, f_warns = _collect_forum_in_context(
                        context,
                        forum,
                        query_variants,
                        overfetch_limit=max_threads_per_forum,
                    )
                    results.extend(f_items)
                    warnings.extend(f_warns)
            finally:
                context.close()
                browser.close()
    except Exception as exc:
        warnings.append(f"浏览器采集提示: {exc}")

    return results, warnings


def collect_single_thread_url(
    target_url: str,
    forum_name_hint: str = "",
    user_cookies: Any = None,
    stateless: bool = False,
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    domain = urlparse(target_url).netloc.lower()
    if "reddit.com" in domain:
        with cffi_requests.Session(impersonate="chrome") as session:
            parsed = fetch_reddit_thread_json(target_url, session)
            if parsed and parsed.get("replies"):
                parsed["forum_name"] = forum_name_hint or "Reddit"
                return parsed, None

    if "muchong.com" in domain:
        try:
            ck = parse_cookie_dict(user_cookies, "muchong.com")
            with cffi_requests.Session(impersonate="chrome") as sess:
                r = sess.get(target_url, cookies=ck, timeout=8, allow_redirects=True)
                if r.status_code == 200:
                    head_probe = r.content[:2000].decode("ascii", errors="ignore").lower()
                    html_mc = r.content.decode("gb18030", errors="ignore") if any(e in head_probe for e in ("gbk", "gb2312", "gb18030")) else r.text
                    t_mc, op_mc, q_mc, reps_mc = parse_muchong_or_discuz(html_mc, r.url)
                    if reps_mc or q_mc:
                        if not reps_mc:
                            reps_mc = [{"floor_number": 1, "floor_label": "主帖正文", "author": op_mc, "content": q_mc, "votes": "", "direct_url": r.url}]
                        return {
                            "forum_name": forum_name_hint or "小木虫",
                            "title": t_mc,
                            "url": r.url,
                            "author": op_mc,
                            "question_content": q_mc,
                            "replies": reps_mc,
                        }, None
        except Exception:
            pass

    ensure_dirs()
    try:
        with sync_playwright() as pw:
            browser = _launch_browser_channel(pw, headless=True)
            context = _configure_scraping_context(
                browser,
                allow_images_for_xhs=("xiaohongshu.com" in domain),
                user_cookies=user_cookies,
                stateless=stateless,
                cookie_domain=domain.replace("www.", ""),
            )
            try:
                page = context.new_page()
                page.goto(target_url, wait_until="domcontentloaded", timeout=18000)
                page.wait_for_timeout(1200)
                html = page.content()
                final_url = page.url
                gate = detect_access_gate(html, page.title(), final_url)
                if gate:
                    return None, gate
                title, op_author, q_body, replies = parse_forum_page(html, final_url)
            finally:
                try:
                    context.close()
                    browser.close()
                except Exception:
                    pass

            if not replies and not q_body:
                return None, "未能提取到正文或楼层，请确认链接是否为具体帖子详情页（小红书链接需带 xsec_token）。"

            if not replies and q_body:
                replies = [
                    {
                        "floor_number": 1,
                        "floor_label": "主帖正文",
                        "author": op_author,
                        "content": q_body,
                        "votes": "",
                        "direct_url": final_url,
                    }
                ]

            return {
                "forum_name": forum_name_hint or domain.replace("www.", ""),
                "title": title,
                "url": final_url,
                "author": op_author,
                "question_content": q_body,
                "replies": replies[:15],
            }, None
    except Exception as exc:
        return None, f"抓取失败: {exc}"
