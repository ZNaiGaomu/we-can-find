import json
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "experience.db"
PROFILE_DIR = DATA_DIR / "browser_profile"
STORAGE_STATE_PATH = DATA_DIR / "storage_state.json"


UPLOAD_DIR = DATA_DIR / "uploads"


def ensure_dirs() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)


def get_conn() -> sqlite3.Connection:
    ensure_dirs()
    conn = sqlite3.connect(str(DB_PATH), timeout=15.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    return conn


DEFAULT_SETTINGS: Dict[str, str] = {
    "llm_provider": "openai_compatible",
    "llm_base_url": "https://api.deepseek.com/v1",
    "llm_api_key": "",
    "llm_model": "deepseek-chat",
    "max_threads_per_forum": "3",
    "collab_mode": "0",
    "models_json": "[]",
}

DEFAULT_FORUMS: List[Dict[str, Any]] = [
    {
        "name": "小木虫 · 电化学与电池",
        "source_type": "web_forum",
        "base_url": "https://muchong.com",
        "search_url_template": "",
        "lang": "zh",
        "requires_login": 1,
        "enabled": 1,
        "config_json": "{}",
        "notes": "国内科研实操与应助回帖主力论坛（涵盖扣电组装、浆料匀浆、EIS测试排错）",
    },
    {
        "name": "知乎 · 锂电与电化学工艺",
        "source_type": "web_forum",
        "base_url": "https://www.zhihu.com",
        "search_url_template": "https://www.zhihu.com/search?type=content&q={query}",
        "lang": "zh",
        "requires_login": 1,
        "enabled": 1,
        "config_json": "{}",
        "notes": "电芯研发工艺、化成产气、失效分析与行业深度经验讨论",
    },
    {
        "name": "Google NotebookLM · 我的科研笔记本",
        "source_type": "notebooklm",
        "base_url": "https://notebooklm.google.com",
        "search_url_template": "",
        "lang": "zh",
        "requires_login": 1,
        "enabled": 0,
        "config_json": "{}",
        "notes": "MCP 直连你的 NotebookLM 文献与实验笔记本（点击「配置/绑定笔记本」一键选择启用）",
    },
    {
        "name": "Reddit · r/batteries",
        "source_type": "web_forum",
        "base_url": "https://www.reddit.com/r/batteries/",
        "search_url_template": "https://www.reddit.com/r/batteries/search.json?q={query}&restrict_sr=on&sort=relevance&t=all",
        "lang": "en",
        "requires_login": 0,
        "enabled": 1,
        "config_json": "{}",
        "notes": "国际电池研发、材料体系与电芯故障诊断社区",
    },
    {
        "name": "Reddit · r/electrochemistry",
        "source_type": "web_forum",
        "base_url": "https://www.reddit.com/r/electrochemistry/",
        "search_url_template": "https://www.reddit.com/r/electrochemistry/search.json?q={query}&restrict_sr=on&sort=relevance&t=all",
        "lang": "en",
        "requires_login": 0,
        "enabled": 1,
        "config_json": "{}",
        "notes": "国际电化学表征（EIS交流阻抗、CV、三电极体系、电解液）讨论社区",
    },
]


def init_db() -> None:
    ensure_dirs()
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS forums (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                source_type TEXT DEFAULT 'web_forum',
                base_url TEXT NOT NULL,
                search_url_template TEXT DEFAULT '',
                lang TEXT DEFAULT 'zh',
                requires_login INTEGER DEFAULT 0,
                login_status TEXT DEFAULT 'unverified',
                last_login_at TEXT DEFAULT '',
                enabled INTEGER DEFAULT 1,
                max_results INTEGER DEFAULT 5,
                config_json TEXT DEFAULT '{}',
                notes TEXT DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS threads (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                forum_id INTEGER,
                forum_name TEXT NOT NULL,
                title TEXT NOT NULL,
                url TEXT NOT NULL UNIQUE,
                author TEXT DEFAULT '',
                question_content TEXT DEFAULT '',
                tags TEXT DEFAULT '',
                is_starred INTEGER DEFAULT 0,
                collected_at TEXT NOT NULL,
                FOREIGN KEY (forum_id) REFERENCES forums(id) ON DELETE SET NULL
            );

            CREATE TABLE IF NOT EXISTS replies (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                thread_id INTEGER NOT NULL,
                floor_number INTEGER DEFAULT 1,
                floor_label TEXT NOT NULL,
                author TEXT DEFAULT '',
                content TEXT NOT NULL,
                votes TEXT DEFAULT '',
                direct_url TEXT NOT NULL,
                FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS qa_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                question TEXT NOT NULL,
                research_mode TEXT DEFAULT 'troubleshoot',
                keywords_zh TEXT DEFAULT '',
                keywords_en TEXT DEFAULT '',
                ai_answer TEXT NOT NULL,
                citations_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS lab_notes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                category TEXT DEFAULT '未分类',
                content TEXT NOT NULL,
                user_comment TEXT DEFAULT '',
                source_name TEXT DEFAULT '',
                source_url TEXT DEFAULT '',
                origin TEXT DEFAULT 'self',
                citations_json TEXT DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT DEFAULT ''
            );

            CREATE INDEX IF NOT EXISTS idx_threads_title ON threads(title);
            CREATE INDEX IF NOT EXISTS idx_replies_thread_id ON replies(thread_id);
            CREATE INDEX IF NOT EXISTS idx_lab_notes_cat ON lab_notes(category);
            """
        )

        # Safe non-destructive schema migrations
        forum_cols = {r["name"] for r in conn.execute("PRAGMA table_info(forums)").fetchall()}
        if "source_type" not in forum_cols:
            conn.execute("ALTER TABLE forums ADD COLUMN source_type TEXT DEFAULT 'web_forum'")
        if "config_json" not in forum_cols:
            conn.execute("ALTER TABLE forums ADD COLUMN config_json TEXT DEFAULT '{}'")
        if "max_results" not in forum_cols:
            conn.execute("ALTER TABLE forums ADD COLUMN max_results INTEGER DEFAULT 5")

        qa_cols = {r["name"] for r in conn.execute("PRAGMA table_info(qa_history)").fetchall()}
        if "research_mode" not in qa_cols:
            conn.execute("ALTER TABLE qa_history ADD COLUMN research_mode TEXT DEFAULT 'auto'")

        note_cols = {r["name"] for r in conn.execute("PRAGMA table_info(lab_notes)").fetchall()}
        if "origin" not in note_cols:
            conn.execute("ALTER TABLE lab_notes ADD COLUMN origin TEXT DEFAULT 'self'")
        if "citations_json" not in note_cols:
            conn.execute("ALTER TABLE lab_notes ADD COLUMN citations_json TEXT DEFAULT '[]'")
        if "updated_at" not in note_cols:
            conn.execute("ALTER TABLE lab_notes ADD COLUMN updated_at TEXT DEFAULT ''")

        for k, v in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (k, v)
            )

        # Auto-migrate existing single LLM config into multi-model registry `models_json`
        cur_models_row = conn.execute("SELECT value FROM settings WHERE key = 'models_json'").fetchone()
        cur_models_str = cur_models_row["value"] if cur_models_row else "[]"
        if cur_models_str in ("", "[]"):
            s_map = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM settings").fetchall()}
            if s_map.get("llm_api_key") or s_map.get("llm_provider") == "ollama":
                seed_profile = [
                    {
                        "id": "model_primary",
                        "name": s_map.get("llm_model") or "默认主模型",
                        "provider": s_map.get("llm_provider") or "openai_compatible",
                        "base_url": s_map.get("llm_base_url") or "",
                        "api_key": s_map.get("llm_api_key") or "",
                        "model": s_map.get("llm_model") or "deepseek-chat",
                        "role_text": True,
                        "role_vision": "vl" in (s_map.get("llm_model") or "").lower() or s_map.get("llm_provider") == "gemini",
                        "is_primary": True,
                    }
                ]
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES ('models_json', ?)",
                    (json.dumps(seed_profile, ensure_ascii=False),),
                )

        # Backfill citations_json for any previously saved lab_notes matching qa_history!
        empty_notes = conn.execute(
            "SELECT id, title FROM lab_notes WHERE citations_json IS NULL OR citations_json = '' OR citations_json = '[]'"
        ).fetchall()
        for en in empty_notes:
            t_prefix = (en["title"] or "").strip()[:30]
            if not t_prefix:
                continue
            matched_qa = conn.execute(
                "SELECT citations_json FROM qa_history WHERE question LIKE ? AND citations_json != '[]' ORDER BY id DESC LIMIT 1",
                (t_prefix + "%",),
            ).fetchone()
            if matched_qa and matched_qa["citations_json"]:
                conn.execute(
                    "UPDATE lab_notes SET citations_json = ? WHERE id = ?",
                    (matched_qa["citations_json"], en["id"]),
                )

        count = conn.execute("SELECT COUNT(*) FROM forums").fetchone()[0]
        if count == 0:
            now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            for f in DEFAULT_FORUMS:
                conn.execute(
                    """
                    INSERT INTO forums (name, source_type, base_url, search_url_template, lang, requires_login, enabled, config_json, notes, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        f["name"],
                        f.get("source_type", "web_forum"),
                        f["base_url"],
                        f["search_url_template"],
                        f["lang"],
                        f["requires_login"],
                        f.get("enabled", 1),
                        f.get("config_json", "{}"),
                        f["notes"],
                        now,
                    ),
                )


def get_settings() -> Dict[str, str]:
    with get_conn() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        result = dict(DEFAULT_SETTINGS)
        for r in rows:
            result[r["key"]] = r["value"]
        return result


def update_settings(updates: Dict[str, str]) -> Dict[str, str]:
    with get_conn() as conn:
        for k, v in updates.items():
            if v is not None:
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (k, str(v)),
                )
    return get_settings()


