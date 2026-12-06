import json
import os
import re
import shutil
import subprocess
import threading
import time
import webbrowser
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .ai_engine import normalize_scientific_text
from .database import update_forum

USER_HOME = Path.home()
DEFAULT_NLM_VENV_SCRIPTS = USER_HOME / ".gemini" / "venvs" / "notebooklm" / "Scripts"


def resolve_nlm_binaries() -> Tuple[Optional[str], Optional[str]]:
    nlm_candidates = [
        DEFAULT_NLM_VENV_SCRIPTS / "nlm.exe",
        shutil.which("nlm"),
    ]
    mcp_candidates = [
        DEFAULT_NLM_VENV_SCRIPTS / "notebooklm-mcp.exe",
        shutil.which("notebooklm-mcp"),
    ]
    nlm_bin = next((str(p) for p in nlm_candidates if p and Path(p).exists()), None)
    mcp_bin = next((str(p) for p in mcp_candidates if p and Path(p).exists()), None)
    return nlm_bin, mcp_bin


def extract_notebook_id(url_or_id: str) -> str:
    raw = (url_or_id or "").strip()
    m = re.search(r"notebooklm\.google\.com/notebook/([a-zA-Z0-9\-_]+)", raw)
    if m:
        return m.group(1)
    return raw.rstrip("/").split("/")[-1]


class PersistentMcpClient:
    """
    Keeps a warm stdio MCP server subprocess alive across requests so `notebook_list`,
    `refresh_auth`, and `notebook_query` execute with near-zero startup latency.
    """

    def __init__(self, command: str, args: Optional[List[str]] = None) -> None:
        self.command = command
        self.args = list(args or [])
        self._lock = threading.Lock()
        self._proc: Optional[subprocess.Popen] = None
        self._req_id = 10

    def _ensure_started(self) -> None:
        if self._proc is not None and self._proc.poll() is None:
            return

        env = os.environ.copy()
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"

        self._proc = subprocess.Popen(
            [self.command] + self.args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
        self._send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "battery-research-workbench", "version": "2.0.0"},
        }})
        self._read_until_id(1, timeout=25.0)
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def _send(self, obj: Dict[str, Any]) -> None:
        assert self._proc is not None and self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
        self._proc.stdin.flush()

    def _read_until_id(self, expected_id: int, timeout: float) -> Dict[str, Any]:
        assert self._proc is not None and self._proc.stdout is not None
        deadline = time.monotonic() + timeout
        while True:
            if time.monotonic() > deadline:
                self.close()
                raise TimeoutError(f"MCP 响应超时 ({timeout}s)")
            line = self._proc.stdout.readline()
            if not line:
                err_txt = ""
                if self._proc.stderr:
                    try:
                        err_txt = self._proc.stderr.read()[:300]
                    except Exception:
                        pass
                self.close()
                raise RuntimeError(f"MCP 进程已断开: {err_txt}")
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("id") == expected_id:
                if "error" in msg:
                    raise RuntimeError(f"MCP 错误: {msg['error']}")
                return msg.get("result") or {}

    def call_tool(self, tool_name: str, arguments: Dict[str, Any], timeout: float = 90.0) -> Dict[str, Any]:
        with self._lock:
            self._ensure_started()
            self._req_id += 1
            rid = self._req_id
            self._send({
                "jsonrpc": "2.0",
                "id": rid,
                "method": "tools/call",
                "params": {"name": tool_name, "arguments": arguments},
            })
            return self._read_until_id(rid, timeout=timeout)

    def close(self) -> None:
        if self._proc is not None:
            try:
                if self._proc.stdin:
                    self._proc.stdin.close()
                self._proc.terminate()
            except Exception:
                pass
            self._proc = None


_NLM_CLIENT_SINGLETON: Optional[PersistentMcpClient] = None
_NLM_CLIENT_LOCK = threading.Lock()


def get_nlm_mcp_client() -> Optional[PersistentMcpClient]:
    global _NLM_CLIENT_SINGLETON
    _, mcp_bin = resolve_nlm_binaries()
    if not mcp_bin:
        return None
    with _NLM_CLIENT_LOCK:
        if _NLM_CLIENT_SINGLETON is None or _NLM_CLIENT_SINGLETON.command != mcp_bin:
            _NLM_CLIENT_SINGLETON = PersistentMcpClient(mcp_bin)
        return _NLM_CLIENT_SINGLETON


