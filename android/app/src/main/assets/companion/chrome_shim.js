// Minimal Chrome MV3 API Shim for running companion-extension/background.js
// unmodified inside Android's headless EngineWebView!
(() => {
  const pending = new Map();
  let nextSeq = 1;

  function makeReqId(prefix) {
    return `${prefix}_${Date.now()}_${nextSeq++}`;
  }

  function nativeCall(method, payload) {
    return new Promise((resolve, reject) => {
      if (!window.AndroidEngine || typeof window.AndroidEngine.call !== "function") {
        reject(new Error("AndroidEngine unavailable"));
        return;
      }
      const id = makeReqId(method);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`AndroidEngine timeout: ${method}`));
      }, 95000);
      pending.set(id, { resolve, reject, timer });
      try {
        window.AndroidEngine.call(id, method, JSON.stringify(payload || {}));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  window.__WCF_ENGINE_RESOLVE__ = function (id, ok, result, isJsonEncoded) {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (ok) {
      if (isJsonEncoded && typeof result === "string") {
        try {
          entry.resolve(JSON.parse(result));
        } catch (_parseErr) {
          entry.reject(new Error("Engine returned invalid JSON"));
        }
      } else {
        entry.resolve(result);
      }
    } else {
      entry.reject(new Error(typeof result === "string" ? result : (result && result.error) || "Engine error"));
    }
  };

  // Event registries
  const msgListeners = new Set();
  const tabUpdatedListeners = new Set();
  const tabRemovedListeners = new Set();
  const winFocusListeners = new Set();

  window.__WCF_ENGINE_TAB_EVENT__ = function (evt, tabId, info, tab) {
    if (evt === "updated") {
      for (const fn of Array.from(tabUpdatedListeners)) {
        try { fn(tabId, info || {}, tab || { id: tabId, status: info?.status || "complete", url: info?.url || "" }); } catch (_e) {}
      }
    } else if (evt === "removed") {
      for (const fn of Array.from(tabRemovedListeners)) {
        try { fn(tabId, { windowId: 100, isWindowClosing: false }); } catch (_e) {}
      }
    }
  };

  // Read manifest version synchronously injected by Kotlin
  const manifestVer =
    (window.AndroidEngine && typeof window.AndroidEngine.getManifestVersion === "function" && window.AndroidEngine.getManifestVersion()) ||
    "2.1.3";
  window.__WCF_MANIFEST_VERSION__ = manifestVer;

  // Helper supporting both Promise and callback styles of Chrome MV3 APIs
  function wrapAsync(promise, cb) {
    if (typeof cb === "function") {
      promise
        .then((res) => {
          chrome.runtime.lastError = null;
          cb(res);
        })
        .catch((err) => {
          chrome.runtime.lastError = { message: String(err && err.message ? err.message : err) };
          cb(undefined);
          chrome.runtime.lastError = null;
        });
      return;
    }
    return promise;
  }

  // Override top-level fetch() in EngineWebView -> delegates to Kotlin OkHttp (ZERO CORS, includes CookieManager cookies incl. HttpOnly!)
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (input, init = {}) {
    const url = typeof input === "string" ? input : input && input.url ? input.url : "";
    if (!/^https?:\/\//i.test(url) || url.startsWith("https://appassets.androidplatform.net/")) {
      return origFetch ? origFetch(input, init) : Promise.reject(new Error("Unsupported local fetch"));
    }
    const headers = {};
    if (init && init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => { headers[k] = v; });
      } else if (typeof init.headers === "object") {
        Object.assign(headers, init.headers);
      }
    }
    const method = (init && init.method ? String(init.method) : "GET").toUpperCase();
    const body = init && typeof init.body === "string" ? init.body : null;
    const includeCreds = !init || init.credentials !== "omit";

    return new Promise((resolve, reject) => {
      let aborted = false;
      if (init && init.signal) {
        if (init.signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        init.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      }

      nativeCall("httpFetch", { url, method, headers, body, includeCreds })
        .then((r) => {
          if (aborted) return;
          const status = Number(r && r.status) || 0;
          const ok = status >= 200 && status < 300;
          const bodyText = String((r && r.body) || "");
          const respHeaders = new Headers();
          if (r && r.headers && typeof r.headers === "object") {
            for (const [hk, hv] of Object.entries(r.headers)) {
              try { respHeaders.set(String(hk), String(hv ?? "")); } catch (_e) {}
            }
          }
          resolve({
            ok,
            status,
            statusText: (r && r.statusText) || "",
            url: (r && r.url) || url,
            headers: respHeaders,
            text: () => Promise.resolve(bodyText),
            json: () => {
              try {
                return Promise.resolve(JSON.parse(bodyText));
              } catch (e) {
                return Promise.reject(e);
              }
            },
          });
        })
        .catch((err) => {
          if (!aborted) reject(err);
        });
    });
  };

  window.chrome = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: manifestVer, name: "we-can-find · 安卓内置伴侣" }),
      getPlatformInfo: (cb) => wrapAsync(Promise.resolve({ os: "android", arch: "arm64" }), cb),
      onMessage: {
        addListener: (fn) => { if (typeof fn === "function") msgListeners.add(fn); },
        removeListener: (fn) => msgListeners.delete(fn),
      },
    },
    cookies: {
      getAll: (details, cb) => wrapAsync(nativeCall("cookiesGetAll", details || {}), cb),
      remove: (details, cb) => wrapAsync(nativeCall("cookiesRemove", details || {}), cb),
    },
    windows: {
      create: (opts, cb) =>
        wrapAsync(
          nativeCall("tabCreate", { url: (opts && opts.url) || "about:blank" }).then((tab) => ({
            id: 100,
            state: "minimized",
            tabs: [tab],
          })),
          cb
        ),
      get: (winId, opts, cb) => {
        const callback = typeof opts === "function" ? opts : cb;
        return wrapAsync(Promise.resolve({ id: winId || 100, state: "minimized", tabs: [] }), callback);
      },
      update: (winId, info, cb) => wrapAsync(Promise.resolve({ id: winId || 100, state: "minimized" }), cb),
      remove: (_winId, cb) => wrapAsync(nativeCall("windowCloseAll", {}), cb),
      onFocusChanged: {
        addListener: (fn) => { if (typeof fn === "function") winFocusListeners.add(fn); },
        removeListener: (fn) => winFocusListeners.delete(fn),
      },
    },
    tabs: {
      create: (opts, cb) => wrapAsync(nativeCall("tabCreate", { url: (opts && opts.url) || "about:blank" }), cb),
      get: (tabId, cb) => wrapAsync(nativeCall("tabGet", { tabId }), cb),
      update: (tabId, opts, cb) => wrapAsync(nativeCall("tabUpdate", { tabId, url: opts && opts.url }), cb),
      remove: (tabId, cb) => wrapAsync(nativeCall("tabRemove", { tabId }), cb),
      onUpdated: {
        addListener: (fn) => { if (typeof fn === "function") tabUpdatedListeners.add(fn); },
        removeListener: (fn) => tabUpdatedListeners.delete(fn),
      },
      onRemoved: {
        addListener: (fn) => { if (typeof fn === "function") tabRemovedListeners.add(fn); },
        removeListener: (fn) => tabRemovedListeners.delete(fn),
      },
    },
    scripting: {
      executeScript: (injection, cb) => {
        const tabId = injection && injection.target ? injection.target.tabId : -1;
        const funcSrc = typeof injection.func === "function" ? injection.func.toString() : "() => null";
        const args = Array.isArray(injection.args) ? injection.args : [];
        return wrapAsync(
          nativeCall("executeScript", { tabId, funcSrc, args }).then((val) => [{ result: val }]),
          cb
        );
      },
    },
  };

  // Entry point invoked by Kotlin CompanionHost when MainWebView requests an action
  window.__WCF_ENGINE_DISPATCH__ = function (reqId, action, payloadJson) {
    let payload = {};
    try { payload = payloadJson ? JSON.parse(payloadJson) : {}; } catch (_e) {}

    if (action === "PING") {
      window.AndroidEngine.onDispatchResult(
        reqId,
        true,
        JSON.stringify({ version: manifestVer, runtime: "android_app", ok: true })
      );
      return;
    }

    const msg = { action, payload };
    const sender = { url: "http://127.0.0.1/", tab: { id: 1, windowId: 1, url: "http://127.0.0.1/" } };
    let replied = false;
    const sendResponse = (resp) => {
      if (replied) return;
      replied = true;
      if (resp && resp.ok === false) {
        window.AndroidEngine.onDispatchResult(reqId, false, String(resp.error || "内置伴侣执行失败"));
      } else {
        const out = resp && Object.prototype.hasOwnProperty.call(resp, "data") ? resp.data : resp;
        window.AndroidEngine.onDispatchResult(reqId, true, JSON.stringify(out === undefined ? null : out));
      }
    };

    try {
      let handled = false;
      for (const fn of Array.from(msgListeners)) {
        const keepOpen = fn(msg, sender, sendResponse);
        if (keepOpen === true || replied) {
          handled = true;
          break;
        }
      }
      if (!handled && !replied) {
        window.AndroidEngine.onDispatchResult(reqId, false, `未注册的伴侣指令: ${action}`);
      }
    } catch (err) {
      if (!replied) {
        window.AndroidEngine.onDispatchResult(reqId, false, String(err && err.message ? err.message : err));
      }
    }
  };
})();
