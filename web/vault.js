/* =========================================================================
 * LocalVault — Local-First Encrypted Folder Archive Engine
 * Uses File System Access API (Chrome/Edge) + Web Crypto PBKDF2/AES-256-GCM
 * with automatic IndexedDB fallback for non-Chromium browsers.
 * Zero user research data, API keys, or cookies are ever persisted on server!
 * ========================================================================= */

(() => {
  const IDB_NAME = "ecg_local_vault_db";
  const IDB_VERSION = 1;
  const STORE_HANDLES = "dir_handles";
  const STORE_FALLBACK = "fallback_files";

  function openIdb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_HANDLES)) {
          db.createObjectStore(STORE_HANDLES);
        }
        if (!db.objectStoreNames.contains(STORE_FALLBACK)) {
          db.createObjectStore(STORE_FALLBACK);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB 打开失败"));
    });
  }

  async function idbGet(storeName, key) {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbSet(storeName, key, val) {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const req = tx.objectStore(storeName).put(val, key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbDelete(storeName, key) {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const req = tx.objectStore(storeName).delete(key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  }

  function bytesToB64(bytes) {
    let bin = "";
    const arr = new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) {
      bin += String.fromCharCode(arr[i]);
    }
    return btoa(bin);
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  async function deriveAesKey(secondPassword, saltBytes, iterations = 100000) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey(
      "raw",
      enc.encode(secondPassword),
      { name: "PBKDF2" },
      false,
      ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: saltBytes,
        iterations,
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function encryptJson(obj, secondPassword) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(secondPassword, salt, 100000);
    const plainBytes = new TextEncoder().encode(JSON.stringify(obj));
    const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plainBytes);
    return {
      v: 1,
      alg: "PBKDF2-SHA256+AES-256-GCM",
      iter: 100000,
      salt: bytesToB64(salt),
      iv: bytesToB64(iv),
      ciphertext: bytesToB64(new Uint8Array(cipherBuf)),
      updated_at: new Date().toISOString(),
    };
  }

  async function decryptJson(encObj, secondPassword) {
    if (!encObj || !encObj.ciphertext || !encObj.salt || !encObj.iv) {
      return null;
    }
    const salt = b64ToBytes(encObj.salt);
    const iv = b64ToBytes(encObj.iv);
    const cipherBytes = b64ToBytes(encObj.ciphertext);
    const key = await deriveAesKey(secondPassword, salt, Number(encObj.iter || 100000));
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipherBytes);
    const plainText = new TextDecoder().decode(plainBuf);
    return JSON.parse(plainText);
  }

  function todayDateStr() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function nowStampStr() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fileSafeSlug(text) {
    return String(text || "record")
      .replace(/[\\/:*?"<>|\r\n\t]+/g, "_")
      .replace(/\s+/g, "_")
      .slice(0, 36)
      .replace(/^_+|_+$/g, "") || "record";
  }

  function getDefaultForums() {
    return [
      {
        id: 1,
        name: "小木虫 · 学术与技术论坛",
        source_type: "web_forum",
        base_url: "https://muchong.com",
        search_url_template: "https://muchong.com/bbs/search.php?wd={query}",
        lang: "zh",
        requires_login: 0,
        enabled: 1,
        max_results: 5,
        config_json: "{}",
        notes: "小木虫科研与工程讨论帖（纯 HTTP 极速采集）",
      },
      {
        id: 2,
        name: "知乎 · 问答与深度专栏",
        source_type: "web_forum",
        base_url: "https://www.zhihu.com",
        search_url_template: "https://www.zhihu.com/search?type=content&q={query}",
        lang: "zh",
        requires_login: 1,
        enabled: 1,
        max_results: 5,
        config_json: "{}",
        notes: "建议同步您的知乎登录态以解锁完整高赞回答与专栏全文",
      },
      {
        id: 3,
        name: "小红书 · 经验笔记与实测分享",
        source_type: "web_forum",
        base_url: "https://www.xiaohongshu.com",
        search_url_template: "https://www.xiaohongshu.com/search_result?keyword={query}&source=web_search_result_notes",
        lang: "zh",
        requires_login: 1,
        enabled: 1,
        max_results: 5,
        config_json: "{}",
        notes: "安装极简浏览器伴侣后可自动采集小红书笔记正文与评论区经验",
      },
      {
        id: 4,
        name: "Reddit · 英文全站讨论",
        source_type: "web_forum",
        base_url: "https://www.reddit.com",
        search_url_template: "https://www.reddit.com/search.json?q={query}&sort=relevance",
        lang: "en",
        requires_login: 0,
        enabled: 0,
        max_results: 5,
        config_json: "{}",
        notes: "英文社区讨论与经验检索（免登录直采，也可自行添加任意 r/子版块）",
      },
      {
        id: 5,
        name: "Google NotebookLM · 个人知识库",
        source_type: "notebooklm",
        base_url: "https://notebooklm.google.com",
        search_url_template: "",
        lang: "zh",
        requires_login: 1,
        enabled: 1,
        max_results: 3,
        config_json: "{}",
        notes: "同步您的 Google 登录态后，仅检索您自己的笔记本内容",
      },
    ];
  }

  // --- Async bridge helper for Android native SAF Vault (window.AndroidVault) ---
  const _androidVaultPending = new Map();
  window.__WCF_VAULT_RESOLVE__ = function (reqId, ok, payload, isJsonEncoded = false) {
    const entry = _androidVaultPending.get(reqId);
    if (!entry) return;
    clearTimeout(entry.timer);
    _androidVaultPending.delete(reqId);
    if (ok) {
      if (isJsonEncoded && typeof payload === "string") {
        try {
          entry.resolve(JSON.parse(payload));
        } catch (_parseErr) {
          entry.reject(new Error("本地文件夹返回数据格式无效"));
        }
      } else {
        entry.resolve(payload);
      }
    } else {
      entry.reject(new Error(typeof payload === "string" ? payload : (payload && payload.error) || "本地文件夹操作失败"));
    }
  };

  function hasAndroidVault() {
    return typeof window !== "undefined" && Boolean(window.AndroidVault && typeof window.AndroidVault.call === "function");
  }

  function callAndroidVault(method, payload = {}, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      if (!hasAndroidVault()) {
        reject(new Error("当前环境不支持 Android SAF 目录桥接"));
        return;
      }
      const reqId = `av_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      const timer = setTimeout(() => {
        _androidVaultPending.delete(reqId);
        reject(new Error(`手机文件夹操作超时 (${method})`));
      }, timeoutMs);
      _androidVaultPending.set(reqId, { resolve, reject, timer });
      try {
        window.AndroidVault.call(reqId, method, JSON.stringify(payload || {}));
      } catch (err) {
        clearTimeout(timer);
        _androidVaultPending.delete(reqId);
        reject(err);
      }
    });
  }

  // --- Zero-dependency standard ZIP (STORE + DEFLATE-RAW via Web Streams) ---
  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  async function deflateRawBytes(rawBytes) {
    if (typeof CompressionStream === "undefined" || rawBytes.length < 128) {
      return { method: 0, data: rawBytes };
    }
    try {
      const cs = new CompressionStream("deflate-raw");
      const writer = cs.writable.getWriter();
      writer.write(rawBytes);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      const comp = new Uint8Array(buf);
      if (comp.length < rawBytes.length) {
        return { method: 8, data: comp };
      }
    } catch (_e) {
      // fallback to STORE
    }
    return { method: 0, data: rawBytes };
  }

  async function inflateRawBytes(compBytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("当前浏览器不支持解压 DEFLATE 格式 ZIP，请升级 Chrome / Edge / WebView");
    }
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(compBytes);
    writer.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  }

  function sanitizeZipRelPath(rawName) {
    const norm = String(rawName || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .trim();
    if (!norm || norm.endsWith("/")) return null;
    const parts = norm.split("/").filter(Boolean);
    if (!parts.length) return null;
    for (const seg of parts) {
      if (seg === "." || seg === ".." || seg.includes("\0")) return null;
    }
    return parts;
  }

  async function buildZipUint8(entries) {
    const enc = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const item of entries) {
      const nameBytes = enc.encode(item.name);
      const rawBytes = item.bytes instanceof Uint8Array ? item.bytes : enc.encode(String(item.text ?? ""));
      const crc = crc32(rawBytes);
      const { method, data: compBytes } = await deflateRawBytes(rawBytes);

      const lh = new Uint8Array(30);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, method, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, compBytes.length, true);
      lv.setUint32(22, rawBytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      localParts.push(lh, nameBytes, compBytes);

      const ch = new Uint8Array(46);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, method, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, compBytes.length, true);
      cv.setUint32(24, rawBytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      centralParts.push(ch, nameBytes);

      offset += 30 + nameBytes.length + compBytes.length;
    }

    let centralLen = 0;
    for (const p of centralParts) centralLen += p.length;
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralLen, true);
    ev.setUint32(16, offset, true);

    const out = new Uint8Array(offset + centralLen + 22);
    let pos = 0;
    for (const p of localParts) { out.set(p, pos); pos += p.length; }
    for (const p of centralParts) { out.set(p, pos); pos += p.length; }
    out.set(eocd, pos);
    return out;
  }

  async function parseZipUint8(bufInput) {
    const bytes = bufInput instanceof Uint8Array ? bufInput : new Uint8Array(bufInput);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Find EOCD signature from end
    let eocdOff = -1;
    const minOff = Math.max(0, bytes.length - 65558);
    for (let i = bytes.length - 22; i >= minOff; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocdOff = i;
        break;
      }
    }
    if (eocdOff < 0) throw new Error("无效的 ZIP 存档文件（未找到中央目录）");

    const entryCount = dv.getUint16(eocdOff + 10, true);
    const cdOffset = dv.getUint32(eocdOff + 16, true);
    if (entryCount > 10000 || cdOffset >= bytes.length) {
      throw new Error("ZIP 存档目录超出允许范围或已损坏");
    }
    const dec = new TextDecoder("utf-8");
    const files = new Map();
    const MAX_ENTRY_BYTES = 25 * 1024 * 1024;
    const MAX_TOTAL_BYTES = 80 * 1024 * 1024;
    const SKIP_BIN_RE = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|7z|rar|mp4|mp3|wav|mov|apk|aab|exe|dll|jks|keystore)$/i;
    let totalExtracted = 0;

    let ptr = cdOffset;
    for (let i = 0; i < entryCount; i++) {
      if (ptr + 46 > bytes.length || dv.getUint32(ptr, true) !== 0x02014b50) {
        throw new Error("ZIP 存档目录损坏");
      }
      const method = dv.getUint16(ptr + 10, true);
      const expectedCrc = dv.getUint32(ptr + 16, true);
      const compSize = dv.getUint32(ptr + 20, true);
      const uncompSize = dv.getUint32(ptr + 24, true);
      const nameLen = dv.getUint16(ptr + 28, true);
      const extraLen = dv.getUint16(ptr + 30, true);
      const commentLen = dv.getUint16(ptr + 32, true);
      const localOff = dv.getUint32(ptr + 42, true);
      if (ptr + 46 + nameLen > bytes.length) throw new Error("ZIP 文件名越界");
      const rawName = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
      ptr += 46 + nameLen + extraLen + commentLen;

      const parts = sanitizeZipRelPath(rawName);
      if (!parts) continue;
      const joinedName = parts.join("/");
      if (SKIP_BIN_RE.test(joinedName)) continue;
      if (uncompSize > MAX_ENTRY_BYTES || totalExtracted + uncompSize > MAX_TOTAL_BYTES) {
        throw new Error(`ZIP 存档体积超出安全限制（${joinedName}）`);
      }
      if (localOff + 30 > bytes.length || dv.getUint32(localOff, true) !== 0x04034b50) continue;
      const lNameLen = dv.getUint16(localOff + 26, true);
      const lExtraLen = dv.getUint16(localOff + 28, true);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      if (dataStart < 0 || dataStart + compSize > bytes.length) {
        throw new Error(`ZIP 条目数据截断损坏：${joinedName}`);
      }
      const compSlice = bytes.subarray(dataStart, dataStart + compSize);
      let rawData;
      if (method === 0) {
        rawData = compSlice;
      } else if (method === 8) {
        rawData = await inflateRawBytes(compSlice);
      } else {
        continue;
      }
      totalExtracted += rawData.length;
      if (rawData.length > MAX_ENTRY_BYTES || totalExtracted > MAX_TOTAL_BYTES) {
        throw new Error("ZIP 解压后总体积超出 80MB 安全上限，已中止导入");
      }
      if (expectedCrc !== 0 && crc32(rawData) !== expectedCrc) {
        throw new Error(`ZIP 文件校验损坏 (CRC32 不匹配)：${joinedName}`);
      }
      files.set(joinedName, dec.decode(rawData));
    }

    // If user zipped the outer folder itself (e.g. "we-can-find/vault_meta.json"), strip single common top directory
    if (!files.has("vault_meta.json") && !files.has("account_config.enc.json")) {
      const keys = Array.from(files.keys());
      const firstSegs = new Set(keys.map((k) => k.split("/")[0]));
      if (firstSegs.size === 1) {
        const prefix = `${Array.from(firstSegs)[0]}/`;
        if (keys.some((k) => k === `${prefix}vault_meta.json` || k === `${prefix}account_config.enc.json` || k === `${prefix}lab_notes/notes.json` || k === `${prefix}search_history/index.json`)) {
          const stripped = new Map();
          for (const [k, v] of files.entries()) {
            const sub = k.slice(prefix.length);
            if (sub) stripped.set(sub, v);
          }
          return stripped;
        }
      }
    }
    return files;
  }

  class LocalVaultEngine {
    constructor() {
      this.username = "";
      this.secondPassword = "";
      this.dirHandle = null;
      this.pendingHandle = null;
      this.folderName = "";
      this.mode = "none"; // "folder" | "android_saf" | "indexeddb" | "none"
      this._writeLocks = new Map();
      this._logChain = Promise.resolve();
      this._lastFingerprints = null;
    }

    supportsDirectoryPicker() {
      return hasAndroidVault() || typeof window.showDirectoryPicker === "function";
    }

    isAndroidSaf() {
      return this.mode === "android_saf";
    }

    isFolderConnected() {
      return this.mode === "folder" || this.mode === "android_saf";
    }

    isUnlocked() {
      return Boolean(this.username && this.secondPassword);
    }

    getStatus() {
      return {
        username: this.username,
        unlocked: this.isUnlocked(),
        mode: this.mode,
        isFolder: this.isFolderConnected(),
        isAndroid: hasAndroidVault(),
        folderName: this.folderName,
        hasPendingHandle: Boolean(this.pendingHandle && !this.dirHandle && this.mode !== "android_saf"),
        supportsPicker: this.supportsDirectoryPicker(),
      };
    }

    resetSession() {
      this.username = "";
      this.secondPassword = "";
      this.dirHandle = null;
      this.pendingHandle = null;
      this.folderName = "";
      this.mode = "none";
      this._lastFingerprints = null;
    }

    async initForUser(username, secondPassword) {
      this.username = String(username || "").trim();
      this.secondPassword = String(secondPassword || "");
      this.dirHandle = null;
      this.pendingHandle = null;
      this.folderName = "";
      this.mode = "indexeddb";
      this._lastFingerprints = null;

      if (hasAndroidVault()) {
        try {
          const st = await callAndroidVault("getStatus", { username: this.username }, 8000);
          if (st && st.bound) {
            await this._attachAndroidSaf(st.folderName || "手机本地文件夹", false);
          }
        } catch (_err) {
          // stay on indexeddb fallback until user picks a valid folder
        }
      } else if (typeof window.showDirectoryPicker === "function") {
        try {
          const saved = await idbGet(STORE_HANDLES, this.username);
          if (saved) {
            const perm = await saved.queryPermission({ mode: "readwrite" });
            if (perm === "granted") {
              await this._attachFolderHandle(saved, false);
            } else {
              this.pendingHandle = saved;
              this.folderName = saved.name || "已记忆文件夹";
            }
          }
        } catch (_err) {
          // ignore stale handle
        }
      }

      const modeLabel =
        this.mode === "android_saf"
          ? `手机本地文件夹 ${this.folderName}`
          : this.mode === "folder"
          ? `本地文件夹 ${this.folderName}`
          : "浏览器本地缓存";
      await this.appendRunLog(`用户「${this.username}」已解锁本地加密引擎（存储模式: ${modeLabel}）`);
      this._lastFingerprints = await this.captureFingerprints().catch(() => null);
      return this.getStatus();
    }

    async reauthorizePendingHandle() {
      if (hasAndroidVault()) {
        return this.bindFolder();
      }
      if (!this.pendingHandle) {
        return this.bindFolder();
      }
      const perm = await this.pendingHandle.requestPermission({ mode: "readwrite" });
      if (perm !== "granted") {
        throw new Error("未授予文件夹读写权限");
      }
      await this._attachFolderHandle(this.pendingHandle, true);
      this.pendingHandle = null;
      this._lastFingerprints = await this.captureFingerprints().catch(() => null);
      return this.getStatus();
    }

    async bindFolder() {
      if (!this.supportsDirectoryPicker()) {
        throw new Error("当前浏览器不支持本地文件夹直连（建议使用电脑 Chrome/Edge 或 we-can-find 安卓 App），数据已自动安全保存在当前浏览器本地隔离库中，也可通过「导出存档包 (.zip)」随时备份互传。");
      }
      if (!this.isUnlocked()) {
        throw new Error("请先登录并输入二次密码解锁");
      }
      if (hasAndroidVault()) {
        const picked = await callAndroidVault("pickFolder", { username: this.username }, 180000);
        if (!picked || !picked.bound) {
          throw new Error("已取消选择手机文件夹");
        }
        await this._attachAndroidSaf(picked.folderName || "手机本地文件夹", true);
        await this.appendRunLog(`绑定手机本地存档文件夹成功：${this.folderName}`);
        this._lastFingerprints = await this.captureFingerprints().catch(() => null);
        return this.getStatus();
      }
      const handle = await window.showDirectoryPicker({
        id: "ecg_research_vault",
        mode: "readwrite",
      });
      await this._attachFolderHandle(handle, true);
      await idbSet(STORE_HANDLES, this.username, handle);
      this.pendingHandle = null;
      await this.appendRunLog(`绑定本地存档文件夹成功：${this.folderName}`);
      this._lastFingerprints = await this.captureFingerprints().catch(() => null);
      return this.getStatus();
    }

    async _attachAndroidSaf(folderName, migrateFromFallback = false) {
      let existingMeta = null;
      try {
        const metaText = await callAndroidVault("readText", { username: this.username, path: "vault_meta.json" });
        if (typeof metaText === "string" && metaText.trim()) existingMeta = JSON.parse(metaText);
      } catch (_e) {
        existingMeta = null;
      }

      if (existingMeta && existingMeta.owner && existingMeta.owner !== this.username) {
        await callAndroidVault("unbindFolder", { username: this.username }).catch(() => {});
        throw new Error(
          `安全拦截：该手机文件夹已绑定给账号「${existingMeta.owner}」！为防止多用户数据混淆，请为当前账号「${this.username}」新建或选择一个专属空文件夹。`
        );
      }

      try {
        const encCfgText = await callAndroidVault("readText", { username: this.username, path: "account_config.enc.json" });
        if (typeof encCfgText === "string" && encCfgText.trim()) {
          await decryptJson(JSON.parse(encCfgText), this.secondPassword);
        }
      } catch (_decErr) {
        await callAndroidVault("unbindFolder", { username: this.username }).catch(() => {});
        throw new Error("该文件夹中的加密配置无法用当前二次密码解密，请核对是否选错文件夹或修改过二次密码。");
      }

      let fallbackSnapshot = null;
      if (migrateFromFallback && this.mode === "indexeddb") {
        const existingCfg = await callAndroidVault("readText", { username: this.username, path: "account_config.enc.json" }).catch(() => null);
        if (!existingCfg) {
          fallbackSnapshot = {
            cfg: await this.loadAccountConfig(),
            sessions: await this.loadAuthSessions(),
            notes: await this.loadNotes(),
            history: await this.listHistory(),
            threads: await this.loadThreads(),
          };
        }
      }

      const metaObj = {
        app: "we-can-find",
        schema_version: 1,
        owner: this.username,
        encryption: "PBKDF2-SHA256(100k)+AES-256-GCM",
        bound_at: existingMeta?.bound_at || nowStampStr(),
        last_opened_at: nowStampStr(),
      };
      await callAndroidVault("writeText", {
        username: this.username,
        path: "vault_meta.json",
        text: JSON.stringify(metaObj, null, 2),
      });

      this.mode = "android_saf";
      this.folderName = folderName || "手机本地文件夹";
      this.pendingHandle = null;

      if (fallbackSnapshot) {
        await this.saveAccountConfig(fallbackSnapshot.cfg);
        if (Object.keys(fallbackSnapshot.sessions || {}).length > 0) {
          await this.saveAuthSessions(fallbackSnapshot.sessions);
        }
        if ((fallbackSnapshot.notes || []).length > 0) {
          await this.saveNotes(fallbackSnapshot.notes);
        }
        if ((fallbackSnapshot.threads || []).length > 0) {
          await this.saveThreads(fallbackSnapshot.threads);
        }
        if ((fallbackSnapshot.history || []).length > 0) {
          await this._writeText(["search_history", "index.json"], JSON.stringify(fallbackSnapshot.history, null, 2));
        }
      }
    }

    async _attachFolderHandle(handle, migrateFromFallback = false) {
      // Safety check: verify `vault_meta.json` owner to prevent cross-account mixup!
      let existingMeta = null;
      try {
        const metaText = await this._fsReadText(handle, ["vault_meta.json"]);
        if (metaText) existingMeta = JSON.parse(metaText);
      } catch (_e) {
        existingMeta = null;
      }

      if (existingMeta && existingMeta.owner && existingMeta.owner !== this.username) {
        throw new Error(
          `安全拦截：该文件夹已绑定给账号「${existingMeta.owner}」！为防止多用户数据混淆，请为当前账号「${this.username}」新建或选择一个专属空文件夹。`
        );
      }

      // If existing folder already has account_config.enc.json, test decryption with current secondPassword!
      try {
        const encCfgText = await this._fsReadText(handle, ["account_config.enc.json"]);
        if (encCfgText) {
          await decryptJson(JSON.parse(encCfgText), this.secondPassword);
        }
      } catch (_decErr) {
        throw new Error("该文件夹中的加密配置无法用当前二次密码解密，请核对是否选错文件夹或修改过二次密码。");
      }

      // Snapshot fallback data before switching if requested
      let fallbackSnapshot = null;
      if (migrateFromFallback && this.mode === "indexeddb") {
        const hasFolderCfg = Boolean(await this._fsReadText(handle, ["account_config.enc.json"]));
        if (!hasFolderCfg) {
          fallbackSnapshot = {
            cfg: await this.loadAccountConfig(),
            sessions: await this.loadAuthSessions(),
            notes: await this.loadNotes(),
            history: await this.listHistory(),
            threads: await this.loadThreads(),
          };
        }
      }

      // Ensure directories and vault_meta.json exist
      for (const sub of ["search_history", "lab_notes", "saved_threads", "logs"]) {
        await handle.getDirectoryHandle(sub, { create: true });
      }
      const metaObj = {
        app: "we-can-find",
        schema_version: 1,
        owner: this.username,
        encryption: "PBKDF2-SHA256(100k)+AES-256-GCM",
        bound_at: existingMeta?.bound_at || nowStampStr(),
        last_opened_at: nowStampStr(),
      };
      await this._fsWriteText(handle, ["vault_meta.json"], JSON.stringify(metaObj, null, 2));

      this.dirHandle = handle;
      this.folderName = handle.name || "本地文件夹";
      this.mode = "folder";

      // If this is a brand new folder and fallback already had config/notes, write them out!
      if (fallbackSnapshot) {
        await this.saveAccountConfig(fallbackSnapshot.cfg);
        if (Object.keys(fallbackSnapshot.sessions || {}).length > 0) {
          await this.saveAuthSessions(fallbackSnapshot.sessions);
        }
        if ((fallbackSnapshot.notes || []).length > 0) {
          await this.saveNotes(fallbackSnapshot.notes);
        }
        if ((fallbackSnapshot.threads || []).length > 0) {
          await this.saveThreads(fallbackSnapshot.threads);
        }
        if ((fallbackSnapshot.history || []).length > 0) {
          await this._writeText(["search_history", "index.json"], JSON.stringify(fallbackSnapshot.history, null, 2));
        }
      }
    }

    // --- Low-level FS / Fallback I/O ---

    _fallbackKey(pathParts) {
      return `${this.username}::${pathParts.join("/")}`;
    }

    async _fsReadText(rootHandle, pathParts) {
      let dir = rootHandle;
      for (let i = 0; i < pathParts.length - 1; i++) {
        try {
          dir = await dir.getDirectoryHandle(pathParts[i], { create: false });
        } catch (_e) {
          return null;
        }
      }
      try {
        const fh = await dir.getFileHandle(pathParts[pathParts.length - 1], { create: false });
        const file = await fh.getFile();
        return await file.text();
      } catch (_e) {
        return null;
      }
    }

    async _fsWriteText(rootHandle, pathParts, text) {
      let dir = rootHandle;
      for (let i = 0; i < pathParts.length - 1; i++) {
        dir = await dir.getDirectoryHandle(pathParts[i], { create: true });
      }
      const fh = await dir.getFileHandle(pathParts[pathParts.length - 1], { create: true });
      const writable = await fh.createWritable();
      await writable.write(text);
      await writable.close();
    }

    async _readText(pathParts) {
      if (this.mode === "android_saf" && hasAndroidVault()) {
        const res = await callAndroidVault("readText", {
          username: this.username,
          path: pathParts.join("/"),
        });
        return typeof res === "string" ? res : null;
      }
      if (this.mode === "folder" && this.dirHandle) {
        return this._fsReadText(this.dirHandle, pathParts);
      }
      const val = await idbGet(STORE_FALLBACK, this._fallbackKey(pathParts));
      return typeof val === "string" ? val : null;
    }

    async _writeText(pathParts, text, opts = {}) {
      const relPath = pathParts.join("/");
      const lockKey = `${this.username}::${relPath}`;
      const prev = this._writeLocks.get(lockKey) || Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(async () => {
          if (this.mode === "android_saf" && hasAndroidVault()) {
            await callAndroidVault("writeText", {
              username: this.username,
              path: relPath,
              text: String(text ?? ""),
            });
          } else if (this.mode === "folder" && this.dirHandle) {
            await this._fsWriteText(this.dirHandle, pathParts, text);
          }
          if (!(opts && opts.skipFallback && this.isFolderConnected())) {
            await idbSet(STORE_FALLBACK, this._fallbackKey(pathParts), text);
          }
          // Keep fingerprint baseline synced with our own writes so resume never false-alerts
          if (this._isTrackedFingerprintPath(relPath)) {
            const fp = await this.captureFingerprints([relPath]).catch(() => null);
            if (fp && Object.prototype.hasOwnProperty.call(fp, relPath)) {
              if (!this._lastFingerprints) this._lastFingerprints = {};
              this._lastFingerprints[relPath] = fp[relPath];
            }
          }
        });
      this._writeLocks.set(lockKey, next);
      await next;
    }

    _isTrackedFingerprintPath(relPath) {
      return (
        relPath === "account_config.enc.json" ||
        relPath === "search_history/index.json" ||
        relPath === "lab_notes/notes.json" ||
        relPath === "saved_threads/threads.json"
      );
    }

    // Verify second password offline against user's existing local AES-256-GCM encrypted vault blob
    async verifySecondPasswordLocally(username, secondPassword) {
      const uname = String(username || "").trim();
      if (!uname || !secondPassword) return { status: "no_local_blob" };
      for (const fname of ["account_config.enc.json", "auth_sessions.enc.json"]) {
        let raw = null;
        if (hasAndroidVault()) {
          raw = await callAndroidVault("readText", { username: uname, path: fname }, 5000).catch(() => null);
        }
        if (typeof raw !== "string" || !raw.trim()) {
          raw = await idbGet(STORE_FALLBACK, `${uname}::${fname}`);
        }
        if (typeof raw === "string" && raw.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.v && (parsed.ciphertext || parsed.ct)) {
              await decryptJson(parsed, secondPassword);
              return { status: "ok" };
            }
          } catch (_e) {
            return { status: "wrong_password" };
          }
        }
      }
      return { status: "no_local_blob" };
    }

    async captureFingerprints(targetPaths = null) {
      const targets =
        Array.isArray(targetPaths) && targetPaths.length > 0
          ? targetPaths
          : [
              "account_config.enc.json",
              "search_history/index.json",
              "lab_notes/notes.json",
              "saved_threads/threads.json",
            ];
      if (this.mode === "android_saf" && hasAndroidVault()) {
        return await callAndroidVault("getFingerprints", { username: this.username, paths: targets }, 6000);
      }
      if (this.mode === "folder" && this.dirHandle) {
        const out = {};
        for (const p of targets) {
          const parts = p.split("/");
          try {
            let dir = this.dirHandle;
            for (let i = 0; i < parts.length - 1; i++) {
              dir = await dir.getDirectoryHandle(parts[i], { create: false });
            }
            const fh = await dir.getFileHandle(parts[parts.length - 1], { create: false });
            const f = await fh.getFile();
            out[p] = `${f.lastModified}:${f.size}`;
          } catch (_e) {
            out[p] = "";
          }
        }
        return out;
      }
      return null;
    }

    async checkExternalFolderChanges() {
      if (!this.isFolderConnected() || !this.isUnlocked()) return false;
      const nowFp = await this.captureFingerprints().catch(() => null);
      if (!nowFp) return false;
      if (!this._lastFingerprints) {
        this._lastFingerprints = nowFp;
        return false;
      }
      const changed = Object.keys(nowFp).some((k) => String(nowFp[k] || "") !== String(this._lastFingerprints[k] || ""));
      this._lastFingerprints = nowFp;
      return changed;
    }

    // --- Encrypted Account Config (API Keys, Collab Mode, Forums) ---

    async loadAccountConfig() {
      const defaults = {
        profiles: [],
        collab_mode: "0",
        forums: getDefaultForums(),
        updated_at: nowStampStr(),
      };
      const raw = await this._readText(["account_config.enc.json"]);
      if (!raw) return defaults;
      try {
        const dec = await decryptJson(JSON.parse(raw), this.secondPassword);
        if (!dec || typeof dec !== "object") return defaults;
        return {
          profiles: Array.isArray(dec.profiles) ? dec.profiles : [],
          collab_mode: String(dec.collab_mode || "0"),
          forums: Array.isArray(dec.forums) && dec.forums.length > 0 ? dec.forums : getDefaultForums(),
          updated_at: dec.updated_at || nowStampStr(),
        };
      } catch (_err) {
        return defaults;
      }
    }

    async saveAccountConfig(cfg) {
      if (!this.isUnlocked()) throw new Error("本地加密锁未解锁");
      const cleanCfg = {
        profiles: Array.isArray(cfg.profiles) ? cfg.profiles : [],
        collab_mode: String(cfg.collab_mode || "0"),
        forums: Array.isArray(cfg.forums) && cfg.forums.length > 0 ? cfg.forums : getDefaultForums(),
        updated_at: nowStampStr(),
      };
      const enc = await encryptJson(cleanCfg, this.secondPassword);
      await this._writeText(["account_config.enc.json"], JSON.stringify(enc, null, 2));
      return cleanCfg;
    }

    // --- Encrypted Platform Cookies (Zhihu / Xiaohongshu / Muchong / NotebookLM) ---

    async loadAuthSessions() {
      const raw = await this._readText(["auth_sessions.enc.json"]);
      if (!raw) return {};
      try {
        const dec = await decryptJson(JSON.parse(raw), this.secondPassword);
        return dec && typeof dec === "object" ? dec : {};
      } catch (_err) {
        return {};
      }
    }

    async saveAuthSessions(sessionsMap) {
      if (!this.isUnlocked()) throw new Error("本地加密锁未解锁");
      const enc = await encryptJson(sessionsMap || {}, this.secondPassword);
      await this._writeText(["auth_sessions.enc.json"], JSON.stringify(enc, null, 2));
      return sessionsMap;
    }

    async setPlatformCookie(platformKey, cookieInfo) {
      const cur = await this.loadAuthSessions();
      cur[platformKey] = {
        cookieHeader: String(cookieInfo.cookieHeader || "").trim(),
        cookiesList: Array.isArray(cookieInfo.cookiesList) ? cookieInfo.cookiesList : [],
        cookiesCount: Number(cookieInfo.cookiesCount || 0),
        loggedInVerified: cookieInfo.loggedInVerified !== false,
        domains: cookieInfo.domains || [],
        syncedAt: cookieInfo.syncedAt || nowStampStr(),
        method: cookieInfo.method || "companion",
      };
      await this.saveAuthSessions(cur);
      await this.appendRunLog(
        `已更新「${platformKey}」个人登录态并加密写入 auth_sessions.enc.json（${cur[platformKey].cookiesCount} 条凭证${cur[platformKey].cookiesList.length ? " · 含完整域名属性" : ""}）`
      );
      return cur;
    }

    async clearPlatformCookie(platformKey) {
      const cur = await this.loadAuthSessions();
      delete cur[platformKey];
      await this.saveAuthSessions(cur);
      await this.appendRunLog(`已清除「${platformKey}」个人登录态`);
      return cur;
    }

    async reencryptWithNewSecondPassword(newSecondPassword) {
      const cfg = await this.loadAccountConfig();
      const sessions = await this.loadAuthSessions();
      this.secondPassword = newSecondPassword;
      await this.saveAccountConfig(cfg);
      await this.saveAuthSessions(sessions);
      await this.appendRunLog("已完成二次密码变更并重新加密本地配置文件");
    }

    // --- Search History (.json + readable .md report) ---

    async listHistory() {
      const raw = await this._readText(["search_history", "index.json"]);
      if (!raw) return [];
      try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
      } catch (_e) {
        return [];
      }
    }

    async saveSearchRecord(record) {
      const list = await this.listHistory();
      const id = record.id || Date.now();
      const existingIdx = list.findIndex((x) => String(x.id) === String(id));
      const prevRec = existingIdx >= 0 ? list[existingIdx] : null;

      // Reuse original created_at & filename when updating a multi-turn follow-up so we don't orphan duplicate .md/.json files!
      const createdAt = (prevRec && prevRec.created_at) || record.created_at || nowStampStr();
      const safeTitle = fileSafeSlug((prevRec && prevRec.question) || record.question || "qa");
      const baseName =
        prevRec && prevRec.filename
          ? prevRec.filename.replace(/\.md$/i, "")
          : `${createdAt.replace(/[: ]/g, "-").replace(/--+/g, "_")}_${safeTitle}`;
      const rawTurns = Array.isArray(record.turns)
        ? record.turns
        : Array.isArray(prevRec && prevRec.turns)
        ? prevRec.turns
        : null;
      const cleanTurns = rawTurns
        ? rawTurns
            .filter((t) => t && (String(t.question || "").trim() || String(t.markdown || "").trim()))
            .map((t, idx) => ({
              index: idx,
              question: String(t.question || (idx === 0 ? (prevRec && prevRec.question) || record.question || "" : `追问 #${idx}`)),
              markdown: String(t.markdown || ""),
              created_at: String(t.created_at || (idx === 0 ? createdAt : nowStampStr())),
              attachments: Array.isArray(t.attachments)
                ? t.attachments.map((a) => ({
                    filename: String((a && a.filename) || "附件"),
                    kind: String((a && a.kind) || ""),
                  }))
                : [],
            }))
        : undefined;
      const fullRec = {
        id,
        question: (prevRec && prevRec.question) || record.question || "",
        keywords_zh: record.keywords_zh || (prevRec && prevRec.keywords_zh) || "",
        keywords_en: record.keywords_en || (prevRec && prevRec.keywords_en) || "",
        ai_answer: record.ai_answer || "",
        ...(cleanTurns && cleanTurns.length > 0 ? { turns: cleanTurns } : {}),
        citations: Array.isArray(record.citations) ? record.citations : [],
        source_receipts: Array.isArray(record.source_receipts) ? record.source_receipts : [],
        duration_sec: record.duration_sec || 0,
        is_starred: record.is_starred !== undefined ? Boolean(record.is_starred) : Boolean(prevRec && prevRec.is_starred),
        created_at: createdAt,
        updated_at: nowStampStr(),
        filename: `${baseName}.md`,
      };

      if (existingIdx >= 0) {
        list[existingIdx] = fullRec;
      } else {
        list.unshift(fullRec);
      }
      const trimmed = list.slice(0, 120);
      await this._writeText(["search_history", "index.json"], JSON.stringify(trimmed, null, 2));

      // Write individual readable JSON + Markdown report directly into visitor's folder!
      await this._writeText(["search_history", `${baseName}.json`], JSON.stringify(fullRec, null, 2));
      const mdLines = [
        `# ${fullRec.question}`,
        "",
        `- **检索时间**：${fullRec.created_at}`,
        `- **所属账号**：${this.username}`,
        `- **重写检索式**：${fullRec.keywords_zh || "-"}`,
        `- **检索耗时**：${fullRec.duration_sec || "-"} 秒`,
        "",
      ];
      if (fullRec.source_receipts.length > 0) {
        mdLines.push("## 各平台检索回执", "");
        for (const r of fullRec.source_receipts) {
          mdLines.push(`- **${r.forum_name}**：收录 ${r.count} 篇（候选 ${r.raw_fetched || 0} 篇）${r.note ? " — " + r.note : ""}`);
        }
        mdLines.push("");
      }
      mdLines.push("## 综合检索解答", "", fullRec.ai_answer || "", "");
      if (fullRec.citations.length > 0) {
        mdLines.push("## 溯源参考原帖", "");
        for (const c of fullRec.citations) {
          mdLines.push(`- **[${c.index}] [${c.forum_name}] ${c.thread_title}**`);
          if (c.direct_url || c.thread_url) {
            mdLines.push(`  - 链接：${c.direct_url || c.thread_url}`);
          }
          if (c.reply_author) {
            mdLines.push(`  - 作者/楼层：${c.reply_author} · ${c.floor_label || ""}`);
          }
        }
      }
      await this._writeText(["search_history", `${baseName}.md`], mdLines.join("\n"));
      return fullRec;
    }

    async saveHistoryList(list) {
      const clean = (Array.isArray(list) ? list : []).slice(0, 200);
      await this._writeText(["search_history", "index.json"], JSON.stringify(clean, null, 2));
      return clean;
    }

    async toggleHistoryStar(id) {
      const list = await this.listHistory();
      const target = list.find((x) => String(x.id) === String(id));
      if (target) target.is_starred = !target.is_starred;
      await this.saveHistoryList(list);
      return list;
    }

    async renameHistory(id, newTitle) {
      const cleanTitle = String(newTitle || "").trim();
      if (!cleanTitle) return this.listHistory();
      const list = await this.listHistory();
      const target = list.find((x) => String(x.id) === String(id));
      if (target) {
        target.question = cleanTitle;
        target.updated_at = nowStampStr();
      }
      await this.saveHistoryList(list);
      return list;
    }

    async deleteHistory(id) {
      const list = await this.listHistory();
      const next = list.filter((x) => String(x.id) !== String(id));
      await this.saveHistoryList(next);
      return next;
    }

    // --- Lab Notes (notes.json + individual readable .md files) ---

    async loadNotes() {
      const raw = await this._readText(["lab_notes", "notes.json"]);
      if (!raw) return [];
      try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
      } catch (_e) {
        return [];
      }
    }

    async saveNotes(notes) {
      const list = Array.isArray(notes) ? notes : [];
      await this._writeText(["lab_notes", "notes.json"], JSON.stringify(list, null, 2));
      return list;
    }

    async writeNoteMarkdown(note) {
      if (!note || !note.id) return;
      const slug = fileSafeSlug(note.title || `note_${note.id}`);
      const md = [
        `# ${note.title || "我的笔记"}`,
        "",
        `- **分类**：${note.category || "未分类"}`,
        `- **来源**：${note.source_name || "原创总结"} ${note.source_url ? `(${note.source_url})` : ""}`,
        `- **创建时间**：${note.created_at || nowStampStr()}`,
        note.user_comment ? `- **个人备注**：${note.user_comment}` : "",
        "",
        note.content || "",
      ]
        .filter((x) => x !== "")
        .join("\n");
      await this._writeText(["lab_notes", `note_${note.id}_${slug}.md`], md);
    }

    // --- Saved Threads ---

    async loadThreads() {
      const raw = await this._readText(["saved_threads", "threads.json"]);
      if (!raw) return [];
      try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
      } catch (_e) {
        return [];
      }
    }

    async saveThreads(threads) {
      const list = Array.isArray(threads) ? threads : [];
      await this._writeText(["saved_threads", "threads.json"], JSON.stringify(list.slice(0, 500), null, 2));
      return list;
    }

    async upsertThreads(newThreads) {
      if (!Array.isArray(newThreads) || newThreads.length === 0) {
        return this.loadThreads();
      }
      const existing = await this.loadThreads();
      const byUrl = new Map();
      for (const t of existing) {
        byUrl.set(t.url || String(t.id), t);
      }
      let nextId = existing.reduce((m, x) => Math.max(m, Number(x.id || 0)), 0) + 1;
      for (const nt of newThreads) {
        const key = nt.url || `${nt.forum_name}:${nt.title}`;
        const prev = byUrl.get(key);
        const merged = {
          id: prev ? prev.id : nextId++,
          forum_id: nt.forum_id ?? prev?.forum_id ?? null,
          forum_name: nt.forum_name || prev?.forum_name || "来源站点",
          title: nt.title || prev?.title || key,
          url: nt.url || prev?.url || "",
          author: nt.author || prev?.author || "",
          question_content: nt.question_content || prev?.question_content || "",
          replies: Array.isArray(nt.replies) && nt.replies.length > 0 ? nt.replies : prev?.replies || [],
          tags: nt.tags || prev?.tags || "",
          is_starred: prev ? prev.is_starred : 0,
          collected_at: nowStampStr(),
        };
        byUrl.set(key, merged);
      }
      const out = Array.from(byUrl.values()).sort((a, b) => Number(b.id) - Number(a.id));
      await this.saveThreads(out);
      return out;
    }

    async searchLocalThreads(question, limit = 12) {
      const all = await this.loadThreads();
      if (!all.length) return [];
      const raw = String(question || "").toLowerCase();
      // Extract meaningful Chinese 2-char/word tokens & English/alphanumeric tokens
      const enTokens = raw.match(/[a-z0-9][a-z0-9._+-]{1,}/g) || [];
      const zhRuns = raw.match(/[\u4e00-\u9fff]{2,}/g) || [];
      const tokens = new Set(enTokens);
      for (const run of zhRuns) {
        tokens.add(run);
        for (let i = 0; i < run.length - 1; i++) {
          const bg = run.slice(i, i + 2);
          if (!/^(什么|怎么|为什么|请问|求助|老是|经常|一般|以及|或者|一个|可以|如何)$/.test(bg)) {
            tokens.add(bg);
          }
        }
      }
      const tokenArr = Array.from(tokens);
      const scored = [];
      for (const t of all) {
        const titleLow = String(t.title || "").toLowerCase();
        const bodyLow = `${t.question_content || ""} ${(t.replies || []).map((r) => r.content || "").join(" ")}`.toLowerCase();
        let sc = 0;
        for (const tk of tokenArr) {
          if (titleLow.includes(tk)) sc += 6;
          else if (bodyLow.includes(tk)) sc += 2;
        }
        if (sc > 0) scored.push({ sc, t });
      }
      scored.sort((a, b) => b.sc - a.sc);
      return scored.slice(0, limit).map((x) => x.t);
    }

    // --- Daily Human-Readable Run Logs (`logs/run_YYYY-MM-DD.log`) ---

    async appendRunLog(message) {
      if (!this.username) return;
      const run = this._logChain
        .catch(() => {})
        .then(async () => {
          const fname = `run_${todayDateStr()}.log`;
          const prev = (await this._readText(["logs", fname])) || "";
          const line = `[${nowStampStr()}] [${this.username}] ${message}\n`;
          await this._writeText(["logs", fname], prev + line);
        });
      this._logChain = run;
      await run;
    }

    async readTodayLog() {
      const fname = `run_${todayDateStr()}.log`;
      const text = await this._readText(["logs", fname]);
      return {
        filename: fname,
        content: text || "今日暂无运行日志。",
      };
    }

    // --- 1-Click Legacy Local DB Migration ---

    async importLegacySnapshot(snap) {
      if (!snap || typeof snap !== "object") return { imported: {} };
      const curCfg = await this.loadAccountConfig();
      const nextProfiles = Array.isArray(snap.profiles) && snap.profiles.length > 0 ? snap.profiles : curCfg.profiles;
      const nextForums = Array.isArray(snap.forums) && snap.forums.length > 0 ? snap.forums : curCfg.forums;
      const nextCollab = snap.settings && snap.settings.collab_mode ? String(snap.settings.collab_mode) : curCfg.collab_mode;

      await this.saveAccountConfig({
        profiles: nextProfiles,
        collab_mode: nextCollab,
        forums: nextForums,
      });

      const curNotes = await this.loadNotes();
      const existingTitles = new Set(curNotes.map((n) => n.title));
      let maxNoteId = curNotes.reduce((m, n) => Math.max(m, Number(n.id || 0)), 0);
      let notesAdded = 0;
      for (const n of snap.lab_notes || []) {
        if (!n.title || existingTitles.has(n.title)) continue;
        const item = {
          ...n,
          id: ++maxNoteId,
          citations: Array.isArray(n.citations) ? n.citations : [],
        };
        curNotes.unshift(item);
        await this.writeNoteMarkdown(item);
        notesAdded++;
      }
      await this.saveNotes(curNotes);

      let threadsAdded = 0;
      if (Array.isArray(snap.threads) && snap.threads.length > 0) {
        const before = (await this.loadThreads()).length;
        const after = (await this.upsertThreads(snap.threads)).length;
        threadsAdded = Math.max(0, after - before);
      }

      let histAdded = 0;
      const curHist = await this.listHistory();
      const seenQ = new Set(curHist.map((h) => `${h.question}::${h.created_at}`));
      for (const h of (snap.qa_history || []).slice(0, 30)) {
        const k = `${h.question}::${h.created_at}`;
        if (seenQ.has(k)) continue;
        await this.saveSearchRecord(h);
        histAdded++;
      }

      await this.appendRunLog(
        `已完成旧库一键迁移：模型配置 ${nextProfiles.length} 个、数据源 ${nextForums.length} 个、实验笔记 +${notesAdded} 篇、已存原帖 +${threadsAdded} 篇、历史记录 +${histAdded} 条`
      );
      return {
        profiles: nextProfiles.length,
        forums: nextForums.length,
        notesAdded,
        threadsAdded,
        histAdded,
      };
    }

    async exportBackupJson() {
      const cfg = await this.loadAccountConfig();
      const notes = await this.loadNotes();
      const history = await this.listHistory();
      const threads = await this.loadThreads();
      const todayLog = await this.readTodayLog();
      return {
        exported_at: nowStampStr(),
        owner: this.username,
        note: "导出备份默认不含明文 API Key 与平台 Cookie（您的敏感凭据保存在加密文件 account_config.enc.json 与 auth_sessions.enc.json 中）",
        forums: cfg.forums,
        collab_mode: cfg.collab_mode,
        lab_notes: notes,
        qa_history: history,
        saved_threads: threads,
        today_log: todayLog,
      };
    }

    // --- Cross-Device Portable Vault ZIP Export & Smart-Merge Import ---

    async exportVaultZip(opts = {}) {
      if (!this.isUnlocked()) throw new Error("请先登录并解锁二次密码");
      const includeCookies = opts.includeCookies !== false;
      const includeLogs = Boolean(opts.includeLogs);
      const entries = [];
      const seen = new Set();
      const pushFile = (relPath, text) => {
        if (typeof text !== "string" || seen.has(relPath)) return;
        seen.add(relPath);
        entries.push({ name: relPath, text });
      };

      const metaObj = {
        app: "we-can-find",
        schema_version: 1,
        owner: this.username,
        encryption: "PBKDF2-SHA256(100k)+AES-256-GCM",
        exported_at: nowStampStr(),
      };
      pushFile("vault_meta.json", JSON.stringify(metaObj, null, 2));

      const rawCfg = await this._readText(["account_config.enc.json"]);
      if (rawCfg) {
        pushFile("account_config.enc.json", rawCfg);
      } else {
        const cfg = await this.loadAccountConfig();
        const enc = await encryptJson(cfg, this.secondPassword);
        pushFile("account_config.enc.json", JSON.stringify(enc, null, 2));
      }

      if (includeCookies) {
        const rawSess = await this._readText(["auth_sessions.enc.json"]);
        if (rawSess) pushFile("auth_sessions.enc.json", rawSess);
      }

      const history = await this.listHistory();
      pushFile("search_history/index.json", JSON.stringify(history, null, 2));
      for (const h of history) {
        if (h && h.filename && !/[\\/]|^\.\.?$|\0/.test(h.filename)) {
          const mdText = await this._readText(["search_history", h.filename]);
          if (mdText) pushFile(`search_history/${h.filename}`, mdText);
          const jsName = h.filename.replace(/\.md$/i, ".json");
          const jsText = await this._readText(["search_history", jsName]);
          if (jsText) pushFile(`search_history/${jsName}`, jsText);
        }
      }

      const notes = await this.loadNotes();
      pushFile("lab_notes/notes.json", JSON.stringify(notes, null, 2));
      for (const n of notes) {
        if (!n || !n.id) continue;
        const slug = fileSafeSlug(n.title || `note_${n.id}`);
        const fname = `note_${n.id}_${slug}.md`;
        const mdText = await this._readText(["lab_notes", fname]);
        if (mdText) pushFile(`lab_notes/${fname}`, mdText);
      }

      const threads = await this.loadThreads();
      pushFile("saved_threads/threads.json", JSON.stringify(threads, null, 2));

      if (includeLogs) {
        const today = await this.readTodayLog();
        if (today && today.content && today.content !== "今日暂无运行日志。") {
          pushFile(`logs/${today.filename}`, today.content);
        }
      }

      const zipBytes = await buildZipUint8(entries);
      const stamp = todayDateStr().replace(/-/g, "");
      await this.appendRunLog(`已导出跨端存档包 (.zip)：共 ${entries.length} 个文件（${zipBytes.length} bytes，含Cookie=${includeCookies}）`);
      return {
        bytes: zipBytes,
        fileCount: entries.length,
        filename: `we-can-find-vault_${fileSafeSlug(this.username)}_${stamp}.zip`,
      };
    }

    async importVaultZip(zipBuf, opts = {}) {
      if (!this.isUnlocked()) throw new Error("请先登录并解锁二次密码");
      const includeCookies = opts.includeCookies !== false;
      const files = await parseZipUint8(zipBuf);
      if (!files.size) throw new Error("该 ZIP 压缩包中未发现有效存档文件");

      // 1. Validate owner to block cross-account mixup
      if (files.has("vault_meta.json")) {
        let meta = null;
        try {
          meta = JSON.parse(files.get("vault_meta.json"));
        } catch (_e) {
          throw new Error("vault_meta.json 格式损坏，已中止导入");
        }
        if (meta && meta.owner && meta.owner !== this.username) {
          throw new Error(
            `安全拦截：该存档包属于账号「${meta.owner}」，无法导入当前账号「${this.username}」！`
          );
        }
      }

      // 2. Test-decrypt encrypted blobs BEFORE mutating any local file!
      let importedCfg = null;
      if (files.has("account_config.enc.json")) {
        try {
          const encObj = JSON.parse(files.get("account_config.enc.json"));
          importedCfg = await decryptJson(encObj, this.secondPassword);
        } catch (_e) {
          throw new Error("存档包中的加密配置 (account_config.enc.json) 无法用当前二次密码解密，请确认两端二次密码一致（本地数据未被改动）");
        }
      }

      let importedSessions = null;
      if (includeCookies && files.has("auth_sessions.enc.json")) {
        try {
          const encSess = JSON.parse(files.get("auth_sessions.enc.json"));
          importedSessions = await decryptJson(encSess, this.secondPassword);
        } catch (_e) {
          throw new Error("存档包中的加密登录态 (auth_sessions.enc.json) 无法用当前二次密码解密，已中止导入（本地数据未被改动）");
        }
      }

      // 2b. Pre-parse ALL plaintext JSON tables BEFORE mutating ANY local file (atomic pre-validation!)
      let impNotes = null;
      if (files.has("lab_notes/notes.json")) {
        try {
          const parsed = JSON.parse(files.get("lab_notes/notes.json"));
          if (!Array.isArray(parsed)) throw new Error("not array");
          impNotes = parsed;
        } catch (_e) {
          throw new Error("存档包中的笔记索引 (lab_notes/notes.json) 格式损坏，已中止导入（本地数据未被改动）");
        }
      }
      let impThreads = null;
      if (files.has("saved_threads/threads.json")) {
        try {
          const parsed = JSON.parse(files.get("saved_threads/threads.json"));
          if (!Array.isArray(parsed)) throw new Error("not array");
          impThreads = parsed;
        } catch (_e) {
          throw new Error("存档包中的原帖库 (saved_threads/threads.json) 格式损坏，已中止导入（本地数据未被改动）");
        }
      }
      let impHist = null;
      if (files.has("search_history/index.json")) {
        try {
          const parsed = JSON.parse(files.get("search_history/index.json"));
          if (!Array.isArray(parsed)) throw new Error("not array");
          impHist = parsed;
        } catch (_e) {
          throw new Error("存档包中的检索历史 (search_history/index.json) 格式损坏，已中止导入（本地数据未被改动）");
        }
      }

      // 3. Automatic pre-import snapshot backup (skip IndexedDB duplication when folder is connected)
      const backupTag = nowStampStr().replace(/[: ]/g, "-");
      const backupDir = `_backup_before_import/${backupTag}`;
      for (const rel of [
        ["vault_meta.json"],
        ["account_config.enc.json"],
        ["auth_sessions.enc.json"],
        ["search_history", "index.json"],
        ["lab_notes", "notes.json"],
        ["saved_threads", "threads.json"],
      ]) {
        const oldTxt = await this._readText(rel);
        if (typeof oldTxt === "string") {
          await this._writeText(["_backup_before_import", backupTag, ...rel], oldTxt, { skipFallback: true });
        }
      }

      // 4. Smart-merge account_config (models + custom sources)
      let profilesAdded = 0;
      let forumsAdded = 0;
      if (importedCfg && typeof importedCfg === "object") {
        const curCfg = await this.loadAccountConfig();
        const nextProfiles = [...(curCfg.profiles || [])];
        const pKeyOf = (p) => `${String(p.base_url || "").trim().toLowerCase()}|${String(p.model || "").trim().toLowerCase()}|${String(p.name || "").trim().toLowerCase()}`;
        const seenP = new Set(nextProfiles.map(pKeyOf));
        let maxPId = nextProfiles.reduce((m, x) => Math.max(m, Number(x.id || 0)), 0);
        for (const ip of Array.isArray(importedCfg.profiles) ? importedCfg.profiles : []) {
          const k = pKeyOf(ip);
          if (!seenP.has(k)) {
            seenP.add(k);
            nextProfiles.push({ ...ip, id: ++maxPId });
            profilesAdded++;
          }
        }

        const nextForums = [...(curCfg.forums || [])];
        const fKeyOf = (f) => `${String(f.base_url || "").trim().toLowerCase().replace(/\/+$/, "") || String(f.name || "").trim().toLowerCase()}`;
        const seenF = new Set(nextForums.map(fKeyOf));
        let maxFId = nextForums.reduce((m, x) => Math.max(m, Number(x.id || 0)), 0);
        for (const inf of Array.isArray(importedCfg.forums) ? importedCfg.forums : []) {
          const k = fKeyOf(inf);
          if (!seenF.has(k)) {
            seenF.add(k);
            nextForums.push({ ...inf, id: ++maxFId });
            forumsAdded++;
          }
        }

        const useImpCollab = String(importedCfg.updated_at || "") > String(curCfg.updated_at || "");
        await this.saveAccountConfig({
          profiles: nextProfiles,
          forums: nextForums,
          collab_mode: useImpCollab && importedCfg.collab_mode != null ? String(importedCfg.collab_mode) : curCfg.collab_mode,
        });
      }

      // 5. Smart-merge platform cookies (optional)
      let cookiesMerged = 0;
      if (includeCookies && importedSessions && typeof importedSessions === "object") {
        const curSess = await this.loadAuthSessions();
        const mergedSess = { ...curSess };
        for (const [k, v] of Object.entries(importedSessions)) {
          if (!v || typeof v !== "object") continue;
          const prev = mergedSess[k];
          if (!prev || String(v.updated_at || "") >= String(prev.updated_at || "")) {
            mergedSess[k] = v;
            cookiesMerged++;
          }
        }
        await this.saveAuthSessions(mergedSess);
      }

      // 6. Smart-merge lab_notes (SOLVES cross-device ID=1 collision without shifting index map!)
      let notesAdded = 0;
      let notesUpdated = 0;
      if (impNotes) {
        const curNotes = await this.loadNotes();
        const bySig = new Map();
        const usedIds = new Set();
        let maxId = 0;
        for (let i = 0; i < curNotes.length; i++) {
          const cn = curNotes[i];
          const nid = Number(cn.id || 0);
          if (nid > maxId) maxId = nid;
          usedIds.add(String(cn.id));
          const sig = `${String(cn.title || "").trim()}::${String(cn.created_at || "").trim()}`;
          bySig.set(sig, i);
        }
        for (const inn of impNotes) {
          if (!inn || typeof inn !== "object") continue;
          const sig = `${String(inn.title || "").trim()}::${String(inn.created_at || "").trim()}`;
          if (bySig.has(sig)) {
            const idx = bySig.get(sig);
            const existing = curNotes[idx];
            const impTs = String(inn.updated_at || inn.created_at || "");
            const curTs = String(existing.updated_at || existing.created_at || "");
            const impNewer =
              impTs > curTs ||
              (impTs === curTs && String(inn.content || "").length > String(existing.content || "").length);
            if (impNewer) {
              curNotes[idx] = { ...existing, ...inn, id: existing.id };
              await this.writeNoteMarkdown(curNotes[idx]);
              notesUpdated++;
            }
          } else {
            let assignedId = inn.id;
            if (assignedId == null || usedIds.has(String(assignedId))) {
              assignedId = ++maxId;
            } else if (Number(assignedId) > maxId) {
              maxId = Number(assignedId);
            }
            usedIds.add(String(assignedId));
            const nextNote = {
              ...inn,
              id: assignedId,
              citations: Array.isArray(inn.citations) ? inn.citations : [],
            };
            curNotes.push(nextNote);
            bySig.set(sig, curNotes.length - 1);
            await this.writeNoteMarkdown(nextNote);
            notesAdded++;
          }
        }
        curNotes.sort((a, b) =>
          String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || ""))
        );
        await this.saveNotes(curNotes);
      }

      // 7. Smart-merge saved_threads (dedup by URL, union star, reassign colliding IDs)
      let threadsAdded = 0;
      if (impThreads) {
        const curThreads = await this.loadThreads();
        const byKey = new Map();
        const usedIds = new Set();
        let maxId = 0;
        for (const ct of curThreads) {
          const tid = Number(ct.id || 0);
          if (tid > maxId) maxId = tid;
          usedIds.add(String(ct.id));
          const k = ct.url || `${ct.forum_name || ""}::${ct.title || ""}`;
          byKey.set(k, ct);
        }
        for (const it of impThreads) {
          if (!it || typeof it !== "object") continue;
          const k = it.url || `${it.forum_name || ""}::${it.title || ""}`;
          const prev = byKey.get(k);
          if (prev) {
            prev.is_starred = prev.is_starred || it.is_starred ? 1 : 0;
            if ((it.replies || []).length > (prev.replies || []).length) {
              prev.replies = it.replies;
            }
          } else {
            let assignedId = it.id;
            if (assignedId == null || usedIds.has(String(assignedId))) {
              assignedId = ++maxId;
            } else if (Number(assignedId) > maxId) {
              maxId = Number(assignedId);
            }
            usedIds.add(String(assignedId));
            byKey.set(k, { ...it, id: assignedId });
            threadsAdded++;
          }
        }
        const merged = Array.from(byKey.values()).sort((a, b) => Number(b.id || 0) - Number(a.id || 0));
        await this.saveThreads(merged);
      }

      // 8. Smart-merge search_history (preserve both sides, reassign colliding distinct IDs, never overwrite newer reports)
      let historyAdded = 0;
      if (impHist) {
        const curHist = await this.listHistory();
        const byId = new Map();
        const bySig = new Map();
        const usedFilenames = new Set();
        for (let i = 0; i < curHist.length; i++) {
          const ch = curHist[i];
          byId.set(String(ch.id), i);
          bySig.set(`${String(ch.question || "").trim()}::${String(ch.created_at || "").trim()}`, i);
          if (ch.filename) usedFilenames.add(String(ch.filename));
        }
        const isSafeLeaf = (fn) => Boolean(fn && typeof fn === "string" && !/[\\/]|^\.\.?$|\0/.test(fn));
        for (const ih of impHist) {
          if (!ih || typeof ih !== "object") continue;
          const sig = `${String(ih.question || "").trim()}::${String(ih.created_at || "").trim()}`;
          const impTs = String(ih.updated_at || ih.created_at || "");
          let shouldWriteFiles = false;
          let targetFilename = isSafeLeaf(ih.filename) ? ih.filename : "";

          if (bySig.has(sig)) {
            const idx = bySig.get(sig);
            const prev = curHist[idx];
            const prevTs = String(prev.updated_at || prev.created_at || "");
            const impNewer =
              impTs > prevTs ||
              (impTs === prevTs && String(ih.ai_answer || "").length > String(prev.ai_answer || "").length);
            if (impNewer) {
              curHist[idx] = {
                ...prev,
                ...ih,
                ...(Array.isArray(ih.turns) && ih.turns.length ? { turns: ih.turns } : prev.turns ? { turns: prev.turns } : {}),
                is_starred: Boolean(prev.is_starred || ih.is_starred),
              };
              shouldWriteFiles = true;
            } else if (ih.is_starred && !prev.is_starred) {
              prev.is_starred = true;
            }
          } else if (byId.has(String(ih.id))) {
            const idx = byId.get(String(ih.id));
            const prev = curHist[idx];
            const prevTs = String(prev.updated_at || prev.created_at || "");
            if (String(prev.question || "").trim() === String(ih.question || "").trim()) {
              if (impTs > prevTs || (impTs === prevTs && String(ih.ai_answer || "").length > String(prev.ai_answer || "").length)) {
                curHist[idx] = {
                  ...prev,
                  ...ih,
                  ...(Array.isArray(ih.turns) && ih.turns.length ? { turns: ih.turns } : prev.turns ? { turns: prev.turns } : {}),
                  is_starred: Boolean(prev.is_starred || ih.is_starred),
                };
                shouldWriteFiles = true;
              } else if (ih.is_starred && !prev.is_starred) {
                prev.is_starred = true;
              }
            } else {
              const newId = Date.now() + Math.floor(Math.random() * 100000);
              if (targetFilename && usedFilenames.has(targetFilename)) {
                targetFilename = `${newId}_${targetFilename}`;
              }
              const nextRec = { ...ih, id: newId, ...(targetFilename ? { filename: targetFilename } : {}) };
              curHist.push(nextRec);
              byId.set(String(newId), curHist.length - 1);
              bySig.set(sig, curHist.length - 1);
              if (targetFilename) usedFilenames.add(targetFilename);
              historyAdded++;
              shouldWriteFiles = true;
            }
          } else {
            if (targetFilename && usedFilenames.has(targetFilename)) {
              targetFilename = `${ih.id || Date.now()}_${targetFilename}`;
            }
            const nextRec = targetFilename && targetFilename !== ih.filename ? { ...ih, filename: targetFilename } : ih;
            curHist.push(nextRec);
            byId.set(String(nextRec.id), curHist.length - 1);
            bySig.set(sig, curHist.length - 1);
            if (targetFilename) usedFilenames.add(targetFilename);
            historyAdded++;
            shouldWriteFiles = true;
          }

          if (shouldWriteFiles && isSafeLeaf(ih.filename) && targetFilename) {
            if (files.has(`search_history/${ih.filename}`)) {
              await this._writeText(["search_history", targetFilename], files.get(`search_history/${ih.filename}`));
            }
            const srcJsName = ih.filename.replace(/\.md$/i, ".json");
            const dstJsName = targetFilename.replace(/\.md$/i, ".json");
            if (srcJsName && dstJsName && files.has(`search_history/${srcJsName}`)) {
              await this._writeText(["search_history", dstJsName], files.get(`search_history/${srcJsName}`));
            }
          }
        }
        curHist.sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")));
        await this.saveHistoryList(curHist);
      }

      this._lastFingerprints = await this.captureFingerprints().catch(() => null);
      await this.appendRunLog(
        `已完成跨端 ZIP 智能合并导入（备份于 ${backupDir}）：模型 +${profilesAdded}、数据源 +${forumsAdded}、Cookie ${cookiesMerged}、笔记 +${notesAdded}(更新${notesUpdated})、原帖 +${threadsAdded}、历史 +${historyAdded}`
      );
      return {
        profilesAdded,
        forumsAdded,
        cookiesMerged,
        notesAdded,
        notesUpdated,
        threadsAdded,
        historyAdded,
        backupDir,
      };
    }
  }

  window.LocalVault = new LocalVaultEngine();
  window.LocalVault.getDefaultForums = getDefaultForums;
  window.LocalVault._zipUtils = { buildZipUint8, parseZipUint8, sanitizeZipRelPath };
})();