def _extract_mcp_text(result: Dict[str, Any]) -> str:
    contents = result.get("content") or []
    texts = []
    for item in contents:
        if isinstance(item, dict) and item.get("type") == "text":
            texts.append(item.get("text") or "")
    return "\n".join(texts).strip()


class NotebookLmAuthTracker:
    def __init__(self) -> None:
        self.running = False
        self.message = "idle"
        self.last_exit_code: Optional[int] = None


nlm_auth_tracker = NotebookLmAuthTracker()


def start_notebooklm_login(forum_id: Optional[int] = None, open_web_fallback: bool = True) -> Dict[str, Any]:
    """
    Launches `nlm.exe login` in a VISIBLE Windows console (`CREATE_NEW_CONSOLE`) with
    NLM_BROWSER=chrome and PYTHONUTF8=1 so Chrome & any CLI instructions are 100% visible,
    and also opens NotebookLM in Chrome if requested, then calls `refresh_auth` on the MCP server.
    """
    nlm_bin, _ = resolve_nlm_binaries()
    if not nlm_bin:
        if open_web_fallback:
            webbrowser.open("https://notebooklm.google.com")
        return {
            "ok": False,
            "message": "未找到本机 ~/.gemini/venvs/notebooklm/Scripts/nlm.exe，已为您在默认浏览器打开 NotebookLM 网页。",
        }

    if nlm_auth_tracker.running:
        return {
            "ok": True,
            "running": True,
            "message": "NotebookLM 授权窗口已在运行中，请在弹出的终端与 Chrome 浏览器窗口完成登录。",
        }

    nlm_auth_tracker.running = True
    nlm_auth_tracker.message = "正在弹出 NotebookLM 登录终端与 Chrome 浏览器，请在弹出的窗口中完成授权..."

    def _worker() -> None:
        env = os.environ.copy()
        env["NLM_BROWSER"] = "chrome"
        env["PYTHONUTF8"] = "1"
        creation_flags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
        try:
            # Launch in a real visible console window so Chrome opens in the foreground desktop session
            # and any prompt (e.g., if Chrome needs profile confirmation) is clearly visible to the user!
            cmd_line = (
                f'chcp 65001 >nul & echo === 正在启动 Google NotebookLM 浏览器登录授权 === & '
                f'echo 若未自动打开网页，请按提示在弹出的 Chrome 中登录 Google 账号，完成后窗口将自动同步状态。 & echo. & '
                f'"{nlm_bin}" login'
            )
            proc = subprocess.Popen(
                ["cmd.exe", "/c", cmd_line],
                env=env,
                creationflags=creation_flags,
            )
            exit_code = proc.wait(timeout=300)
            nlm_auth_tracker.last_exit_code = exit_code

            # Refresh auth on the warm MCP server per operational rules
            client = get_nlm_mcp_client()
            if client:
                try:
                    client.call_tool("refresh_auth", {}, timeout=25.0)
                except Exception:
                    pass

            if exit_code == 0:
                now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                if forum_id:
                    update_forum(forum_id, {"login_status": "logged_in", "last_login_at": now})
                nlm_auth_tracker.message = f"NotebookLM 授权已完成并同步 ({now})"
            else:
                # If CLI exited non-zero (e.g., existing Chrome locked profile), open browser visibly to notebooklm
                if open_web_fallback:
                    webbrowser.open("https://notebooklm.google.com")
                nlm_auth_tracker.message = "nlm login 返回非零状态（若已开着普通 Chrome 可能占用调试端口，请先关闭全部 Chrome 窗口后再点一次授权）。"
        except Exception as exc:
            nlm_auth_tracker.message = f"NotebookLM 登录异常: {exc}"
        finally:
            nlm_auth_tracker.running = False

    threading.Thread(target=_worker, daemon=True).start()
    return {
        "ok": True,
        "running": True,
        "message": nlm_auth_tracker.message,
        "active_forum_id": forum_id,
    }


