/* =========================================================================
 * CompanionBridge — Communication Bridge with we-can-find · 浏览器伴侣
 * Enables:
 *   1. Detecting extension installation & version
 *   2. 1-Click Sync of visitor's own logged-in browser cookies into LocalVault
 *   3. In-browser local-signed Xiaohongshu co-collection (zero server IP block!)
 * ========================================================================= */

(() => {
  const APP_SRC = "ECG_APP";
  const EXT_SRC = "ECG_COMPANION";

  class CompanionBridge {
    constructor() {
      this.installed = false;
      this.version = "";
      this._pending = new Map();
      this._listeners = new Set();

      window.addEventListener("message", (event) => {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.source !== EXT_SRC) return;

        if (msg.event === "READY") {
          this.installed = true;
          this.version = msg.version || "1.0.0";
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

    onChange(fn) {
      if (typeof fn === "function") this._listeners.add(fn);
    }

    _notifyChange() {
      for (const fn of this._listeners) {
        try {
          fn({ installed: this.installed, version: this.version });
        } catch (_e) {
          // ignore listener error
        }
      }
    }

    _request(action, payload = {}, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const id = `ecg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
        const timer = setTimeout(() => {
          this._pending.delete(id);
          const timeoutMsg =
            action === "PING"
              ? "未检测到浏览器伴侣扩展响应（请先安装并启用伴侣扩展后刷新本页）"
              : action === "SEARCH_XHS" || action === "SEARCH_ZHIHU" || action === "SEARCH_GENERIC"
              ? "本机伴侣扩展后台助采超时（建议升级伴侣至 v2.1.0，或检查原站是否触发安全验证）"
              : "浏览器伴侣扩展响应超时，请刷新页面后重试";
          reject(new Error(timeoutMsg));
        }, timeoutMs);
        this._pending.set(id, { resolve, reject, timer });
        window.postMessage({ source: APP_SRC, id, action, payload }, "*");
      });
    }

    async detect(timeoutMs = 1200) {
      if (this.installed) {
        return { installed: true, version: this.version };
      }
      try {
        const res = await this._request("PING", {}, timeoutMs);
        this.installed = true;
        this.version = (res && res.version) || "1.0.0";
        this._notifyChange();
        return { installed: true, version: this.version };
      } catch (_e) {
        return { installed: false, version: "" };
      }
    }

    async syncPlatformCookies(platform, domains = [], baseUrl = "") {
      const data = await this._request("SYNC_COOKIES", { platform, domains, baseUrl }, 10000);
      return data;
    }

    async clearPlatformCookies(platform, domains = [], baseUrl = "") {
      const data = await this._request("CLEAR_COOKIES", { platform, domains, baseUrl }, 10000);
      return data;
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
