import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from .database import DATA_DIR, ensure_dirs

AUTH_DB_PATH = DATA_DIR / "auth_d1_local.db"
JWT_SECRET_PATH = DATA_DIR / ".jwt_secret"

PBKDF2_ITERATIONS = 100_000
TOKEN_TTL_SECONDS = 7 * 24 * 3600  # 7 days

USERNAME_RE = re.compile(r"^[A-Za-z0-9_\-\u4e00-\u9fff]{2,24}$")


def _get_jwt_secret() -> bytes:
    env_sec = os.environ.get("JWT_SECRET", "").strip()
    if env_sec:
        return env_sec.encode("utf-8")
    ensure_dirs()
    if JWT_SECRET_PATH.exists():
        raw = JWT_SECRET_PATH.read_text(encoding="utf-8").strip()
        if len(raw) >= 32:
            return raw.encode("utf-8")
    new_sec = secrets.token_urlsafe(48)
    JWT_SECRET_PATH.write_text(new_sec, encoding="utf-8")
    return new_sec.encode("utf-8")


def get_auth_conn() -> sqlite3.Connection:
    ensure_dirs()
    conn = sqlite3.connect(str(AUTH_DB_PATH), timeout=10.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    return conn


def init_auth_db() -> None:
    """
    Mirrors Cloudflare D1 `0001_init_users.sql` schema 1:1 so Stage 2 migration to
    Cloudflare D1 requires zero schema changes. Stores ONLY identity hashes — ZERO user content.
    """
    with get_auth_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                second_password_hash TEXT NOT NULL,
                created_at TEXT NOT NULL,
                last_login_at TEXT DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
            """
        )


def hash_secret(secret: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", secret.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"


def verify_secret(secret: str, stored_hash: str) -> bool:
    try:
        algo, iters_s, salt_b64, dk_b64 = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        iters = int(iters_s)
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(dk_b64)
        actual = hashlib.pbkdf2_hmac("sha256", secret.encode("utf-8"), salt, iters)
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(s: str) -> bytes:
    pad = "=" * ((4 - len(s) % 4) % 4)
    return base64.urlsafe_b64decode(s + pad)


def issue_jwt(user_id: int, username: str) -> str:
    header = _b64url_encode(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    now = int(time.time())
    payload_obj = {"sub": user_id, "username": username, "iat": now, "exp": now + TOKEN_TTL_SECONDS}
    payload = _b64url_encode(json.dumps(payload_obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = hmac.new(_get_jwt_secret(), signing_input, hashlib.sha256).digest()
    return f"{header}.{payload}.{_b64url_encode(sig)}"


def verify_jwt(token: str) -> Optional[Dict[str, Any]]:
    if not token or token.count(".") != 2:
        return None
    try:
        header_b64, payload_b64, sig_b64 = token.split(".", 2)
        signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
        expected_sig = hmac.new(_get_jwt_secret(), signing_input, hashlib.sha256).digest()
        actual_sig = _b64url_decode(sig_b64)
        if not hmac.compare_digest(expected_sig, actual_sig):
            return None
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        if int(payload.get("exp") or 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


def register_user(username: str, password: str, second_password: str) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    uname = (username or "").strip()
    if not USERNAME_RE.match(uname):
        return None, "账号需为 2~24 位中英文、数字、下划线或短横线"
    if len(password or "") < 6:
        return None, "登录密码长度至少为 6 位"
    if len(second_password or "") < 6:
        return None, "二次密码（本地加密锁口令）长度至少为 6 位"
    if password == second_password:
        return None, "为了资产安全，二次密码不能与登录密码完全相同"

    init_auth_db()
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    pwd_h = hash_secret(password)
    sec_h = hash_secret(second_password)

    try:
        with get_auth_conn() as conn:
            cur = conn.execute(
                """
                INSERT INTO users (username, password_hash, second_password_hash, created_at, last_login_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (uname, pwd_h, sec_h, now, now),
            )
            uid = int(cur.lastrowid)
        token = issue_jwt(uid, uname)
        return {"id": uid, "username": uname, "created_at": now, "token": token}, None
    except sqlite3.IntegrityError:
        return None, "该账号已被注册，请更换用户名或直接登录"
    except Exception as exc:
        return None, f"注册失败: {exc}"


def authenticate_user(
    username: str, password: str, second_password: Optional[str] = None
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    uname = (username or "").strip()
    init_auth_db()
    with get_auth_conn() as conn:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (uname,)).fetchone()
        if not row:
            return None, "账号不存在，请先注册"
        if not verify_secret(password or "", row["password_hash"]):
            return None, "登录密码不正确"
        if second_password is not None and not verify_secret(second_password, row["second_password_hash"]):
            return None, "二次密码不正确"
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        conn.execute("UPDATE users SET last_login_at = ? WHERE id = ?", (now, row["id"]))
        token = issue_jwt(int(row["id"]), row["username"])
        return {
            "id": int(row["id"]),
            "username": row["username"],
            "created_at": row["created_at"],
            "last_login_at": now,
            "token": token,
        }, None


def verify_user_second_password(user_id: int, second_password: str) -> bool:
    init_auth_db()
    with get_auth_conn() as conn:
        row = conn.execute("SELECT second_password_hash FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            return False
        return verify_secret(second_password or "", row["second_password_hash"])


def change_user_passwords(
    user_id: int,
    old_password: str,
    old_second_password: str,
    new_password: Optional[str] = None,
    new_second_password: Optional[str] = None,
) -> Tuple[bool, Optional[str]]:
    init_auth_db()
    with get_auth_conn() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            return False, "账号不存在"
        if not verify_secret(old_password or "", row["password_hash"]):
            return False, "当前登录密码错误"
        if not verify_secret(old_second_password or "", row["second_password_hash"]):
            return False, "当前二次密码错误"

        upd_pwd = row["password_hash"]
        upd_sec = row["second_password_hash"]
        if new_password:
            if len(new_password) < 6:
                return False, "新登录密码长度至少为 6 位"
            upd_pwd = hash_secret(new_password)
        if new_second_password:
            if len(new_second_password) < 6:
                return False, "新二次密码长度至少为 6 位"
            upd_sec = hash_secret(new_second_password)
        if new_password and new_second_password and new_password == new_second_password:
            return False, "新登录密码与新二次密码不能相同"

        conn.execute(
            "UPDATE users SET password_hash = ?, second_password_hash = ? WHERE id = ?",
            (upd_pwd, upd_sec, user_id),
        )
    return True, None


def get_user_by_id(user_id: int) -> Optional[Dict[str, Any]]:
    init_auth_db()
    with get_auth_conn() as conn:
        row = conn.execute(
            "SELECT id, username, created_at, last_login_at FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        return dict(row) if row else None