def list_notebooklm_notebooks() -> Dict[str, Any]:
    """Probes auth health via server_info & lists all notebooks via warm MCP client."""
    client = get_nlm_mcp_client()
    if not client:
        return {
            "ok": False,
            "auth_status": "missing_binary",
            "error": "未检测到本机 notebooklm-mcp.exe",
            "notebooks": [],
        }

    auth_status = "configured"
    active_account = ""
    try:
        info_res = client.call_tool("server_info", {}, timeout=20.0)
        info_txt = _extract_mcp_text(info_res)
        try:
            info_json = json.loads(info_txt)
            if isinstance(info_json, dict):
                auth_status = info_json.get("auth_status") or "configured"
                active_account = info_json.get("active_profile") or info_json.get("email") or ""
        except Exception:
            pass
    except Exception:
        pass

    # Per operational rules: ONLY treat auth_status == 'stale' as expired, never 'unverified'
    if auth_status == "stale":
        return {
            "ok": False,
            "auth_status": "stale",
            "error": "NotebookLM 登录凭证已过期 (stale)，请点击「弹出浏览器授权登录」刷新。",
            "notebooks": [],
        }

    try:
        res = client.call_tool("notebook_list", {"max_results": 80}, timeout=35.0)
        raw_text = _extract_mcp_text(res)
        if "NOTEBOOKLM_AUTH_REQUIRED" in raw_text:
            return {
                "ok": False,
                "auth_status": "stale",
                "error": "需要登录 NotebookLM 账号 (NOTEBOOKLM_AUTH_REQUIRED)，请点击「弹出浏览器授权登录」。",
                "notebooks": [],
            }

        items: List[Dict[str, Any]] = []
        try:
            parsed = json.loads(raw_text)
        except Exception:
            parsed = None

        candidates = []
        if isinstance(parsed, dict):
            if parsed.get("auth_status") == "stale":
                return {
                    "ok": False,
                    "auth_status": "stale",
                    "error": "NotebookLM 登录凭证已过期，请重新点击授权。",
                    "notebooks": [],
                }
            candidates = parsed.get("notebooks") or parsed.get("items") or []
        elif isinstance(parsed, list):
            candidates = parsed

        for nb in candidates:
            if not isinstance(nb, dict):
                continue
            nb_id = nb.get("id") or nb.get("notebook_id") or ""
            title = nb.get("title") or nb.get("name") or nb_id
            src_count = nb.get("source_count") or nb.get("sources_count") or ""
            if nb_id:
                items.append(
                    {
                        "id": nb_id,
                        "title": title,
                        "source_count": src_count,
                        "url": f"https://notebooklm.google.com/notebook/{nb_id}",
                    }
                )

        # Fallback regex parse if server output formatted text instead of JSON
        if not items and raw_text:
            for m in re.finditer(r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})", raw_text):
                uid = m.group(1)
                if not any(x["id"] == uid for x in items):
                    items.append({"id": uid, "title": f"Notebook ({uid[:8]})", "source_count": "", "url": f"https://notebooklm.google.com/notebook/{uid}"})

        return {
            "ok": True,
            "auth_status": auth_status,
            "active_account": active_account,
            "notebooks": items,
        }
    except Exception as exc:
        return {"ok": False, "auth_status": "error", "error": str(exc), "notebooks": []}


def _is_irrelevant_nlm_answer(text: str) -> bool:
    """
    Detects NotebookLM refusal / out-of-scope responses (e.g., '你当前的笔记本资料是小说...完全没有涉及...')
    so unrelated notebooks are never polluted into research citations.
    """
    t = re.sub(r"\s+", " ", (text or "")).strip()
    if len(t) < 18:
        return True
    low = t.lower()

    hard_refusal_phrases = (
        "本笔记本未涉及",
        "未涉及相关内容",
        "完全没有涉及",
        "完全无关",
        "无直接关联",
        "没有任何关于",
        "并未涉及任何",
        "未涉及任何",
        "资料是小说",
        "需要我帮你去网上搜索",
        "我无法根据提供的资料回答",
        "无法从提供的资料中",
        "提供的资料中没有包含",
        "提供的来源中没有",
        "does not contain any information",
        "do not contain information about",
        "not mentioned in the provided sources",
    )
    if any(p in low for p in hard_refusal_phrases):
        return True

    soft_refusal_phrases = (
        "没有涉及",
        "未涉及",
        "没有提到",
        "未提及",
        "资料中未找到",
        "资料中没有",
        "未找到相关",
        "没有找到相关",
        "不包含相关",
        "没有相关内容",
        "暂无相关",
        "not found in",
        "no information about",
    )
    if len(t) < 380 and any(p in low for p in soft_refusal_phrases):
        return True

    return False


