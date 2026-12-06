// Content script bridge between the web app (localhost / *.workers.dev / configured custom domain)
// and the extension's background service worker. Strictly scoped to allowed origins.
(() => {
  if (window.__ECG_COMPANION_BOUND__) return;
  window.__ECG_COMPANION_BOUND__ = true;

  const APP_SRC = "ECG_APP";
  const EXT_SRC = "ECG_COMPANION";
  const VERSION =
    (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) ||
    "2.1.3";

  function announceReady() {
    window.postMessage(
      {
        source: EXT_SRC,
        event: "READY",
        version: VERSION,
      },
      "*"
    );
  }

  announceReady();
  window.addEventListener("DOMContentLoaded", announceReady);

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== APP_SRC || !msg.id || !msg.action) return;

    try {
      if (!chrome || !chrome.runtime || !chrome.runtime.id) {
        window.postMessage(
          {
            source: EXT_SRC,
            id: msg.id,
            ok: false,
            error: "伴侣扩展刚刚更新或重载，请按 F5 刷新当前网页即可恢复连接",
          },
          "*"
        );
        return;
      }

      chrome.runtime.sendMessage(
        { action: msg.action, payload: msg.payload || {} },
        (response) => {
          if (chrome.runtime.lastError) {
            const rawErr = chrome.runtime.lastError.message || "扩展通信异常";
            const friendly = rawErr.includes("context invalidated")
              ? "伴侣扩展刚刚更新或重载，请按 F5 刷新当前网页即可恢复连接"
              : rawErr;
            window.postMessage(
              {
                source: EXT_SRC,
                id: msg.id,
                ok: false,
                error: friendly,
              },
              "*"
            );
            return;
          }
          window.postMessage(
            {
              source: EXT_SRC,
              id: msg.id,
              ok: Boolean(response && response.ok),
              data: response ? response.data : null,
              error: response ? response.error : "伴侣扩展无响应，请刷新页面重试",
            },
            "*"
          );
        }
      );
    } catch (err) {
      const rawErr = String(err && err.message ? err.message : err);
      const friendly = rawErr.includes("context invalidated")
        ? "伴侣扩展刚刚更新或重载，请按 F5 刷新当前网页即可恢复连接"
        : rawErr;
      window.postMessage(
        {
          source: EXT_SRC,
          id: msg.id,
          ok: false,
          error: friendly,
        },
        "*"
      );
    }
  });
})();