def list_forums(only_enabled: bool = False) -> List[Dict[str, Any]]:
    with get_conn() as conn:
        sql = "SELECT * FROM forums"
        if only_enabled:
            sql += " WHERE enabled = 1"
        sql += " ORDER BY id ASC"
        return [dict(r) for r in conn.execute(sql).fetchall()]


def get_forum(forum_id: int) -> Optional[Dict[str, Any]]:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM forums WHERE id = ?", (forum_id,)).fetchone()
        return dict(row) if row else None


def add_forum(
    name: str,
    base_url: str,
    source_type: str = "web_forum",
    search_url_template: str = "",
    lang: str = "zh",
    requires_login: int = 1,
    enabled: int = 1,
    max_results: int = 5,
    config_json: str = "{}",
    notes: str = "",
) -> Dict[str, Any]:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    clean_max = max(1, int(max_results or 5))
    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO forums (name, source_type, base_url, search_url_template, lang, requires_login, enabled, max_results, config_json, notes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                name.strip(),
                source_type.strip() or "web_forum",
                base_url.strip(),
                search_url_template.strip(),
                lang,
                int(bool(requires_login)),
                int(bool(enabled)),
                clean_max,
                config_json or "{}",
                notes.strip(),
                now,
            ),
        )
        forum_id = cur.lastrowid
        row = conn.execute("SELECT * FROM forums WHERE id = ?", (forum_id,)).fetchone()
        return dict(row)