def query_notebooklm_connector(
    connector: Dict[str, Any], question: str
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    """
    Queries Google NotebookLM seamlessly and returns up to `max_results` relevant notebook items
    (1 citation item per relevant notebook), strictly filtering out irrelevant/refusal notebooks.
    Returns `(items, note_or_warning)`.
    """
    client = get_nlm_mcp_client()
    if not client:
        return [], "未检测到本机 NotebookLM MCP 组件"

    cfg = {}
    try:
        cfg = json.loads(connector.get("config_json") or "{}")
    except Exception:
        pass

    nb_id = cfg.get("notebook_id") or extract_notebook_id(connector.get("base_url") or "")
    is_account_level = (not nb_id) or ("notebooklm.google.com" in nb_id)
    max_nbs = max(1, int(connector.get("max_results") or 5))
    strict_nlm_query = (
        f"{question}\n"
        "（检索指令：请仅提取本笔记本中与上述具体问题高度对口的实验参数、故障机理或文献结论；"
        "若本笔记本资料主题与此问题无直接关联或未明确讨论该具体问题，切勿强行联想，请直接回复：本笔记本未涉及相关内容。）"
    )

    try:
        if not is_account_level:
            res = client.call_tool(
                "notebook_query",
                {"notebook_id": nb_id, "query": strict_nlm_query},
                timeout=95.0,
            )
            raw_text = _extract_mcp_text(res)
            if not raw_text:
                return [], "绑定的 NotebookLM 笔记本未返回内容"

            answer_body = raw_text
            try:
                data = json.loads(raw_text)
                if isinstance(data, dict):
                    if data.get("auth_status") == "stale" or data.get("error") == "NOTEBOOKLM_AUTH_REQUIRED":
                        return [], f"【{connector['name']}】登录已过期，请在数据源页点击登录刷新授权"
                    answer_body = data.get("answer") or data.get("response") or data.get("text") or raw_text
            except Exception:
                pass

            clean_ans = normalize_scientific_text(str(answer_body))
            if _is_irrelevant_nlm_answer(clean_ans):
                return [], "绑定的笔记本中暂无与该问题相关的资料（已自动过滤无关答复）"

            direct_nb_url = f"https://notebooklm.google.com/notebook/{nb_id}"
            return (
                [
                    {
                        "forum_id": connector["id"],
                        "forum_name": connector["name"],
                        "title": f"{connector['name']} · 文献笔记检索",
                        "url": f"{direct_nb_url}#q={question[:24]}",
                        "author": "NotebookLM",
                        "question_content": "",
                        "replies": [
                            {
                                "floor_number": 1,
                                "floor_label": "笔记本溯源解答",
                                "author": "",
                                "content": clean_ans[:4200],
                                "votes": "",
                                "direct_url": direct_nb_url,
                            }
                        ],
                    }
                ],
                None,
            )

        # Account-level automatic multi-notebook discovery & retrieval
        nb_list_info = list_notebooklm_notebooks()
        if not nb_list_info.get("ok"):
            return [], nb_list_info.get("error") or "获取 NotebookLM 笔记本列表失败"

        notebooks = nb_list_info.get("notebooks") or []
        if not notebooks:
            return [], "当前账号下暂无 NotebookLM 笔记本"

        nb_title_map = {n["id"]: n["title"] for n in notebooks if n.get("id")}

        q_low = question.lower()
        battery_hints = (
            "电池", "锂", "钠", "固态", "电解", "正极", "负极", "阻抗", "eis", "扣电",
            "隔膜", "极片", "浆料", "循环", "容量", "材料", "化学", "催化", "表征",
            "battery", "electro", "cell", "sei", "cathode", "anode", "文献", "科研", "实验", "论文",
        )
        non_science_hints = ("小说", "转校生", "恋爱", "游戏", "动漫", "剧本", "故事")

        def _score_nb(nb: Dict[str, Any]) -> int:
            t = (nb.get("title") or "").lower()
            sc = 0
            for tok in re.findall(r"[\u4e00-\u9fff]{2,}|[a-z0-9]{2,}", q_low):
                if tok in t:
                    sc += 6
            for h in battery_hints:
                if h in t:
                    sc += 3
            for nh in non_science_hints:
                if nh in t:
                    sc -= 8
            return sc

        ranked = sorted(notebooks, key=_score_nb, reverse=True)
        # Exclude negatively scored non-science notebooks when better candidates exist
        positive_or_neutral = [n for n in ranked if _score_nb(n) >= 0]
        candidate_pool = positive_or_neutral if positive_or_neutral else ranked
        selected_nbs = candidate_pool[:max_nbs]

        items: List[Dict[str, Any]] = []
        filtered_irrelevant = 0

        try:
            nb_ids_csv = ",".join(n["id"] for n in selected_nbs)
            cross_res = client.call_tool(
                "cross_notebook_query",
                {"query": strict_nlm_query, "notebook_names": nb_ids_csv},
                timeout=110.0,
            )
            cross_txt = _extract_mcp_text(cross_res)
            if cross_txt and "NOTEBOOKLM_AUTH_REQUIRED" in cross_txt:
                return [], f"【{connector['name']}】登录已过期，请在数据源页点击登录刷新授权"

            if cross_txt and "NOTEBOOKLM_AUTH_REQUIRED" not in cross_txt:
                parsed_cross = None
                try:
                    parsed_cross = json.loads(cross_txt)
                except Exception:
                    pass

                if isinstance(parsed_cross, dict):
                    per_nb = parsed_cross.get("results") or parsed_cross.get("notebooks") or []
                    if isinstance(per_nb, list) and per_nb:
                        for idx, entry in enumerate(per_nb, start=1):
                            if not isinstance(entry, dict):
                                continue
                            ans = normalize_scientific_text(
                                entry.get("answer") or entry.get("response") or entry.get("text") or ""
                            )
                            if _is_irrelevant_nlm_answer(ans):
                                filtered_irrelevant += 1
                                continue
                            nid = entry.get("notebook_id") or entry.get("id") or selected_nbs[0]["id"]
                            raw_ntitle = entry.get("title") or entry.get("notebook_title") or ""
                            ntitle = nb_title_map.get(nid) or nb_title_map.get(raw_ntitle) or raw_ntitle or f"笔记本 #{idx}"
                            direct_url = f"https://notebooklm.google.com/notebook/{nid}"
                            items.append(
                                {
                                    "forum_id": connector["id"],
                                    "forum_name": connector["name"],
                                    "title": f"NotebookLM 笔记本：《{ntitle}》",
                                    "url": f"{direct_url}#q={question[:20]}",
                                    "author": "NotebookLM",
                                    "question_content": "",
                                    "replies": [
                                        {
                                            "floor_number": 1,
                                            "floor_label": f"《{ntitle[:28]}》",
                                            "author": "",
                                            "content": ans[:4000],
                                            "votes": "",
                                            "direct_url": direct_url,
                                        }
                                    ],
                                }
                            )
                            if len(items) >= max_nbs:
                                break

                    combined_ans = normalize_scientific_text(
                        parsed_cross.get("answer") or parsed_cross.get("summary") or ""
                    )
                    if not items and combined_ans:
                        if _is_irrelevant_nlm_answer(combined_ans):
                            filtered_irrelevant += 1
                        else:
                            top_nb = selected_nbs[0]
                            items.append(
                                {
                                    "forum_id": connector["id"],
                                    "forum_name": connector["name"],
                                    "title": f"NotebookLM 笔记本：《{top_nb['title']}》",
                                    "url": f"{top_nb['url']}#q={question[:20]}",
                                    "author": "NotebookLM",
                                    "question_content": "",
                                    "replies": [
                                        {
                                            "floor_number": 1,
                                            "floor_label": f"《{top_nb['title'][:28]}》",
                                            "author": "",
                                            "content": combined_ans[:4000],
                                            "votes": "",
                                            "direct_url": top_nb["url"],
                                        }
                                    ],
                                }
                            )
                elif cross_txt.strip():
                    clean_cross = normalize_scientific_text(cross_txt)
                    if _is_irrelevant_nlm_answer(clean_cross):
                        filtered_irrelevant += 1
                    else:
                        top_nb = selected_nbs[0]
                        items.append(
                            {
                                "forum_id": connector["id"],
                                "forum_name": connector["name"],
                                "title": f"NotebookLM 笔记本：《{top_nb['title']}》",
                                "url": f"{top_nb['url']}#q={question[:20]}",
                                "author": "NotebookLM",
                                "question_content": "",
                                "replies": [
                                    {
                                        "floor_number": 1,
                                        "floor_label": f"《{top_nb['title'][:28]}》",
                                        "author": "",
                                        "content": clean_cross[:4000],
                                        "votes": "",
                                        "direct_url": top_nb["url"],
                                    }
                                ],
                            }
                        )
        except Exception:
            pass

        # Fallback: query top candidate notebook directly if cross_notebook_query failed before checking
        if not items and filtered_irrelevant == 0 and selected_nbs:
            top_nb = selected_nbs[0]
            single_res = client.call_tool(
                "notebook_query",
                {"notebook_id": top_nb["id"], "query": strict_nlm_query},
                timeout=90.0,
            )
            s_txt = _extract_mcp_text(single_res)
            if s_txt:
                ans_body = s_txt
                try:
                    d = json.loads(s_txt)
                    if isinstance(d, dict):
                        if d.get("auth_status") == "stale" or d.get("error") == "NOTEBOOKLM_AUTH_REQUIRED":
                            return [], f"【{connector['name']}】登录已过期，请在数据源页点击登录刷新授权"
                        ans_body = d.get("answer") or d.get("response") or d.get("text") or s_txt
                except Exception:
                    pass
                clean_s = normalize_scientific_text(str(ans_body))
                if not _is_irrelevant_nlm_answer(clean_s):
                    items.append(
                        {
                            "forum_id": connector["id"],
                            "forum_name": connector["name"],
                            "title": f"NotebookLM 笔记本：《{top_nb['title']}》",
                            "url": f"{top_nb['url']}#q={question[:20]}",
                            "author": "NotebookLM",
                            "question_content": "",
                            "replies": [
                                {
                                    "floor_number": 1,
                                    "floor_label": f"《{top_nb['title'][:28]}》",
                                    "author": "",
                                    "content": clean_s[:4000],
                                    "votes": "",
                                    "direct_url": top_nb["url"],
                                }
                            ],
                        }
                    )
                else:
                    filtered_irrelevant += 1

        if not items:
            return [], f"已检索 {len(selected_nbs)} 个笔记本，未命中与本问题相关的文献内容"

        return items[:max_nbs], None
    except Exception as exc:
        return [], f"NotebookLM 检索提示: {exc}"


def query_generic_mcp_connector(
    connector: Dict[str, Any], question: str
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    try:
        cfg = json.loads(connector.get("config_json") or "{}")
    except Exception:
        cfg = {}

    cmd = (cfg.get("command") or "").strip()
    args = cfg.get("args") or []
    tool_name = (cfg.get("tool_name") or "").strip()
    query_param = (cfg.get("query_param") or "query").strip()
    extra_args = cfg.get("fixed_arguments") or {}

    if not cmd or not tool_name:
        return None, f"【{connector['name']}】MCP 配置缺少 command 或 tool_name"

    call_args = dict(extra_args)
    call_args[query_param] = question

    temp_client = PersistentMcpClient(cmd, args)
    try:
        res = temp_client.call_tool(tool_name, call_args, timeout=45.0)
        text = _extract_mcp_text(res)
        if not text:
            return None, None
        return (
            {
                "forum_id": connector["id"],
                "forum_name": connector["name"],
                "title": f"{connector['name']} · MCP 工具检索",
                "url": connector.get("base_url") or f"mcp://{connector['name']}/{question[:20]}",
                "author": tool_name,
                "question_content": question,
                "replies": [
                    {
                        "floor_number": 1,
                        "floor_label": f"MCP ({tool_name})",
                        "author": "",
                        "content": text[:3500],
                        "votes": "MCP",
                        "direct_url": connector.get("base_url") or "#",
                    }
                ],
            },
            None,
        )
    except Exception as exc:
        return None, f"【{connector['name']}】MCP 调用异常: {exc}"
    finally:
        temp_client.close()
