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

  class LocalVaultEngine {
    constructor() {
      this.username = "";
      this.secondPassword = "";
      this.dirHandle = null;
      this.pendingHandle = null;
      this.folderName = "";
      this.mode = "none"; // "folder" | "indexeddb" | "none"
      this._writeLocks = new Map();
      this._logChain = Promise.resolve();
    }

    supportsDirectoryPicker() {
      return typeof window.showDirectoryPicker === "function";
    }

    isUnlocked() {
      return Boolean(this.username && this.secondPassword);
    }

    getStatus() {
      return {
        username: this.username,
        unlocked: this.isUnlocked(),
        mode: this.mode,
        folderName: this.folderName,
        hasPendingHandle: Boolean(this.pendingHandle && !this.dirHandle),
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
    }

    async initForUser(username, secondPassword) {
      this.username = String(username || "").trim();
      this.secondPassword = String(secondPassword || "");
      this.dirHandle = null;
      this.pendingHandle = null;
      this.folderName = "";
      this.mode = "indexeddb";

      if (this.supportsDirectoryPicker()) {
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

      await this.appendRunLog(`用户「${this.username}」已解锁本地加密引擎（存储模式: ${this.mode === "folder" ? "本地文件夹 " + this.folderName : "浏览器本地缓存"}）`);
      return this.getStatus();
    }

    async reauthorizePendingHandle() {
      if (!this.pendingHandle) {
        return this.bindFolder();
      }
      const perm = await this.pendingHandle.requestPermission({ mode: "readwrite" });
      if (perm !== "granted") {
        throw new Error("未授予文件夹读写权限");
      }
      await this._attachFolderHandle(this.pendingHandle, true);
      this.pendingHandle = null;
      return this.getStatus();
    }

    async bindFolder() {
      if (!this.supportsDirectoryPicker()) {
        throw new Error("当前浏览器不支持本地文件夹直连（建议使用 Chrome 或 Edge 桌面版），数据已自动安全保存在当前浏览器本地隔离库中，也可随时手动导出备份。");
      }
      if (!this.isUnlocked()) {
        throw new Error("请先登录并输入二次密码解锁");
      }
      const handle = await window.showDirectoryPicker({
        id: "ecg_research_vault",
        mode: "readwrite",
      });
      await this._attachFolderHandle(handle, true);
      await idbSet(STORE_HANDLES, this.username, handle);
      this.pendingHandle = null;
      await this.appendRunLog(`绑定本地存档文件夹成功：${this.folderName}`);
      return this.getStatus();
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
      if (this.mode === "folder" && this.dirHandle) {
        return this._fsReadText(this.dirHandle, pathParts);
      }
      const val = await idbGet(STORE_FALLBACK, this._fallbackKey(pathParts));
      return typeof val === "string" ? val : null;
    }

    async _writeText(pathParts, text) {
      const lockKey = `${this.username}::${pathParts.join("/")}`;
      const prev = this._writeLocks.get(lockKey) || Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(async () => {
          if (this.mode === "folder" && this.dirHandle) {
            await this._fsWriteText(this.dirHandle, pathParts, text);
          }
          await idbSet(STORE_FALLBACK, this._fallbackKey(pathParts), text);
        });
      this._writeLocks.set(lockKey, next);
      await next;
    }

    // Verify second password offline against user's existing local AES-256-GCM encrypted vault blob
    async verifySecondPasswordLocally(username, secondPassword) {
      const uname = String(username || "").trim();
      if (!uname || !secondPassword) return { status: "no_local_blob" };
      for (const fname of ["account_config.enc.json", "auth_sessions.enc.json"]) {
        const raw = await idbGet(STORE_FALLBACK, `${uname}::${fname}`);
        if (typeof raw === "string" && raw.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.v && parsed.ct) {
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
      const fullRec = {
        id,
        question: (prevRec && prevRec.question) || record.question || "",
        keywords_zh: record.keywords_zh || (prevRec && prevRec.keywords_zh) || "",
        keywords_en: record.keywords_en || (prevRec && prevRec.keywords_en) || "",
        ai_answer: record.ai_answer || "",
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
  }

  window.LocalVault = new LocalVaultEngine();
  window.LocalVault.getDefaultForums = getDefaultForums;
})();