def update_forum(forum_id: int, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    allowed = {
        "name",
        "source_type",
        "base_url",
        "search_url_template",
        "lang",
        "requires_login",
        "login_status",
        "last_login_at",
        "enabled",
        "max_results",
        "config_json",
        "notes",
    }
    updates = {k: v for k, v in fields.items() if k in allowed}
    if not updates:
        return get_forum(forum_id)
    cols = ", ".join(f"{k} = ?" for k in updates.keys())
    vals = list(updates.values()) + [forum_id]
    with get_conn() as conn:
        conn.execute(f"UPDATE forums SET {cols} WHERE id = ?", vals)
        row = conn.execute("SELECT * FROM forums WHERE id = ?", (forum_id,)).fetchone()
        return dict(row) if row else None


def delete_forum(forum_id: int) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM forums WHERE id = ?", (forum_id,))
        return cur.rowcount > 0


def save_thread_with_replies(
    forum_id: Optional[int],
    forum_name: str,
    title: str,
    url: str,
    author: str,
    question_content: str,
    replies: List[Dict[str, Any]],
    tags: str = "",
) -> int:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    clean_url = url.strip()
    with get_conn() as conn:
        existing = conn.execute(
            "SELECT id FROM threads WHERE url = ?", (clean_url,)
        ).fetchone()
        if existing:
            thread_id = existing["id"]
            conn.execute(
                """
                UPDATE threads
                SET forum_id = COALESCE(?, forum_id),
                    forum_name = ?,
                    title = ?,
                    author = CASE WHEN ? != '' THEN ? ELSE author END,
                    question_content = CASE WHEN ? != '' THEN ? ELSE question_content END,
                    tags = CASE WHEN ? != '' THEN ? ELSE tags END,
                    collected_at = ?
                WHERE id = ?
                """,
                (
                    forum_id,
                    forum_name,
                    title,
                    author,
                    author,
                    question_content,
                    question_content,
                    tags,
                    tags,
                    now,
                    thread_id,
                ),
            )
            if replies:
                conn.execute("DELETE FROM replies WHERE thread_id = ?", (thread_id,))
        else:
            cur = conn.execute(
                """
                INSERT INTO threads (forum_id, forum_name, title, url, author, question_content, tags, collected_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (forum_id, forum_name, title, clean_url, author, question_content, tags, now),
            )
            thread_id = cur.lastrowid

        for idx, rep in enumerate(replies, start=1):
            content = (rep.get("content") or "").strip()
            if not content:
                continue
            conn.execute(
                """
                INSERT INTO replies (thread_id, floor_number, floor_label, author, content, votes, direct_url)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    thread_id,
                    rep.get("floor_number", idx),
                    rep.get("floor_label") or f"{idx}楼",
                    rep.get("author") or "",
                    content,
                    str(rep.get("votes") or ""),
                    rep.get("direct_url") or clean_url,
                ),
            )
        return thread_id


