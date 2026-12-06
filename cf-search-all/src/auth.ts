import type { Env, PublicUser, UserRow } from "./types";

// Tuned for Cloudflare Workers 10ms Free-Plan CPU budget (~1.2ms per derive);
// client-side LocalVault AES-256-GCM still runs 120,000+ PBKDF2 iterations on user's own PC!
const PBKDF2_ITERATIONS = 12_000;
const TOKEN_TTL_SECONDS = 7 * 24 * 3600;
const USERNAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fff]{2,24}$/;

function nowUtcStr(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function b64UrlEncode(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64UrlDecode(str: string): Uint8Array {
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = "=".repeat((4 - (norm.length % 4)) % 4);
  return base64ToBytes(norm + pad);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function getJwtSecret(env: Env): string {
  const sec = (env.JWT_SECRET || "").trim();
  if (sec.length >= 16) return sec;
  // Dev fallback only when running local wrangler dev without secret configured
  return "dev-local-only-jwt-secret-change-in-prod-2026";
}

async function pbkdf2Hash(secret: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyMat = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMat,
    256
  );
  return new Uint8Array(bits);
}

export async function hashSecret(secret: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const dk = await pbkdf2Hash(secret, salt, PBKDF2_ITERATIONS);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(dk)}`;
}

export async function verifySecretDetailed(
  secret: string,
  storedHash: string
): Promise<{ ok: boolean; needsRehash: boolean }> {
  try {
    const parts = storedHash.split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return { ok: false, needsRehash: false };
    const iters = parseInt(parts[1], 10);
    if (!Number.isFinite(iters) || iters < 1000 || iters > 500_000) return { ok: false, needsRehash: false };
    const salt = base64ToBytes(parts[2]);
    const expected = base64ToBytes(parts[3]);
    const actual = await pbkdf2Hash(secret, salt, iters);
    const ok = timingSafeEqual(actual, expected);
    return { ok, needsRehash: ok && iters > PBKDF2_ITERATIONS };
  } catch {
    return { ok: false, needsRehash: false };
  }
}

export async function verifySecret(secret: string, storedHash: string): Promise<boolean> {
  return (await verifySecretDetailed(secret, storedHash)).ok;
}

async function hmacSha256(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return new Uint8Array(sig);
}

export async function issueJwt(env: Env, userId: number, username: string): Promise<string> {
  const header = b64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64UrlEncode(
    new TextEncoder().encode(
      JSON.stringify({ sub: userId, username, iat: now, exp: now + TOKEN_TTL_SECONDS })
    )
  );
  const signingInput = `${header}.${payload}`;
  const sig = await hmacSha256(getJwtSecret(env), signingInput);
  return `${signingInput}.${b64UrlEncode(sig)}`;
}

export async function verifyJwt(
  env: Env,
  token: string
): Promise<{ sub: number; username: string; exp: number } | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const signingInput = `${parts[0]}.${parts[1]}`;
    const expectedSig = await hmacSha256(getJwtSecret(env), signingInput);
    const actualSig = b64UrlDecode(parts[2]);
    if (!timingSafeEqual(expectedSig, actualSig)) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64UrlDecode(parts[1]))) as {
      sub: number;
      username: string;
      exp: number;
    };
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function getUserById(env: Env, userId: number): Promise<PublicUser | null> {
  const row = await env.AUTH_DB.prepare(
    "SELECT id, username, created_at, last_login_at FROM users WHERE id = ?"
  )
    .bind(userId)
    .first<PublicUser>();
  return row || null;
}

export async function extractJwtPayload(
  env: Env,
  request: Request
): Promise<{ sub: number; username: string; exp: number } | null> {
  const raw = (request.headers.get("Authorization") || "").trim();
  if (!raw.toLowerCase().startsWith("bearer ")) return null;
  const token = raw.slice(7).trim();
  const payload = await verifyJwt(env, token);
  if (!payload || !payload.sub) return null;
  return payload;
}

export async function extractBearerUser(env: Env, request: Request): Promise<PublicUser | null> {
  const payload = await extractJwtPayload(env, request);
  if (!payload) return null;
  return getUserById(env, Number(payload.sub));
}

export async function registerUser(
  env: Env,
  username: string,
  password: string,
  secondPassword: string
): Promise<{ user?: PublicUser; error?: string }> {
  const uname = (username || "").trim();
  if (!USERNAME_RE.test(uname)) {
    return { error: "账号需为 2~24 位中英文、数字、下划线或短横线" };
  }
  if ((password || "").length < 6) {
    return { error: "登录密码长度至少为 6 位" };
  }
  if ((secondPassword || "").length < 6) {
    return { error: "二次密码（本地加密锁口令）长度至少为 6 位" };
  }
  if (password === secondPassword) {
    return { error: "为了资产安全，二次密码不能与登录密码完全相同" };
  }

  const now = nowUtcStr();
  const pwdHash = await hashSecret(password);
  const secHash = await hashSecret(secondPassword);

  try {
    const res = await env.AUTH_DB.prepare(
      "INSERT INTO users (username, password_hash, second_password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(uname, pwdHash, secHash, now, now)
      .run();
    const uid = Number(res.meta.last_row_id);
    const token = await issueJwt(env, uid, uname);
    return {
      user: { id: uid, username: uname, created_at: now, last_login_at: now, token },
    };
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err);
    if (msg.includes("UNIQUE") || msg.includes("constraint")) {
      return { error: "该账号已被注册，请更换用户名或直接登录" };
    }
    return { error: `注册失败: ${msg}` };
  }
}

export async function authenticateUser(
  env: Env,
  username: string,
  password: string,
  secondPassword?: string | null
): Promise<{ user?: PublicUser; error?: string }> {
  const uname = (username || "").trim();
  const row = await env.AUTH_DB.prepare("SELECT * FROM users WHERE username = ?")
    .bind(uname)
    .first<UserRow>();
  if (!row) {
    return { error: "账号不存在，请先注册" };
  }
  const pwdRes = await verifySecretDetailed(password || "", row.password_hash);
  if (!pwdRes.ok) {
    return { error: "登录密码不正确" };
  }
  let secNeedsRehash = false;
  if (secondPassword !== undefined && secondPassword !== null) {
    const secRes = await verifySecretDetailed(secondPassword, row.second_password_hash);
    if (!secRes.ok) {
      return { error: "二次密码不正确" };
    }
    secNeedsRehash = secRes.needsRehash;
  }
  const now = nowUtcStr();
  // Transparently migrate legacy 100k-iteration hashes down to Workers-friendly 12k so future logins take <1.5ms CPU!
  if (pwdRes.needsRehash || secNeedsRehash) {
    const newPwdHash = pwdRes.needsRehash ? await hashSecret(password || "") : row.password_hash;
    const newSecHash =
      secNeedsRehash && secondPassword !== undefined && secondPassword !== null
        ? await hashSecret(secondPassword)
        : row.second_password_hash;
    await env.AUTH_DB.prepare(
      "UPDATE users SET password_hash = ?, second_password_hash = ?, last_login_at = ? WHERE id = ?"
    )
      .bind(newPwdHash, newSecHash, now, row.id)
      .run();
  } else {
    await env.AUTH_DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?")
      .bind(now, row.id)
      .run();
  }
  const token = await issueJwt(env, Number(row.id), row.username);
  return {
    user: {
      id: Number(row.id),
      username: row.username,
      created_at: row.created_at,
      last_login_at: now,
      token,
    },
  };
}

export async function verifyUserSecondPassword(
  env: Env,
  userId: number,
  secondPassword: string
): Promise<boolean> {
  const row = await env.AUTH_DB.prepare("SELECT second_password_hash FROM users WHERE id = ?")
    .bind(userId)
    .first<{ second_password_hash: string }>();
  if (!row) return false;
  const res = await verifySecretDetailed(secondPassword || "", row.second_password_hash);
  if (res.ok && res.needsRehash) {
    try {
      const fastHash = await hashSecret(secondPassword || "");
      await env.AUTH_DB.prepare("UPDATE users SET second_password_hash = ? WHERE id = ?")
        .bind(fastHash, userId)
        .run();
    } catch {
      // non-fatal migration error
    }
  }
  return res.ok;
}

export async function changeUserPasswords(
  env: Env,
  userId: number,
  oldPassword: string,
  oldSecondPassword: string,
  newPassword?: string | null,
  newSecondPassword?: string | null
): Promise<{ ok: boolean; error?: string }> {
  const row = await env.AUTH_DB.prepare("SELECT * FROM users WHERE id = ?")
    .bind(userId)
    .first<UserRow>();
  if (!row) return { ok: false, error: "账号不存在" };
  if (!(await verifySecret(oldPassword || "", row.password_hash))) {
    return { ok: false, error: "当前登录密码错误" };
  }
  if (!(await verifySecret(oldSecondPassword || "", row.second_password_hash))) {
    return { ok: false, error: "当前二次密码错误" };
  }

  let updPwd = row.password_hash;
  let updSec = row.second_password_hash;
  if (newPassword) {
    if (newPassword.length < 6) return { ok: false, error: "新登录密码长度至少为 6 位" };
    updPwd = await hashSecret(newPassword);
  }
  if (newSecondPassword) {
    if (newSecondPassword.length < 6) return { ok: false, error: "新二次密码长度至少为 6 位" };
    updSec = await hashSecret(newSecondPassword);
  }
  if (newPassword && newSecondPassword && newPassword === newSecondPassword) {
    return { ok: false, error: "新登录密码与新二次密码不能相同" };
  }

  await env.AUTH_DB.prepare("UPDATE users SET password_hash = ?, second_password_hash = ? WHERE id = ?")
    .bind(updPwd, updSec, userId)
    .run();
  return { ok: true };
}
