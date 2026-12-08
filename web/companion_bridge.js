/* =========================================================================
 * CompanionBridge — Communication Bridge with we-can-find · 浏览器伴侣
 * Also seamlessly bridges to native AndroidCompanion inside we-can-find APK!
 * Enables:
 *   1. Detecting extension / native Android companion & version
 *   2. 1-Click Sync & per-domain clear of user's own logged-in cookies
 *   3. Local-signed Xiaohongshu / Zhihu / Bilibili / YouTube / Generic co-collection
 *   4. Android ForegroundService keep-alive during long searches/streaming
 * ========================================================================= */

(() => {
  const APP_SRC = "ECG_APP";
  const EXT_SRC = "ECG_COMPANION";

  function hasAndroidCompanion() {
    return typeof window !== "undefined" && Boolean(window.AndroidCompanion && typeof window.AndroidCompanion.request === "function");
  }

  class CompanionBridge {
    constructor() {
      this.installed = false;
      this.version = "";
      this.runtime = hasAndroidCompanion() ? "android_app" : "web";
      this._pending = new Map();
      this._listeners = new Set();

      // Receive async responses from Android native CompanionHost
      window.__WCF_COMPANION_RESOLVE__ = (id, ok, dataOrErr, isJsonEncoded = false) => {
        if (!id || !this._pending.has(id)) return;
        const { resolve, reject, timer } = this._pending.get(id);
        clearTimeout(timer);
        this._pending.delete(id);
        if (ok) {
          if (isJsonEncoded && typeof dataOrErr === "string") {
            try {
              resolve(JSON.parse(dataOrErr));
            } catch (_parseErr) {
              reject(new Error("内置伴侣返回数据格式无效"));
            }
          } else {
            resolve(dataOrErr);
          }
        } else {
          const errMsg = typeof dataOrErr === "string" ? dataOrErr : (dataOrErr && dataOrErr.error) || "内置伴侣执行失败";
          reject(new Error(errMsg));
        }
      };

      // Receive challenge notifications when a target site asks the user to complete a human check
      window.__WCF_COMPANION_EVENT__ = (evtName, detail) => {
        if (evtName === "READY" && detail) {
          this.installed = true;
          this.version = detail.version || this.version || "2.1.3";
          this.runtime = detail.runtime || "android_app";
          this._notifyChange();
        }
      };

      window.addEventListener("message", (event) => {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.source !== EXT_SRC) return;

        if (msg.event === "READY") {
          this.installed = true;
          this.version = msg.version || "1.0.0";
          this.runtime = msg.runtime || "extension";
          this._notifyChange();
          return;
        }

        if (msg.id && this._pending.has(msg.id)) {
          const { resolve, reject, timer } = this._pending.get(msg.id);
          clearTimeout(timer);
          this._pending.delete(msg.id);
          if (msg.ok) {
            resolve(msg.data);
          } else {
            reject(new Error(msg.error || "伴侣扩展执行失败"));
          }
        }
      });
    }

    isAndroidApp() {
      return hasAndroidCompanion() || this.runtime === "android_app";
    }

    setKeepAlive(active, statusText = "") {
      try {
        if (window.AndroidCompanion && typeof window.AndroidCompanion.setKeepAlive === "function") {
          window.AndroidCompanion.setKeepAlive(Boolean(active), String(statusText || ""));
        }
      } catch (_e) {
        // ignore
      }
    }

    openLoginSheet(url, platform = "", title = "") {
      if (window.AndroidCompanion && typeof window.AndroidCompanion.openLogin === "function") {
        window.AndroidCompanion.openLogin(String(url || ""), String(platform || ""), String(title || ""));
        return true;
      }
      return false;
    }

    hardReloadApp() {
      try {
        if (window.AndroidCompanion && typeof window.AndroidCompanion.hardReloadApp === "function") {
          window.AndroidCompanion.hardReloadApp();
          return true;
        }
      } catch (_e) {
        // ignore
      }
      return false;
    }

    onChange(fn) {
      if (typeof fn === "function") this._listeners.add(fn);
    }

    _notifyChange() {
      for (const fn of this._listeners) {
        try {
          fn({ installed: this.installed, version: this.version, runtime: this.runtime });
        } catch (_e) {
          // ignore listener error
        }
      }
    }

    _request(action, payload = {}, timeoutMs = 15000) {
      const isApp = hasAndroidCompanion();
      const effectiveTimeout =
        isApp && (action === "SEARCH_XHS" || action === "SEARCH_ZHIHU" || action === "SEARCH_GENERIC")
          ? Math.max(timeoutMs, 110000)
          : timeoutMs;

      return new Promise((resolve, reject) => {
        const id = `ecg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
        const timer = setTimeout(() => {
          this._pending.delete(id);
          const timeoutMsg =
            action === "PING"
              ? isApp
                ? "内置安卓伴侣引擎正在初始化，请稍候重试"
                : "未检测到浏览器伴侣扩展响应（请先安装并启用伴侣扩展后刷新本页）"
              : action === "SEARCH_XHS" || action === "SEARCH_ZHIHU" || action === "SEARCH_GENERIC"
              ? isApp
                ? "手机内置伴侣助采超时（请检查网络或在数据源页进入原站完成安全验证后重试）"
                : "本机伴侣扩展后台助采超时（建议升级伴侣至最新版，或检查原站是否触发安全验证）"
              : "伴侣响应超时，请刷新页面后重试";
          reject(new Error(timeoutMsg));
        }, effectiveTimeout);
        this._pending.set(id, { resolve, reject, timer });

        if (isApp) {
          try {
            window.AndroidCompanion.request(id, action, JSON.stringify(payload || {}));
          } catch (err) {
            clearTimeout(timer);
            this._pending.delete(id);
            reject(err);
          }
        } else {
          window.postMessage({ source: APP_SRC, id, action, payload }, "*");
        }
      });
    }

    async detect(timeoutMs = 1200) {
      if (this.installed) {
        return { installed: true, version: this.version, runtime: this.runtime };
      }
      try {
        const res = await this._request("PING", {}, hasAndroidCompanion() ? Math.max(timeoutMs, 3500) : timeoutMs);
        this.installed = true;
        this.version = (res && res.version) || "2.1.3";
        this.runtime = (res && res.runtime) || (hasAndroidCompanion() ? "android_app" : "extension");
        this._notifyChange();
        return { installed: true, version: this.version, runtime: this.runtime };
      } catch (_e) {
        return { installed: false, version: "", runtime: hasAndroidCompanion() ? "android_app" : "web" };
      }
    }

    async syncPlatformCookies(platform, domains = [], baseUrl = "") {
      return await this._request("SYNC_COOKIES", { platform, domains, baseUrl }, 12000);
    }

    async clearPlatformCookies(platform, domains = [], baseUrl = "") {
      return await this._request("CLEAR_COOKIES", { platform, domains, baseUrl }, 12000);
    }

    async searchXiaohongshu(queries, maxNotes, forum) {
      const data = await this._request(
        "SEARCH_XHS",
        {
          queries,
          maxNotes: maxNotes || 12,
          forumId: forum ? forum.id : null,
          forumName: forum ? forum.name : "小红书 · 经验笔记与实测分享",
        },
        75000
      );
      return data || { threads: [], note: "" };
    }

    async searchZhihu(queries, maxResults, forum) {
      const data = await this._request(
        "SEARCH_ZHIHU",
        {
          queries,
          maxResults: maxResults || 16,
          forumId: forum ? forum.id : null,
          forumName: forum ? forum.name : "知乎 · 问答与深度专栏",
        },
        75000
      );
      return data || { threads: [], note: "" };
    }

    async searchGenericSource(queries, maxResults, forum) {
      const data = await this._request(
        "SEARCH_GENERIC",
        {
          queries,
          maxResults: maxResults || 8,
          forumId: forum ? forum.id : null,
          forumName: forum ? forum.name : "自定义来源",
          baseUrl: forum ? forum.base_url || "" : "",
          searchUrlTemplate: forum ? forum.search_url_template || "" : "",
        },
        65000
      );
      return data || { threads: [], note: "" };
    }
  }

  window.CompanionBridge = new CompanionBridge();
})();