def search_local_experience(keywords: List[str], limit: int = 12) -> List[Dict[str, Any]]:
    """
    Searches local SQLite vault with strict relevance filtering so unrelated topics
    (e.g. EIS posts when asking about LFP doping) are never mixed in!
    """
    generic_words = {"锂电", "锂电池", "电池", "正极", "负极", "材料", "实验", "battery", "lithium", "cell"}
    specific_kws = [k.strip().lower() for k in keywords if k and len(k.strip()) >= 2 and k.strip().lower() not in generic_words]
    fallback_kws = [k.strip().lower() for k in keywords if k and len(k.strip()) >= 2]
    target_kws = specific_kws if specific_kws else fallback_kws

    if not target_kws:
        return []

    min_distinct_hits = 2 if len(target_kws) >= 2 else 1

    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT
                r.id AS reply_id,
                r.floor_number,
                r.floor_label,
                r.author AS reply_author,
                r.content AS reply_content,
                r.votes,
                r.direct_url,
                t.id AS thread_id,
                t.forum_name,
                t.title AS thread_title,
                t.url AS thread_url,
                t.question_content,
                t.is_starred,
                t.collected_at
            FROM replies r
            JOIN threads t ON r.thread_id = t.id
            ORDER BY t.is_starred DESC, t.id DESC, r.floor_number ASC
            """
        ).fetchall()

    scored = []
    for r in rows:
        d = dict(r)
        haystack_title = f"{d['thread_title']} {d['question_content']}".lower()
        haystack_reply = d["reply_content"].lower()
        score = 0
        distinct_hits = 0
        for kw in target_kws:
            in_t = kw in haystack_title
            in_r = kw in haystack_reply
            if in_t or in_r:
                distinct_hits += 1
            if in_t:
                score += 4
            if in_r:
                score += 2
        if distinct_hits >= min_distinct_hits and score >= 4:
            d["_score"] = score + (2 if d.get("is_starred") else 0)
            scored.append(d)

    scored.sort(key=lambda x: (x["_score"], len(x["reply_content"])), reverse=True)
    return scored[:limit]


def list_threads(search_text: str = "", starred_only: bool = False, limit: int = 100) -> List[Dict[str, Any]]:
    with get_conn() as conn:
        params: List[Any] = []
        where_clauses = []
        if starred_only:
            where_clauses.append("t.is_starred = 1")
        if search_text.strip():
            q = f"%{search_text.strip()}%"
            where_clauses.append(
                "(t.title LIKE ? OR t.question_content LIKE ? OR t.forum_name LIKE ? OR EXISTS (SELECT 1 FROM replies r WHERE r.thread_id = t.id AND r.content LIKE ?))"
            )
            params.extend([q, q, q, q])

        where_sql = ("WHERE " + " AND ".join(where_clauses)) if where_clauses else ""
        threads = conn.execute(
            f"SELECT * FROM threads t {where_sql} ORDER BY t.is_starred DESC, t.collected_at DESC LIMIT ?",
            params + [limit],
        ).fetchall()

        result = []
        for t in threads:
            td = dict(t)
            reps = conn.execute(
                "SELECT * FROM replies WHERE thread_id = ? ORDER BY floor_number ASC",
                (td["id"],),
            ).fetchall()
            td["replies"] = [dict(r) for r in reps]
            result.append(td)
        return result


def toggle_thread_star(thread_id: int) -> Optional[int]:
    with get_conn() as conn:
        row = conn.execute("SELECT is_starred FROM threads WHERE id = ?", (thread_id,)).fetchone()
        if not row:
            return None
        new_val = 0 if row["is_starred"] else 1
        conn.execute("UPDATE threads SET is_starred = ? WHERE id = ?", (new_val, thread_id))
        return new_val


def delete_thread(thread_id: int) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM threads WHERE id = ?", (thread_id,))
        return cur.rowcount > 0


def save_qa_history(
    question: str,
    keywords_zh: str,
    keywords_en: str,
    ai_answer: str,
    citations: List[Dict[str, Any]],
    research_mode: str = "troubleshoot",
) -> int:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    clean_q = question.strip()
    with get_conn() as conn:
        # Replace exact duplicate recent question in same mode to keep history uncluttered
        conn.execute(
            "DELETE FROM qa_history WHERE question = ? AND research_mode = ?",
            (clean_q, research_mode),
        )
        cur = conn.execute(
            """
            INSERT INTO qa_history (question, research_mode, keywords_zh, keywords_en, ai_answer, citations_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                clean_q,
                research_mode,
                keywords_zh,
                keywords_en,
                ai_answer,
                json.dumps(citations, ensure_ascii=False),
                now,
            ),
        )
        return cur.lastrowid


def list_qa_history(limit: int = 35) -> List[Dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM qa_history ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["citations"] = json.loads(d.pop("citations_json") or "[]")
            except Exception:
                d["citations"] = []
            out.append(d)
        return out


def delete_qa_history(qa_id: int) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM qa_history WHERE id = ?", (qa_id,))
        return cur.rowcount > 0


# ---------------------------------------------------------------------------
# Lab Notes (实验避坑与配方笔记簿)
# ---------------------------------------------------------------------------


def add_lab_note(
    title: str,
    category: str,
    content: str,
    user_comment: str = "",
    source_name: str = "",
    source_url: str = "",
    origin: str = "self",
    citations: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    c_json = json.dumps(citations or [], ensure_ascii=False)
    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO lab_notes (title, category, content, user_comment, source_name, source_url, origin, citations_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                title.strip(),
                category.strip() or "未分类",
                content.strip(),
                user_comment.strip(),
                source_name.strip(),
                source_url.strip(),
                origin if origin in ("self", "imported") else "self",
                c_json,
                now,
                now,
            ),
        )
        row = conn.execute("SELECT * FROM lab_notes WHERE id = ?", (cur.lastrowid,)).fetchone()
        return _hydrate_note(dict(row))


def _hydrate_note(d: Dict[str, Any]) -> Dict[str, Any]:
    try:
        d["citations"] = json.loads(d.pop("citations_json", "[]") or "[]")
    except Exception:
        d["citations"] = []
    d["origin"] = d.get("origin") or "self"
    return d


def update_lab_note(note_id: int, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    allowed = {"title", "category", "content", "user_comment", "source_name", "source_url"}
    updates = {k: str(v).strip() for k, v in fields.items() if k in allowed and v is not None}
    if not updates:
        with get_conn() as conn:
            r = conn.execute("SELECT * FROM lab_notes WHERE id = ?", (note_id,)).fetchone()
            return _hydrate_note(dict(r)) if r else None

    updates["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    cols = ", ".join(f"{k} = ?" for k in updates.keys())
    vals = list(updates.values()) + [note_id]
    with get_conn() as conn:
        conn.execute(f"UPDATE lab_notes SET {cols} WHERE id = ?", vals)
        row = conn.execute("SELECT * FROM lab_notes WHERE id = ?", (note_id,)).fetchone()
        return _hydrate_note(dict(row)) if row else None


def list_lab_notes(category: str = "", search_text: str = "") -> List[Dict[str, Any]]:
    with get_conn() as conn:
        clauses = []
        params: List[Any] = []
        if category.strip():
            clauses.append("category = ?")
            params.append(category.strip())
        if search_text.strip():
            q = f"%{search_text.strip()}%"
            clauses.append("(title LIKE ? OR content LIKE ? OR user_comment LIKE ? OR category LIKE ?)")
            params.extend([q, q, q, q])
        where_sql = ("WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = conn.execute(
            f"SELECT * FROM lab_notes {where_sql} ORDER BY id DESC", params
        ).fetchall()
        return [_hydrate_note(dict(r)) for r in rows]


def list_note_categories() -> List[str]:
    defaults = ["扣电与软包组装", "浆料匀浆与涂布", "电解液与化成产气", "电化学表征", "排错与机理"]
    with get_conn() as conn:
        rows = conn.execute("SELECT DISTINCT category FROM lab_notes WHERE category != '' ORDER BY category ASC").fetchall()
        custom = [r["category"] for r in rows]
    merged: List[str] = []
    for c in custom + defaults:
        if c and c not in merged:
            merged.append(c)
    return merged


def delete_lab_note(note_id: int) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM lab_notes WHERE id = ?", (note_id,))
        return cur.rowcount > 0


def get_stats() -> Dict[str, int]:
    with get_conn() as conn:
        forums_count = conn.execute("SELECT COUNT(*) FROM forums WHERE enabled = 1").fetchone()[0]
        threads_count = conn.execute("SELECT COUNT(*) FROM threads").fetchone()[0]
        replies_count = conn.execute("SELECT COUNT(*) FROM replies").fetchone()[0]
        qa_count = conn.execute("SELECT COUNT(*) FROM qa_history").fetchone()[0]
        notes_count = conn.execute("SELECT COUNT(*) FROM lab_notes").fetchone()[0]
        return {
            "forums_count": forums_count,
            "threads_count": threads_count,
            "replies_count": replies_count,
            "qa_count": qa_count,
            "notes_count": notes_count,
        }
