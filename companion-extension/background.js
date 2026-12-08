// Background Service Worker for we-can-find · 浏览器伴侣
// Completely auditable: no remote analytics, no data exfiltration.
// Only responds to explicit messages from localhost / 127.0.0.1 / *.workers.dev / configured custom origins.

const VERSION =
  (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) ||
  "2.1.3";

const ALLOWED_ORIGIN_PREFIXES = [
  "http://127.0.0.1",
  "http://localhost",
];

// Additional custom deployment origins (auto-injected at build time from cf-search-all/wrangler.jsonc routes)
const EXTRA_ALLOWED_ORIGINS = [];

const PLATFORM_DOMAINS = {
  xiaohongshu: {
    domains: ["xiaohongshu.com"],
    urls: ["https://www.xiaohongshu.com/", "http://www.xiaohongshu.com/", "https://edith.xiaohongshu.com/"],
  },
  zhihu: {
    domains: ["zhihu.com"],
    urls: ["https://www.zhihu.com/", "http://www.zhihu.com/", "https://zhuanlan.zhihu.com/"],
  },
  muchong: {
    domains: ["muchong.com"],
    urls: ["https://muchong.com/", "http://muchong.com/"],
  },
  notebooklm: {
    domains: ["notebooklm.google.com", "google.com"],
    urls: ["https://notebooklm.google.com/", "https://accounts.google.com/"],
  },
  bilibili: {
    domains: ["bilibili.com"],
    urls: ["https://www.bilibili.com/", "https://search.bilibili.com/", "https://api.bilibili.com/"],
  },
  youtube: {
    domains: ["youtube.com", "google.com"],
    urls: ["https://www.youtube.com/", "https://accounts.google.com/"],
  },
  douyin: {
    domains: ["douyin.com"],
    urls: ["https://www.douyin.com/"],
  },
  weibo: {
    domains: ["weibo.com", "weibo.cn"],
    urls: ["https://weibo.com/", "https://s.weibo.com/"],
  },
  github: {
    domains: ["github.com"],
    urls: ["https://github.com/"],
  },
  twitter: {
    domains: ["x.com", "twitter.com"],
    urls: ["https://x.com/", "https://twitter.com/"],
  },
};

function extractRootDomain(rawHost) {
  const h = String(rawHost || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .split(":")[0]
    .replace(/^www\./, "");
  if (!h || /^\d+\.\d+\.\d+\.\d+$/.test(h)) return h;
  const parts = h.split(".").filter(Boolean);
  if (parts.length <= 2) return h;
  const twoPartTlds = new Set(["com.cn", "net.cn", "org.cn", "edu.cn", "gov.cn", "co.uk", "co.jp", "com.hk", "com.tw", "com.au"]);
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (twoPartTlds.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

function isAllowedSender(sender) {
  const url = (sender && sender.tab && sender.tab.url) || (sender && sender.url) || "";
  if (!url) return false;
  if (ALLOWED_ORIGIN_PREFIXES.some((p) => url.startsWith(p))) return true;
  if (EXTRA_ALLOWED_ORIGINS.some((p) => url.startsWith(p))) return true;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && parsed.hostname.endsWith(".workers.dev")) return true;
  } catch (_e) {
    // ignore invalid URL
  }
  return false;
}

// MV3 Service Worker keep-alive helper: prevents Chrome from terminating the worker
// during multi-platform background co-collection jobs.
async function withKeepAlive(asyncFn) {
  const timer = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => {});
    } catch (_e) {
      // ignore
    }
  }, 18000);
  try {
    return await asyncFn();
  } finally {
    clearInterval(timer);
  }
}

// =========================================================================
// Strictly-Minimized Background Helper Window (0 popups on screen, 0 tabs in main window!)
// =========================================================================

let _helperWinId = null;
let _helperInitialTabId = null;
let _helperInitialTabClaimed = false;
let _helperWinPromise = null;
let _helperRefCount = 0;
let _callerWinId = null;
let _focusGuardBound = false;

function onHelperWindowFocusChanged(focusedWinId) {
  if (_helperWinId !== null && focusedWinId === _helperWinId) {
    chrome.windows.update(_helperWinId, { state: "minimized" }).catch(() => {});
    if (_callerWinId !== null && _callerWinId !== _helperWinId) {
      chrome.windows.update(_callerWinId, { focused: true }).catch(() => {});
    }
  }
}

function bindFocusGuard() {
  if (_focusGuardBound) return;
  _focusGuardBound = true;
  try {
    chrome.windows.onFocusChanged.addListener(onHelperWindowFocusChanged);
  } catch (_e) {
    _focusGuardBound = false;
  }
}

function unbindFocusGuard() {
  if (!_focusGuardBound) return;
  _focusGuardBound = false;
  try {
    chrome.windows.onFocusChanged.removeListener(onHelperWindowFocusChanged);
  } catch (_e) {
    // ignore
  }
}

async function acquireHelperTab(firstUrl, callerWinId) {
  _helperRefCount++;
  if (callerWinId != null) _callerWinId = callerWinId;
  bindFocusGuard();

  if (_helperWinId !== null) {
    try {
      await chrome.windows.get(_helperWinId);
    } catch (_e) {
      _helperWinId = null;
      _helperInitialTabId = null;
      _helperInitialTabClaimed = false;
    }
  }

  if (_helperWinId === null) {
    if (!_helperWinPromise) {
      // CRITICAL Windows Chrome rule: pass ONLY { url, state: "minimized" }!
      // NEVER pass `focused`, `width`, `height`, `left`, or `top` alongside `state: "minimized"`,
      // otherwise Windows Chromium ignores `minimized` and pops up a normal window on screen!
      _helperWinPromise = chrome.windows
        .create({
          url: firstUrl,
          state: "minimized",
        })
        .then(async (win) => {
          _helperWinId = win && win.id != null ? win.id : null;
          _helperInitialTabId = win && Array.isArray(win.tabs) && win.tabs[0] ? win.tabs[0].id : null;
          _helperInitialTabClaimed = false;
          if (_helperWinId !== null && win && win.state !== "minimized") {
            await chrome.windows.update(_helperWinId, { state: "minimized" }).catch(() => {});
          }
          if (win && win.focused && _callerWinId !== null && _callerWinId !== _helperWinId) {
            await chrome.windows.update(_callerWinId, { focused: true }).catch(() => {});
          }
          return _helperWinId;
        })
        .catch(() => null)
        .finally(() => {
          _helperWinPromise = null;
        });
    }
    await _helperWinPromise;
  }

  // First caller claims the window's initial tab directly (zero `about:blank`, zero `active: true`!)
  if (_helperWinId !== null && _helperInitialTabId !== null && !_helperInitialTabClaimed) {
    _helperInitialTabClaimed = true;
    try {
      const info = await chrome.tabs.get(_helperInitialTabId);
      if (info && info.url !== firstUrl && info.pendingUrl !== firstUrl) {
        await chrome.tabs.update(_helperInitialTabId, { url: firstUrl });
      }
      return { windowId: _helperWinId, tabId: _helperInitialTabId };
    } catch (_e) {
      // fall through to creating an inactive tab inside the minimized window
    }
  }

  if (_helperWinId !== null) {
    // NEVER pass `active: true` — keeps the minimized window strictly minimized on Windows!
    const tab = await chrome.tabs.create({ windowId: _helperWinId, url: firstUrl, active: false });
    await chrome.windows.update(_helperWinId, { state: "minimized" }).catch(() => {});
    return { windowId: _helperWinId, tabId: tab.id };
  }

  // Ultimate fallback if window API unavailable
  const fbTab = await chrome.tabs.create({ url: firstUrl, active: false });
  return { windowId: null, tabId: fbTab.id };
}

async function navigateHelperTab(tabId, url) {
  // NEVER pass `active: true` — prevents Windows from un-minimizing the helper window!
  await chrome.tabs.update(tabId, { url });
  if (_helperWinId !== null) {
    chrome.windows.update(_helperWinId, { state: "minimized" }).catch(() => {});
  }
}

async function releaseHelperTab(tabId) {
  _helperRefCount = Math.max(0, _helperRefCount - 1);
  if (_helperRefCount === 0) {
    unbindFocusGuard();
    const wid = _helperWinId;
    _helperWinId = null;
    _helperInitialTabId = null;
    _helperInitialTabClaimed = false;
    _callerWinId = null;
    if (wid !== null) {
      try {
        await chrome.windows.remove(wid);
      } catch (_e) {
        // ignore already closed
      }
      return;
    }
  }
  if (tabId != null) {
    try {
      await chrome.tabs.remove(tabId);
    } catch (_e) {
      // ignore already closed
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isAllowedSender(sender)) {
    sendResponse({ ok: false, error: "来源域名不在伴侣扩展授权白名单内" });
    return false;
  }

  const action = message && message.action;
  const payload = (message && message.payload) || {};
  const storeId = (sender && sender.tab && sender.tab.cookieStoreId) || undefined;
  const callerWinId = (sender && sender.tab && sender.tab.windowId) || null;

  if (action === "PING") {
    sendResponse({
      ok: true,
      data: {
        version: VERSION,
        name: "we-can-find · 浏览器伴侣",
      },
    });
    return false;
  }

  if (action === "SYNC_COOKIES") {
    handleSyncCookies(payload, storeId)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (action === "CLEAR_COOKIES") {
    handleClearCookies(payload, storeId)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (action === "SEARCH_XHS") {
    withKeepAlive(() => handleSearchXhs(payload, callerWinId))
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (action === "SEARCH_ZHIHU") {
    withKeepAlive(() => handleSearchZhihu(payload, callerWinId))
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (action === "SEARCH_GENERIC") {
    withKeepAlive(() => handleSearchGeneric(payload, callerWinId))
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  sendResponse({ ok: false, error: `未知操作: ${action}` });
  return false;
});

async function safeGetCookies(filter) {
  try {
    const res = await chrome.cookies.getAll(filter);
    return Array.isArray(res) ? res : [];
  } catch (_e) {
    return [];
  }
}

async function handleSyncCookies(payload, storeId) {
  const platform = String(payload.platform || "").toLowerCase();
  const preset = PLATFORM_DOMAINS[platform] || null;

  const domainSet = new Set();
  const urlSet = new Set();
  if (preset) {
    for (const d of preset.domains) domainSet.add(d);
    for (const u of preset.urls) urlSet.add(u);
  }
  if (Array.isArray(payload.domains)) {
    for (const d of payload.domains) {
      const clean = String(d || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0].replace(/^www\./, "");
      if (clean) {
        domainSet.add(clean);
        const root = extractRootDomain(clean);
        if (root) domainSet.add(root);
        urlSet.add(`https://${clean}/`);
      }
    }
  }
  if (payload.domain) {
    const clean = String(payload.domain).trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0].replace(/^www\./, "");
    if (clean) {
      domainSet.add(clean);
      const root = extractRootDomain(clean);
      if (root) domainSet.add(root);
      urlSet.add(`https://${clean}/`);
    }
  }
  if (payload.baseUrl) {
    try {
      const u = new URL(payload.baseUrl);
      const h = u.hostname.toLowerCase().replace(/^www\./, "");
      if (h) {
        domainSet.add(h);
        const root = extractRootDomain(h);
        if (root) domainSet.add(root);
        urlSet.add(`${u.origin}/`);
      }
    } catch (_e) {
      // ignore invalid baseUrl
    }
  }
  if (domainSet.size === 0 && platform && platform.includes(".")) {
    domainSet.add(platform);
    const root = extractRootDomain(platform);
    if (root) domainSet.add(root);
    urlSet.add(`https://${platform}/`);
  }

  const domains = Array.from(domainSet);
  const urls = Array.from(urlSet);
  if (!domains.length) {
    throw new Error("未指定要同步的站点域名");
  }

  const rawCollected = [];
  const storeOpt = storeId ? { storeId } : {};

  for (const dom of domains) {
    const cleanDom = String(dom).replace(/^https?:\/\//, "").split("/")[0].replace(/^www\./, "");
    rawCollected.push(...(await safeGetCookies({ domain: cleanDom, ...storeOpt })));
    rawCollected.push(...(await safeGetCookies({ domain: cleanDom, partitionKey: {}, ...storeOpt })));
  }
  for (const u of urls) {
    rawCollected.push(...(await safeGetCookies({ url: u, ...storeOpt })));
  }

  const structuredMap = new Map();
  const flatMap = new Map();
  const nowSec = Math.floor(Date.now() / 1000);

  for (const c of rawCollected) {
    if (!c || !c.name || c.value === undefined) continue;
    if (c.expirationDate && c.expirationDate < nowSec) continue;

    const skey = `${c.name}::${c.domain || ""}::${c.path || "/"}`;
    if (!structuredMap.has(skey)) {
      structuredMap.set(skey, {
        name: c.name,
        value: c.value,
        domain: c.domain || "",
        path: c.path || "/",
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        expirationDate: c.expirationDate || null,
      });
    }
    if (!flatMap.has(c.name) || (c.value && !flatMap.get(c.name))) {
      flatMap.set(c.name, c.value);
    }
  }

  const cookiesList = Array.from(structuredMap.values());
  const pairs = [];
  for (const [k, v] of flatMap.entries()) {
    pairs.push(`${k}=${v}`);
  }

  if (pairs.length === 0) {
    throw new Error(
      `未在当前浏览器中检测到 ${domains.join(" / ")} 的任何 Cookie，请先点「① 去原站登录」完成登录后再点「② 已经登录 · 保存」`
    );
  }

  const keysLower = new Set(Array.from(flatMap.keys()).map((k) => k.toLowerCase()));
  let loggedInVerified = true;
  let authHint = "";
  let keyBadges = [];

  if (platform === "zhihu") {
    loggedInVerified = keysLower.has("z_c0");
    if (keysLower.has("z_c0")) keyBadges.push("z_c0");
    if (keysLower.has("d_c0")) keyBadges.push("d_c0");
    if (!loggedInVerified) {
      authHint = `未检测到知乎真实登录令牌 (z_c0)，当前仅发现 ${pairs.length} 条访客 Cookie。请在知乎新标签页完成扫码/账号登录并看到右上角个人头像后，再返回点击「② 我已登录 · 保存」。`;
    }
  } else if (platform === "xiaohongshu") {
    loggedInVerified = keysLower.has("web_session") || keysLower.has("id_token");
    if (keysLower.has("web_session")) keyBadges.push("web_session");
    if (keysLower.has("a1")) keyBadges.push("a1");
    if (!loggedInVerified) {
      authHint = `未检测到小红书真实登录令牌 (web_session)，当前仅发现 ${pairs.length} 条访客 Cookie。请在小红书完成扫码登录并看到左侧「我」头像后，再返回点击「② 我已登录 · 保存」。`;
    }
  } else if (platform === "notebooklm") {
    loggedInVerified =
      keysLower.has("__secure-1psid") ||
      keysLower.has("__secure-3psid") ||
      keysLower.has("sapisid") ||
      keysLower.has("sid");
    if (keysLower.has("__secure-1psid")) keyBadges.push("1PSID");
    else if (keysLower.has("sid")) keyBadges.push("SID");
    if (!loggedInVerified) {
      authHint = `未检测到 Google 账号登录令牌 (SID / __Secure-1PSID)，请先在 NotebookLM 页面完成 Google 登录后再点保存。`;
    }
  } else if (platform === "muchong") {
    const authKeys = Array.from(keysLower).filter(
      (k) => k.includes("auth") || k.includes("_uid") || k === "uid" || k.includes("discuz_uid") || k.includes("mc_uid")
    );
    loggedInVerified = authKeys.length > 0;
    if (authKeys.length > 0) keyBadges.push(authKeys[0]);
    if (!loggedInVerified) {
      authHint = `未检测到小木虫已登录凭证（当前仅发现 ${pairs.length} 条访客 Cookie）。注：小木虫即使不登录也可纯 HTTP 检索大部分公开帖；如需查看登录可见附件，请先完成小木虫登录后再保存。`;
    }
  } else if (platform === "bilibili" || domains.some((d) => d.includes("bilibili.com"))) {
    loggedInVerified = keysLower.has("sessdata") || keysLower.has("dedeuserid");
    if (keysLower.has("sessdata")) keyBadges.push("SESSDATA");
    if (keysLower.has("dedeuserid")) keyBadges.push("DedeUserID");
    if (!loggedInVerified) {
      authHint = `未检测到 B 站真实登录令牌 (SESSDATA)，当前仅发现 ${pairs.length} 条访客 Cookie。请在 B 站完成登录后再点击保存（注：未登录也可公开检索 B 站视频，登录后可获取更完整内容与减少风控）。`;
    }
  } else if (platform === "youtube" || domains.some((d) => d.includes("youtube.com"))) {
    loggedInVerified =
      keysLower.has("login_info") ||
      keysLower.has("sapisid") ||
      keysLower.has("__secure-3psid") ||
      keysLower.has("__secure-1psid");
    if (keysLower.has("login_info")) keyBadges.push("LOGIN_INFO");
    else if (keysLower.has("sapisid")) keyBadges.push("SAPISID");
    if (!loggedInVerified) {
      authHint = `未检测到 YouTube / Google 账号登录令牌，当前仅发现 ${pairs.length} 条访客 Cookie。请先在 YouTube 页面登录账号后再保存。`;
    }
  } else if (platform === "douyin" || domains.some((d) => d.includes("douyin.com"))) {
    loggedInVerified = keysLower.has("sessionid") || keysLower.has("sessionid_ss") || keysLower.has("passport_csrf_token");
    if (keysLower.has("sessionid_ss")) keyBadges.push("sessionid_ss");
    else if (keysLower.has("sessionid")) keyBadges.push("sessionid");
    if (!loggedInVerified) {
      authHint = `未检测到抖音登录令牌 (sessionid)，当前仅发现 ${pairs.length} 条访客 Cookie。请在抖音完成扫码登录后再点击保存。`;
    }
  } else if (platform === "weibo" || domains.some((d) => d.includes("weibo.com"))) {
    loggedInVerified = keysLower.has("sub");
    if (keysLower.has("sub")) keyBadges.push("SUB");
    if (!loggedInVerified) {
      authHint = `未检测到微博登录令牌 (SUB)，请在微博完成登录后再点击保存。`;
    }
  } else if (platform === "github" || domains.some((d) => d.includes("github.com"))) {
    loggedInVerified = keysLower.has("user_session") || keysLower.has("logged_in");
    if (keysLower.has("user_session")) keyBadges.push("user_session");
    if (!loggedInVerified) {
      authHint = `未检测到 GitHub 登录凭证 (user_session)，请先登录 GitHub 后再保存。`;
    }
  } else if (platform === "twitter" || domains.some((d) => d === "x.com" || d === "twitter.com")) {
    loggedInVerified = keysLower.has("auth_token");
    if (keysLower.has("auth_token")) keyBadges.push("auth_token");
    if (!loggedInVerified) {
      authHint = `未检测到 X / Twitter 登录凭证 (auth_token)，请先登录后再保存。`;
    }
  } else {
    // Universal custom website: accept captured session cookies & highlight detected auth keys
    const commonAuth = Array.from(keysLower).filter((k) =>
      /(session|token|auth|sid|uid|user|jwt|login|pass)/i.test(k)
    );
    if (commonAuth.length > 0) keyBadges.push(...commonAuth.slice(0, 2));
    loggedInVerified = pairs.length > 0;
  }

  return {
    platform: platform || domains[0],
    domains,
    cookiesCount: pairs.length,
    loggedInVerified,
    keyBadges,
    authHint,
    cookieHeader: pairs.join("; "),
    cookiesList,
    syncedAt: new Date().toISOString(),
  };
}

async function handleClearCookies(payload, storeId) {
  const platform = String(payload.platform || "").toLowerCase();
  const preset = PLATFORM_DOMAINS[platform] || null;
  const domainSet = new Set();
  const urlSet = new Set();
  if (preset) {
    for (const d of preset.domains) domainSet.add(d);
    for (const u of preset.urls) urlSet.add(u);
  }
  if (Array.isArray(payload.domains)) {
    for (const d of payload.domains) {
      const clean = String(d || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0].replace(/^www\./, "");
      if (clean) {
        domainSet.add(clean);
        urlSet.add(`https://${clean}/`);
      }
    }
  }
  if (payload.domain) {
    const clean = String(payload.domain).trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0].replace(/^www\./, "");
    if (clean) {
      domainSet.add(clean);
      urlSet.add(`https://${clean}/`);
    }
  }
  if (domainSet.size === 0 && platform && platform.includes(".")) {
    domainSet.add(platform);
    urlSet.add(`https://${platform}/`);
  }
  const domains = Array.from(domainSet);
  const urls = Array.from(urlSet);
  if (!domains.length) {
    throw new Error("未指定要清理的站点域名");
  }

  const storeOpt = storeId ? { storeId } : {};
  const toRemove = [];
  for (const dom of domains) {
    const cleanDom = String(dom).replace(/^https?:\/\//, "").split("/")[0].replace(/^www\./, "");
    toRemove.push(...(await safeGetCookies({ domain: cleanDom, ...storeOpt })));
  }
  for (const u of urls) {
    toRemove.push(...(await safeGetCookies({ url: u, ...storeOpt })));
  }

  const seen = new Set();
  let removedCount = 0;
  for (const c of toRemove) {
    if (!c || !c.name || !c.domain) continue;
    const host = c.domain.replace(/^\./, "");
    const proto = c.secure ? "https://" : "http://";
    const fullUrl = `${proto}${host}${c.path || "/"}`;
    const key = `${c.name}::${fullUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await chrome.cookies.remove({
        url: fullUrl,
        name: c.name,
        ...(storeId ? { storeId } : {}),
      });
      removedCount++;
    } catch (_e) {
      // ignore individual cookie removal failure
    }
  }

  return { platform: platform || domains[0], removedCount };
}

function waitTabComplete(tabId, timeoutMs = 11000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") {
        finish();
      }
    };
    const onRemoved = (id) => {
      if (id === tabId) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId, (tabInfo) => {
      if (chrome.runtime.lastError || !tabInfo || tabInfo.status === "complete") {
        finish();
      }
    });
  });
}

function stripHtmlSimple(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<\/?(?:em|strong|b|i|mark|font)\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, d) => {
      const code = Number(d);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function replyContentSig(text) {
  return String(text || "").replace(/\s+/g, "").slice(0, 64);
}

function isTruncatedZhihuExcerpt(text) {
  const s = String(text || "").trim();
  return s.endsWith("阅读全文") || s.endsWith("...阅读全文") || s.endsWith("…阅读全文") || s.includes("…\n阅读全文");
}

function mergeRepliesDedup(existingReplies, incomingReplies, maxReplies = 4) {
  const out = [];
  const sigIndex = new Map();

  const ingest = (r) => {
    if (!r || !r.content) return;
    const cleanBody = String(r.content).trim();
    if (cleanBody.length < 18) return;
    const sig = replyContentSig(cleanBody);
    if (!sig) return;

    if (sigIndex.has(sig)) {
      const idx = sigIndex.get(sig);
      const prev = out[idx];
      const prevTrunc = isTruncatedZhihuExcerpt(prev.content);
      const curTrunc = isTruncatedZhihuExcerpt(cleanBody);
      if ((prevTrunc && !curTrunc) || (cleanBody.length > prev.content.length + 80 && !curTrunc)) {
        out[idx] = { ...prev, ...r, content: cleanBody };
      }
      return;
    }

    for (let i = 0; i < out.length; i++) {
      const prevNorm = out[i].content.replace(/\s+/g, "");
      const curNorm = cleanBody.replace(/\s+/g, "");
      const probePrev = prevNorm.slice(0, Math.min(48, prevNorm.length));
      const probeCur = curNorm.slice(0, Math.min(48, curNorm.length));
      if ((probePrev.length >= 24 && curNorm.includes(probePrev)) || (probeCur.length >= 24 && prevNorm.includes(probeCur))) {
        if (cleanBody.length > out[i].content.length + 40 && !isTruncatedZhihuExcerpt(cleanBody)) {
          out[i] = { ...out[i], ...r, content: cleanBody };
        }
        return;
      }
    }

    if (out.length < maxReplies) {
      sigIndex.set(sig, out.length);
      out.push({ ...r, content: cleanBody });
    }
  };

  for (const r of existingReplies || []) ingest(r);
  for (const r of incomingReplies || []) ingest(r);

  return out.map((r, i) => ({
    ...r,
    floor_number: i + 1,
    floor_label:
      r.floor_label && (r.floor_label === "专栏全文" || r.floor_label === "笔记正文") && i === 0
        ? r.floor_label
        : `回答 #${i + 1}`,
  }));
}

// =========================================================================
// 1. Xiaohongshu Dual-Channel Co-Collector (Strictly Minimized Window!)
//    - Channel A: MAIN-world __INITIAL_STATE__ + XHR hook (feed + comments + sub-comments)
//    - Channel B: Gentle 2-concurrent same-origin /explore/ SSR full-text fill
//    Works reliably even while window is truly minimized (immune to occlusion throttling)!
// =========================================================================

async function handleSearchXhs(payload, callerWinId) {
  const rawQueries = Array.isArray(payload.queries) ? payload.queries : [];
  const queries = rawQueries.map((q) => String(q || "").trim()).filter(Boolean).slice(0, 3);
  if (!queries.length) {
    return { threads: [], note: "未提供小红书检索词" };
  }

  const maxNotes = Math.min(55, Math.max(8, Number(payload.maxNotes || 16)));
  const forumId = payload.forumId ?? null;
  const forumName = String(payload.forumName || "小红书 · 经验笔记与实测分享");
  const deadline = Date.now() + (maxNotes > 18 ? 58000 : 42000);
  const perQueryQuota = Math.max(8, Math.ceil(maxNotes / Math.max(1, queries.length)) + 4);

  const collectedMap = new Map();
  let lastWarning = "";
  let tabId = null;

  try {
    for (let qi = 0; qi < queries.length; qi++) {
      if (collectedMap.size >= maxNotes) break;
      const remainMs = deadline - Date.now();
      if (remainMs < 4500) break;

      const q = queries[qi];
      const targetUrl = `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(q)}&source=web_search_result_notes`;

      try {
        if (tabId == null) {
          const acq = await acquireHelperTab(targetUrl, callerWinId);
          tabId = acq.tabId;
        } else {
          await navigateHelperTab(tabId, targetUrl);
        }

        await waitTabComplete(tabId, Math.min(10000, remainMs - 1500));

        const afterLoadMs = deadline - Date.now();
        if (afterLoadMs < 2500) break;

        const queriesLeft = queries.length - qi;
        const perQueryBudget =
          queriesLeft <= 1
            ? afterLoadMs - 600
            : Math.min(afterLoadMs - 2000, Math.max(10000, Math.floor(afterLoadMs / queriesLeft)));

        // Balanced per-query quota ensures Q1, Q2, and Q3 ALL contribute diverse notes instead of Q1 hogging 100%!
        const remainTotal = Math.max(6, maxNotes - collectedMap.size + 3);
        const remainCount = queriesLeft <= 1 ? remainTotal : Math.min(remainTotal, perQueryQuota);
        const alreadyIds = Array.from(collectedMap.keys());
        // Rich comment modal cap: top 5 on Query 1, top 3 on subsequent queries
        const richModalQuota = qi === 0 ? Math.min(5, remainCount) : Math.min(3, remainCount);

        const execRes = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: inPageCollectXhsDualChannel,
          args: [remainCount, alreadyIds, Math.max(5000, perQueryBudget), richModalQuota],
        });

        const out = execRes && execRes[0] && execRes[0].result ? execRes[0].result : null;
        if (out && out.warning) {
          lastWarning = out.warning;
          if (/安全验证|尚未登录/.test(out.warning)) break;
        }
        if (out && Array.isArray(out.notes)) {
          for (const n of out.notes) {
            if (!n || !n.url) continue;
            const key = n.noteId || n.url;
            if (!collectedMap.has(key)) {
              collectedMap.set(key, {
                forum_id: forumId,
                forum_name: forumName,
                title: n.title || "小红书笔记",
                url: n.url,
                author: n.author || "",
                question_content: "",
                replies: n.replies || [],
              });
            }
          }
        }
      } catch (err) {
        lastWarning = `本机小红书助采提示: ${err && err.message ? err.message : err}`;
      }
    }
  } finally {
    await releaseHelperTab(tabId);
  }

  const finalThreads = Array.from(collectedMap.values()).slice(0, maxNotes);
  return {
    threads: finalThreads,
    note: finalThreads.length > 0 ? "" : lastWarning || "本机小红书后台助采未命中匹配笔记",
  };
}

async function inPageCollectXhsDualChannel(limitCount, alreadyIds = [], budgetMs = 20000, richModalQuota = 5) {
  const localDeadline = Date.now() + Math.max(5000, Number(budgetMs || 20000));
  const hasTime = (marginMs = 1200) => Date.now() + marginMs < localDeadline;
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Math.min(ms, localDeadline - Date.now()))));
  const seenNids = new Set(alreadyIds || []);

  // 1. Install idempotent MAIN-world XHR/fetch capture hook for XHS /feed and /comment/page JSON!
  if (!window.__ECG_XHS_CAP__) {
    window.__ECG_XHS_CAP__ = { searchItems: [], feedById: {}, commentsById: {} };
    const cap = window.__ECG_XHS_CAP__;
    const ingestXhsPayload = (urlStr, data) => {
      try {
        if (!data || typeof data !== "object") return;
        if (urlStr.includes("/api/sns/web/v1/search/notes")) {
          const items = (data.data && data.data.items) || [];
          for (const it of items) {
            const nid = it && it.id ? String(it.id) : "";
            const nc = (it && it.note_card) || {};
            const tok = (it && it.xsec_token) || "";
            if (nid && tok && /^[0-9a-fA-F]{24}$/.test(nid)) {
              cap.searchItems.push({
                nid,
                xsecToken: tok,
                title: clean(nc.display_title || nc.title || ""),
                author: clean((nc.user && nc.user.nickname) || ""),
              });
            }
          }
        } else if (urlStr.includes("/api/sns/web/v1/feed")) {
          const items = (data.data && data.data.items) || [];
          for (const it of items) {
            if (it && it.id && it.note_card) {
              cap.feedById[String(it.id)] = it.note_card;
            }
          }
        } else if (urlStr.includes("/comment/page")) {
          const m = urlStr.match(/[?&]note_id=([0-9a-fA-F]{24})/);
          const comms = (data.data && data.data.comments) || [];
          if (m && comms.length) {
            const nid = m[1];
            if (!cap.commentsById[nid]) cap.commentsById[nid] = [];
            cap.commentsById[nid].push(...comms);
          }
        }
      } catch (_e) { /* ignore */ }
    };

    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = async function (...args) {
        const resp = await origFetch.apply(this, args);
        try {
          const urlStr = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
          if (urlStr.includes("/api/sns/web/")) {
            resp.clone().json().then((d) => ingestXhsPayload(urlStr, d)).catch(() => {});
          }
        } catch (_e) { /* ignore */ }
        return resp;
      };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__ecgUrl = String(url || "");
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        if (this.__ecgUrl && this.__ecgUrl.includes("/api/sns/web/")) {
          this.addEventListener("load", function () {
            try {
              if (this.status === 200 && this.responseText) {
                ingestXhsPayload(this.__ecgUrl, JSON.parse(this.responseText));
              }
            } catch (_e) { /* ignore */ }
          });
        }
      } catch (_e) { /* ignore */ }
      return origSend.apply(this, arguments);
    };
  }
  const cap = window.__ECG_XHS_CAP__;

  const waitCondition = (predicate, timeoutMs = 3500) =>
    new Promise((resolve) => {
      try {
        const hit = predicate();
        if (hit) return resolve(hit);
      } catch (_e) { /* ignore */ }
      const effectiveMs = Math.max(180, Math.min(timeoutMs, localDeadline - Date.now()));
      if (effectiveMs <= 180) return resolve(null);
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        obs.disconnect();
        clearInterval(poll);
        clearTimeout(timer);
        resolve(val);
      };
      const check = () => {
        try {
          const v = predicate();
          if (v) finish(v);
        } catch (_e) { /* ignore */ }
      };
      const obs = new MutationObserver(check);
      obs.observe(document.documentElement || document.body, { childList: true, subtree: true, attributes: true });
      const poll = setInterval(check, 160);
      const timer = setTimeout(() => finish(null), effectiveMs);
    });

  // Extract search feed items directly from Vue/Pinia __INITIAL_STATE__ (works even when window is minimized!)
  const readInitialStateFeeds = () => {
    const found = [];
    try {
      const st = window.__INITIAL_STATE__;
      if (!st || !st.search) return found;
      const rawFeeds = st.search.feeds;
      const list = Array.isArray(rawFeeds)
        ? rawFeeds
        : Array.isArray(rawFeeds && rawFeeds._rawValue)
        ? rawFeeds._rawValue
        : Array.isArray(rawFeeds && rawFeeds.value)
        ? rawFeeds.value
        : [];
      for (const it of list) {
        if (!it) continue;
        const nid = String(it.id || "");
        const tok = String(it.xsecToken || it.xsec_token || "");
        const nc = it.noteCard || it.note_card || {};
        if (nid && tok && /^[0-9a-fA-F]{24}$/.test(nid)) {
          found.push({
            nid,
            xsecToken: tok,
            title: clean(nc.displayTitle || nc.display_title || nc.title || ""),
            author: clean((nc.user && (nc.user.nickname || nc.user.nickName)) || ""),
          });
        }
      }
    } catch (_e) { /* ignore */ }
    return found;
  };

  // Wait for either __INITIAL_STATE__ feeds, XHR search items, OR DOM cards
  await waitCondition(
    () =>
      readInitialStateFeeds().length > 0 ||
      cap.searchItems.length > 0 ||
      Boolean(document.querySelector("section.note-item a[href*='/search_result/'], section.note-item a[href*='/explore/']")),
    5500
  );

  // Check login/captcha gate
  const bodyTxt = (document.body && document.body.innerText) || "";
  const hasAnySeed =
    readInitialStateFeeds().length > 0 ||
    cap.searchItems.length > 0 ||
    Boolean(document.querySelector("section.note-item a[href*='/search_result/'], section.note-item a[href*='/explore/']"));
  if (!hasAnySeed) {
    if (location.href.includes("captcha") || bodyTxt.includes("安全验证") || bodyTxt.includes("滑动验证")) {
      return { notes: [], warning: "小红书触发安全验证，请手动打开小红书完成验证后再试" };
    }
    if (bodyTxt.includes("扫码登录") || bodyTxt.includes("登录后查看搜索结果")) {
      return { notes: [], warning: "您当前浏览器尚未登录小红书，请先在数据源页点击「① 去原站登录」完成小红书登录" };
    }
    return { notes: [], warning: "小红书搜索页未渲染出笔记卡片，请确认已在浏览器登录小红书" };
  }

  // Dynamic scroll steps proportional to requested limitCount so large quotas (12~30+) load enough cards
  const maxScrollSteps = Math.min(8, Math.max(2, Math.ceil(limitCount / 6) + 1));
  for (let sc = 0; sc < maxScrollSteps && hasTime(7000); sc++) {
    const before = document.querySelectorAll("section.note-item").length + cap.searchItems.length;
    if (before >= limitCount + 12) break;
    window.scrollBy(0, 1600);
    const feedWrap = document.querySelector(".feeds-container, .search-layout__main");
    if (feedWrap && feedWrap.scrollTop !== undefined) feedWrap.scrollTop += 1600;
    await sleep(650);
  }
  window.scrollTo(0, 0);

  // Merge candidate list from all 3 sources (__INITIAL_STATE__ + XHR hook + broad DOM selectors)
  // Universal query-token relevance scoring (works for ANY user topic, zero domain lock-in!)
  let currentKw = "";
  try {
    currentKw = new URLSearchParams(location.search).get("keyword") || "";
  } catch (_e) {
    currentKw = "";
  }
  const queryTokens = String(currentKw)
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  const candByNid = new Map();
  const addCandidate = (nid, xsecToken, previewTitle, author, hasDomCard = false) => {
    if (!nid || !/^[0-9a-fA-F]{24}$/.test(nid) || seenNids.has(nid)) return;
    const existing = candByNid.get(nid);
    const bestTitle = previewTitle || (existing && existing.previewTitle) || "";
    const bestTok = xsecToken || (existing && existing.xsecToken) || "";
    const bestAuth = author || (existing && existing.author) || "";
    const domFlag = hasDomCard || Boolean(existing && existing.hasDomCard);
    const titleLow = bestTitle.toLowerCase();
    let tokenHits = 0;
    for (const tk of queryTokens) {
      if (titleLow.includes(tk)) tokenHits += 1;
    }
    const score = tokenHits * 6 + (bestTitle.length >= 6 ? 2 : 0) + (domFlag ? 1 : 0);
    candByNid.set(nid, { nid, xsecToken: bestTok, previewTitle: bestTitle, author: bestAuth, hasDomCard: domFlag, score });
  };

  for (const it of readInitialStateFeeds()) {
    addCandidate(it.nid, it.xsecToken, it.title, it.author, false);
  }
  for (const it of cap.searchItems) {
    addCandidate(it.nid, it.xsecToken, it.title, it.author, false);
  }
  const domLinks = Array.from(
    document.querySelectorAll("section.note-item a.cover[href], section.note-item a[href*='/search_result/'], section.note-item a[href*='/explore/']")
  );
  for (const a of domLinks) {
    const href = a.getAttribute("href") || "";
    const m = href.match(/\/(?:search_result|explore)\/([0-9a-fA-F]{24})/);
    if (!m) continue;
    const nid = m[1];
    const tm = href.match(/[?&]xsec_token=([^&]+)/);
    const tok = tm ? decodeURIComponent(tm[1]) : "";
    const sec = a.closest("section.note-item");
    const titleEl = sec ? sec.querySelector(".title, a.title, .footer .title") : null;
    const authEl = sec ? sec.querySelector(".author .name, .name") : null;
    const previewTitle = clean(titleEl ? titleEl.textContent : "");
    const author = clean(authEl ? authEl.textContent : "");
    addCandidate(nid, tok, previewTitle, author, Boolean(a.classList && a.classList.contains("cover")));
  }

  const candidates = Array.from(candByNid.values())
    .filter((c) => c.xsecToken)
    .sort((a, b) => b.score - a.score);

  const notes = [];
  const collectedIds = new Set();

  const formatCommentsJson = (rawComms, curUrl) => {
    const out = [];
    const seen = new Set();
    for (const cItem of rawComms || []) {
      if (out.length >= 7) break;
      const cUser = clean((cItem.user_info && cItem.user_info.nickname) || (cItem.userInfo && cItem.userInfo.nickname) || "");
      const cBody = clean(cItem.content || "");
      const subLines = [];
      for (const sub of cItem.sub_comments || cItem.subComments || []) {
        const sUser = clean((sub.user_info && sub.user_info.nickname) || (sub.userInfo && sub.userInfo.nickname) || "回复");
        const sBody = clean(sub.content || "");
        if (sBody.length >= 3) subLines.push(`  ↳ @${sUser}：${sBody}`);
      }
      if (!cBody && subLines.length === 0) continue;
      if (cBody.length < 5 && subLines.length === 0) continue;
      if (/^(蹲|求|同问|马住|码住|收藏|点赞|谢谢|感谢|厉害|学习了|已三连|666)$/.test(cBody)) continue;
      const combined = (cUser ? `@${cUser}：${cBody}` : cBody) + (subLines.length ? "\n" + subLines.slice(0, 4).join("\n") : "");
      const sig = combined.replace(/\s+/g, "").slice(0, 45);
      if (seen.has(sig)) continue;
      seen.add(sig);
      const likes = cItem.like_count || cItem.likeCount || "";
      out.push({
        floor_number: out.length + 2,
        floor_label: `评论交流 #${out.length + 1}`,
        author: cUser,
        content: combined.slice(0, 1200),
        votes: likes && String(likes) !== "0" ? `赞 ${likes}` : "",
        direct_url: curUrl,
      });
    }
    return out;
  };

  // =========================================================================
  // PHASE 1: Rich Comments + Sub-Comments via In-Page Modal + XHR JSON Hook (Top 5)
  // =========================================================================
  const getOpenModal = () => document.querySelector("#noteContainer, .note-detail-mask");
  const closeOpenModal = async () => {
    if (!getOpenModal()) return;
    const cb = document.querySelector(".close-circle, .note-detail-mask .close-box, .close-mask-dark, [class*='close-icon']");
    if (cb) cb.click();
    else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitCondition(() => !getOpenModal(), 700);
  };

  let modalDone = 0;
  for (const cand of candidates) {
    if (modalDone >= richModalQuota || notes.length >= limitCount || !hasTime(5500)) break;
    const linkEl = document.querySelector(`section.note-item a.cover[href*='${cand.nid}']`);
    if (!linkEl) continue;

    try {
      await closeOpenModal();
      linkEl.scrollIntoView({ block: "center" });
      linkEl.click();

      // Wait for EITHER hooked `/feed` JSON OR rendered modal text!
      await waitCondition(
        () =>
          Boolean(cap.feedById[cand.nid]) ||
          Boolean(getOpenModal() && getOpenModal().querySelector("#detail-desc, #detail-title")),
        2400
      );

      const modal = getOpenModal();
      if (modal) {
        const scroller = modal.querySelector(".note-scroller, .comments-container");
        if (scroller) scroller.scrollTop = Math.min(scroller.scrollHeight, 1000);
        await waitCondition(
          () =>
            Boolean(cap.commentsById[cand.nid] && cap.commentsById[cand.nid].length > 0) ||
            modal.querySelectorAll(".comment-item").length >= 2 ||
            Boolean(modal.querySelector(".no-comments-text, .end-container")),
          900
        );
      }

      const curUrl = `https://www.xiaohongshu.com/explore/${cand.nid}?xsec_token=${encodeURIComponent(cand.xsecToken)}&xsec_source=pc_search`;
      const feedObj = cap.feedById[cand.nid] || null;
      const domTitle = modal ? clean((modal.querySelector("#detail-title, .title") || {}).textContent || "") : "";
      const domDesc = modal ? clean((modal.querySelector("#detail-desc, .desc") || {}).innerText || "") : "";
      const domAuthor = modal ? clean((modal.querySelector(".author-wrapper .username, .username, .name") || {}).textContent || "") : "";

      const title = clean((feedObj && feedObj.title) || domTitle || cand.previewTitle || "小红书笔记");
      let desc = clean((feedObj && feedObj.desc) || domDesc || "");
      const tags = feedObj && Array.isArray(feedObj.tag_list) ? feedObj.tag_list.map((t) => `#${t.name || ""}`).filter((t) => t.length > 1).join(" ") : "";
      if (tags && desc.length < 40 && !desc.includes("#")) {
        desc = `${desc} ${tags}`.trim();
      }
      const author = clean((feedObj && feedObj.user && feedObj.user.nickname) || domAuthor || cand.author || "");
      const likes = (feedObj && feedObj.interact_info && feedObj.interact_info.liked_count) || "";

      const replies = [];
      if (desc.length >= 6 || title.length >= 8) {
        replies.push({
          floor_number: 1,
          floor_label: "笔记正文",
          author,
          content: (desc || title).slice(0, 3600),
          votes: likes && String(likes) !== "0" ? `赞 ${likes}` : "",
          direct_url: curUrl,
        });
      }

      // Prefer structured JSON comments (with sub_comments!), else fallback to DOM `.comment-item`
      const jsonComms = formatCommentsJson(cap.commentsById[cand.nid] || [], curUrl);
      if (jsonComms.length > 0) {
        replies.push(...jsonComms);
      } else if (modal) {
        const cNodes = Array.from(modal.querySelectorAll(".comment-item"));
        const seenC = new Set();
        for (const cn of cNodes) {
          if (replies.length >= 8) break;
          const cTxt = clean((cn.querySelector(".content, .note-text") || {}).innerText || "");
          const cAuth = clean((cn.querySelector(".author .name, .name") || {}).textContent || "");
          if (cTxt.length < 6 || seenC.has(cTxt)) continue;
          if (/^(蹲|求|同问|马住|码住|收藏|点赞|谢谢|感谢|厉害|学习了|已三连|666)$/.test(cTxt)) continue;
          seenC.add(cTxt);
          replies.push({
            floor_number: replies.length + 1,
            floor_label: `评论 #${replies.length}`,
            author: cAuth,
            content: cTxt.slice(0, 900),
            votes: "",
            direct_url: curUrl,
          });
        }
      }

      if (replies.length > 0) {
        notes.push({ noteId: cand.nid, title, author, url: curUrl, replies });
        collectedIds.add(cand.nid);
        seenNids.add(cand.nid);
        modalDone++;
      }

      await closeOpenModal();
    } catch (_e) {
      await closeOpenModal().catch(() => {});
    }
  }

  // =========================================================================
  // PHASE 2: Gentle 2-Concurrent Same-Origin SSR Fetch Fill (Immune to Minimized Occlusion!)
  // =========================================================================
  const parseSsrNoteHtml = (html, cand, curUrl) => {
    if (!html || html.includes("安全验证") || html.includes("滑动验证")) {
      return { blocked: true, note: null };
    }
    let title = cand.previewTitle || "";
    let desc = "";
    let author = cand.author || "";
    let likes = "";
    let comments = [];

    const mState = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
    if (mState && mState[1]) {
      try {
        const safeJson = mState[1].replace(/:\s*undefined\b/g, ":null").replace(/,\s*undefined\b/g, ",null");
        const st = JSON.parse(safeJson);
        const detailMap = (st && st.note && st.note.noteDetailMap) || {};
        const entry = detailMap[cand.nid] || Object.values(detailMap)[0] || null;
        const nObj = entry && entry.note ? entry.note : null;
        if (nObj) {
          title = clean(nObj.title || title);
          desc = clean(nObj.desc || "");
          const tags = Array.isArray(nObj.tagList) ? nObj.tagList.map((t) => `#${t.name || ""}`).filter((t) => t.length > 1).join(" ") : "";
          if (tags && desc.length < 40 && !desc.includes("#")) desc = `${desc} ${tags}`.trim();
          author = clean((nObj.user && (nObj.user.nickname || nObj.user.nickName)) || author);
          likes = (nObj.interactInfo && nObj.interactInfo.likedCount) || "";
        }
        const rawComms = (entry && entry.comments && entry.comments.list) || [];
        if (Array.isArray(rawComms) && rawComms.length > 0) {
          comments = formatCommentsJson(rawComms, curUrl);
        }
      } catch (_e) { /* fall through to meta fallback */ }
    }

    if (!desc) {
      const mDesc =
        html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i);
      if (mDesc && mDesc[1]) desc = clean(mDesc[1]);
    }
    if (!title) {
      const mTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (mTitle && mTitle[1]) title = clean(mTitle[1].replace(/\s*[-—]\s*小红书.*$/, ""));
    }

    const bodyTxt = desc || title;
    if (!bodyTxt || bodyTxt.length < 8) return { blocked: false, note: null };

    const replies = [
      {
        floor_number: 1,
        floor_label: "笔记正文",
        author,
        content: bodyTxt.slice(0, 3600),
        votes: likes && String(likes) !== "0" ? `赞 ${likes}` : "",
        direct_url: curUrl,
      },
      ...comments,
    ];
    return {
      blocked: false,
      note: {
        noteId: cand.nid,
        title: title || "小红书笔记",
        author,
        url: curUrl,
        replies,
      },
    };
  };

  const remainingCands = candidates.filter((c) => !collectedIds.has(c.nid));
  let ssrBlocked = false;

  for (let i = 0; i < remainingCands.length && notes.length < limitCount && hasTime(1500) && !ssrBlocked; i += 2) {
    const batch = remainingCands.slice(i, i + 2);
    const batchOut = await Promise.all(
      batch.map(async (cand, idx) => {
        if (idx > 0) await sleep(150);
        const curUrl = `https://www.xiaohongshu.com/explore/${cand.nid}?xsec_token=${encodeURIComponent(cand.xsecToken)}&xsec_source=pc_search`;
        try {
          const ac = new AbortController();
          const tmr = setTimeout(() => ac.abort(), 4000);
          const resp = await fetch(curUrl, { credentials: "include", signal: ac.signal });
          clearTimeout(tmr);
          if (!resp.ok) return { blocked: resp.status === 461 || resp.status === 406, note: null };
          const html = await resp.text();
          return parseSsrNoteHtml(html, cand, curUrl);
        } catch (_e) {
          return { blocked: false, note: null };
        }
      })
    );
    for (const res of batchOut) {
      if (res.blocked) {
        ssrBlocked = true;
        break;
      }
      if (res.note && notes.length < limitCount) {
        notes.push(res.note);
        collectedIds.add(res.note.noteId);
        seenNids.add(res.note.noteId);
      }
    }
  }

  return { notes, warning: "" };
}

// =========================================================================
// 2. Zhihu Silent Co-Collector:
//    Layer 1: Zero-Window Pure-HTTP Direct Fetch (0 windows, 0 tabs, ~1.5s!)
//    Layer 2: Strictly-Minimized Helper Window (merges Layer 1, never discards!)
// =========================================================================

async function fetchJsonWithTimeout(url, timeoutMs = 4500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      credentials: "include",
      headers: { Accept: "application/json, text/plain, */*" },
      signal: ac.signal,
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (_e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function tryZhihuDirectApi(queries, maxResults, forumId, forumName) {
  const collectedMap = new Map();
  const queryCount = Math.min(4, maxResults > 16 ? 4 : maxResults > 10 ? 3 : 2);
  const pagesPerQuery = maxResults > 20 ? 3 : maxResults > 10 ? 2 : 1;

  for (const q of queries.slice(0, queryCount)) {
    if (collectedMap.size >= maxResults) break;
    for (let page = 0; page < pagesPerQuery; page++) {
      if (collectedMap.size >= maxResults) break;
      const offset = page * 20;
      const searchUrl = `https://www.zhihu.com/api/v4/search_v3?t=general&q=${encodeURIComponent(q)}&offset=${offset}&limit=20`;
      const data = await fetchJsonWithTimeout(searchUrl, 4800);
      if (!data || !Array.isArray(data.data) || data.data.length === 0) break;

      let pageAdded = 0;
      for (const entry of data.data) {
        const obj = entry && entry.object ? entry.object : null;
        if (!obj) continue;
        const otype = String(obj.type || "");
        let canon = "";
        let title = "";
        let floorLabel = "回答 #1";
        if (otype === "answer" && obj.question && obj.question.id) {
          canon = `https://www.zhihu.com/question/${obj.question.id}`;
          title = stripHtmlSimple(obj.question.name || "");
        } else if (otype === "article" && obj.id) {
          canon = `https://zhuanlan.zhihu.com/p/${obj.id}`;
          title = stripHtmlSimple(obj.title || "");
          floorLabel = "专栏全文";
        } else {
          continue;
        }
        if (!title || title.length < 4) continue;
        const body = stripHtmlSimple(obj.content || obj.excerpt || "");
        if (body.length < 24) continue;
        const author = (obj.author && obj.author.name) || "";
        const votes = obj.voteup_count ? `赞同 ${obj.voteup_count}` : "";

        const incomingReply = {
          floor_number: 1,
          floor_label: floorLabel,
          author,
          content: body.slice(0, 3800),
          votes,
          direct_url: canon,
        };
        if (!collectedMap.has(canon)) {
          collectedMap.set(canon, {
            forum_id: forumId,
            forum_name: forumName,
            title,
            url: canon,
            author,
            question_content: "",
            replies: [incomingReply],
          });
          pageAdded++;
        } else {
          const ex = collectedMap.get(canon);
          ex.replies = mergeRepliesDedup(ex.replies, [incomingReply], 4);
        }
      }
      if (pageAdded === 0) break;
    }
  }

  // Enrich multi-answer questions via Zhihu answers API (scale with maxResults!)
  const questionEntries = Array.from(collectedMap.values())
    .filter((t) => /\/question\/\d+/.test(t.url))
    .slice(0, Math.min(24, maxResults));
  await Promise.all(
    questionEntries.map(async (th) => {
      const m = th.url.match(/\/question\/(\d+)/);
      if (!m) return;
      const ansData = await fetchJsonWithTimeout(
        `https://www.zhihu.com/api/v4/questions/${m[1]}/answers?limit=6&sort_by=default&include=content,voteup_count,author`,
        4000
      );
      if (!ansData || !Array.isArray(ansData.data)) return;
      const rawAns = [];
      for (const a of ansData.data) {
        const txt = stripHtmlSimple(a && a.content ? a.content : "");
        if (txt.length < 25) continue;
        rawAns.push({
          author: (a.author && a.author.name) || "",
          content: txt.slice(0, 3800),
          votesNum: Number(a.voteup_count || 0),
          votes: a.voteup_count ? `赞同 ${a.voteup_count}` : "",
          direct_url: a.id ? `${th.url}/answer/${a.id}` : th.url,
        });
      }
      // Prefer substantial answers (>= 55 chars) over one-liner stubs
      rawAns.sort((a, b) => (b.content.length >= 55 ? 1 : 0) - (a.content.length >= 55 ? 1 : 0) || b.votesNum - a.votesNum || b.content.length - a.content.length);
      const extraReplies = rawAns.slice(0, 4).map((a, idx) => ({
        floor_number: idx + 1,
        floor_label: `回答 #${idx + 1}`,
        author: a.author,
        content: a.content,
        votes: a.votes,
        direct_url: a.direct_url,
      }));
      if (extraReplies.length > 0) {
        th.replies = mergeRepliesDedup(extraReplies, th.replies, 4);
      }
    })
  );

  return collectedMap;
}

async function handleSearchZhihu(payload, callerWinId) {
  const rawQueries = Array.isArray(payload.queries) ? payload.queries : [];
  const maxResults = Math.min(60, Math.max(8, Number(payload.maxResults || 16)));
  const queries = rawQueries.map((q) => String(q || "").trim()).filter(Boolean).slice(0, maxResults > 16 ? 4 : 3);
  if (!queries.length) {
    return { threads: [], note: "未提供知乎检索词" };
  }

  const forumId = payload.forumId ?? null;
  const forumName = String(payload.forumName || "知乎 · 问答与深度专栏");
  const deadline = Date.now() + (maxResults > 18 ? 48000 : 35000);

  // Layer 1: Zero-window pure-HTTP fetch first (0 windows, 0 tabs, ~1.5-3s!)
  const collectedMap = new Map();
  try {
    const directMap = await tryZhihuDirectApi(queries, maxResults, forumId, forumName);
    for (const [k, v] of directMap.entries()) {
      collectedMap.set(k, v);
    }
    // Only early-return when Layer 1 actually reached the full requested overfetch quota!
    if (collectedMap.size >= maxResults) {
      return { threads: Array.from(collectedMap.values()).slice(0, maxResults), note: "" };
    }
  } catch (_e) {
    // seamlessly supplement via Layer 2 without discarding Layer 1 hits
  }

  // Layer 2: Strictly-minimized helper window only for remaining deficit
  let lastWarning = "";
  let tabId = null;

  try {
    for (let qi = 0; qi < queries.length; qi++) {
      if (collectedMap.size >= maxResults) break;
      const remainMs = deadline - Date.now();
      if (remainMs < 4000) break;

      const q = queries[qi];
      const targetUrl = `https://www.zhihu.com/search?type=content&q=${encodeURIComponent(q)}`;

      try {
        if (tabId == null) {
          const acq = await acquireHelperTab(targetUrl, callerWinId);
          tabId = acq.tabId;
        } else {
          await navigateHelperTab(tabId, targetUrl);
        }
        await waitTabComplete(tabId, Math.min(10000, remainMs - 1500));

        const afterLoadMs = deadline - Date.now();
        if (afterLoadMs < 2500) break;

        const perQueryBudget =
          qi === queries.length - 1
            ? afterLoadMs - 600
            : Math.min(afterLoadMs - 2000, Math.max(9000, Math.floor(afterLoadMs * 0.58)));

        const remainCount = Math.max(6, maxResults - collectedMap.size + 4);
        const execRes = await chrome.scripting.executeScript({
          target: { tabId },
          func: inPageExtractZhihuCards,
          args: [remainCount, Math.max(4500, perQueryBudget)],
        });

        const out = execRes && execRes[0] && execRes[0].result ? execRes[0].result : null;
        if (out && out.warning) {
          lastWarning = out.warning;
          if (/安全验证|登录个人账号/.test(out.warning)) break;
        }
        if (out && Array.isArray(out.threads)) {
          for (const th of out.threads) {
            if (!th || !th.url) continue;
            const canon = th.url.split("?")[0].replace(/\/answer\/\d+$/, "");
            if (!collectedMap.has(canon)) {
              collectedMap.set(canon, {
                forum_id: forumId,
                forum_name: forumName,
                title: th.title || canon,
                url: canon,
                author: th.author || "",
                question_content: "",
                replies: mergeRepliesDedup(th.replies || [], [], 4),
              });
            } else {
              const ex = collectedMap.get(canon);
              ex.replies = mergeRepliesDedup(ex.replies, th.replies || [], 4);
            }
          }
        }
      } catch (err) {
        lastWarning = `本机知乎助采提示: ${err && err.message ? err.message : err}`;
      }
    }
  } finally {
    await releaseHelperTab(tabId);
  }

  // Enrich any remaining truncated zhuanlan articles via background service worker fetch
  const zhuanlanTrunc = Array.from(collectedMap.values()).filter(
    (t) =>
      t.url.includes("zhuanlan.zhihu.com/p/") &&
      t.replies.length > 0 &&
      (isTruncatedZhihuExcerpt(t.replies[0].content) || t.replies[0].content.length < 320)
  );
  if (zhuanlanTrunc.length > 0 && deadline - Date.now() > 1500) {
    await Promise.all(
      zhuanlanTrunc.slice(0, 6).map(async (th) => {
        const m = th.url.match(/zhuanlan\.zhihu\.com\/p\/(\d+)/);
        if (!m) return;
        const art = await fetchJsonWithTimeout(`https://zhuanlan.zhihu.com/api/articles/${m[1]}`, 3500);
        if (!art || !art.content) return;
        const fullTxt = stripHtmlSimple(art.content);
        if (fullTxt.length > th.replies[0].content.length) {
          th.replies[0] = {
            ...th.replies[0],
            floor_label: "专栏全文",
            author: (art.author && art.author.name) || th.replies[0].author || "",
            content: fullTxt.slice(0, 4200),
            votes: art.voteup_count ? `赞同 ${art.voteup_count}` : th.replies[0].votes || "",
          };
        }
      })
    );
  }

  const finalThreads = Array.from(collectedMap.values()).slice(0, maxResults);
  return {
    threads: finalThreads,
    note: finalThreads.length > 0 ? "" : lastWarning || "本机知乎后台助采未命中匹配问答/专栏",
  };
}

async function inPageExtractZhihuCards(limitCount, budgetMs = 14000) {
  const localDeadline = Date.now() + Math.max(4500, Number(budgetMs || 14000));
  const hasTime = (marginMs = 1000) => Date.now() + marginMs < localDeadline;
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();

  const htmlToText = (html) => {
    const tmp = document.createElement("div");
    tmp.innerHTML = String(html || "");
    return clean(tmp.innerText || tmp.textContent || "");
  };

  const waitCondition = (predicate, timeoutMs = 4500) =>
    new Promise((resolve) => {
      try {
        const hit = predicate();
        if (hit) return resolve(hit);
      } catch (_e) { /* ignore */ }
      const effectiveMs = Math.max(200, Math.min(timeoutMs, localDeadline - Date.now()));
      if (effectiveMs <= 200) return resolve(null);
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        obs.disconnect();
        clearTimeout(timer);
        resolve(val);
      };
      const obs = new MutationObserver(() => {
        try {
          const v = predicate();
          if (v) finish(v);
        } catch (_e) { /* ignore */ }
      });
      obs.observe(document.documentElement || document.body, { childList: true, subtree: true });
      const timer = setTimeout(() => finish(null), effectiveMs);
    });

  const closeModalBtn = document.querySelector(".Modal-closeButton");
  if (closeModalBtn) {
    try { closeModalBtn.click(); } catch (_e) { /* ignore */ }
  }

  const first = await waitCondition(
    () => document.querySelector(".SearchResult-Card") || document.querySelector(".List-item .ContentItem"),
    5500
  );

  if (!first) {
    const txt = (document.body && document.body.innerText) || "";
    if (location.href.includes("/unhuman") || txt.includes("安全验证") || txt.includes("人机验证")) {
      return { threads: [], warning: "知乎触发安全验证，请手动在浏览器打开知乎完成验证后再试" };
    }
    if (txt.includes("登录知乎") || location.href.includes("/signin")) {
      return { threads: [], warning: "知乎需要您在浏览器中登录个人账号后才能搜索（请点数据源页「① 去原站登录」完成知乎登录）" };
    }
    return { threads: [], warning: "知乎搜索页未渲染出结果卡片" };
  }

  const targetCards = Math.min(60, limitCount + 6);
  const maxScrolls = Math.min(10, Math.max(3, Math.ceil(targetCards / 6) + 1));
  for (let s = 0; s < maxScrolls; s++) {
    const curCount = document.querySelectorAll(".SearchResult-Card").length;
    if (curCount >= targetCards || !hasTime(3000)) break;
    window.scrollBy(0, 1900);
    await waitCondition(() => document.querySelectorAll(".SearchResult-Card").length > curCount, 1400);
  }

  const moreBtns = Array.from(document.querySelectorAll(".SearchResult-Card button.ContentItem-more")).slice(
    0,
    Math.min(30, limitCount + 4)
  );
  for (const btn of moreBtns) {
    try { btn.click(); } catch (_e) { /* ignore */ }
  }
  if (moreBtns.length > 0 && hasTime(2000)) {
    await waitCondition(
      () => document.querySelectorAll(".SearchResult-Card button.ContentItem-more").length <= Math.max(0, moreBtns.length - 4),
      1300
    );
  }

  let cards = Array.from(document.querySelectorAll(".SearchResult-Card"));
  if (cards.length === 0) {
    cards = Array.from(document.querySelectorAll(".List-item .ContentItem"));
  }

  const threads = [];
  const seenCanon = new Set();

  for (const card of cards) {
    if (threads.length >= limitCount) break;
    const titleA = card.querySelector(
      "h2.ContentItem-title a[href], a[href*='/question/'], a[href*='zhuanlan.zhihu.com/p/']"
    );
    const metaUrl = card.querySelector("meta[itemprop='url']");
    let href = (titleA && titleA.getAttribute("href")) || (metaUrl && metaUrl.getAttribute("content")) || "";
    if (href.startsWith("//")) href = "https:" + href;
    else if (href.startsWith("/")) href = "https://www.zhihu.com" + href;
    if (!href.includes("/question/") && !href.includes("zhuanlan.zhihu.com/p/")) continue;

    const title = clean((titleA && (titleA.innerText || titleA.textContent)) || "");
    if (!title || title.length < 4) continue;

    const bodyEl = card.querySelector(".RichContent-inner, .RichText.ztext, .CopyrightRichText-richText");
    let body = clean(bodyEl ? bodyEl.innerText : "");
    body = body.replace(/\s*(?:阅读全文|收起)\s*$/g, "").trim();
    if (!body || body.length < 22) continue;

    const rawUrl = href.split("?")[0];
    const canon = rawUrl.replace(/\/answer\/\d+$/, "");
    if (seenCanon.has(canon)) continue;
    seenCanon.add(canon);

    const authEl = card.querySelector(".AuthorInfo-name, .UserLink-link");
    const author = clean(authEl ? authEl.textContent : "");
    const voteEl = card.querySelector("button.VoteButton--up");
    const votes = clean(voteEl ? voteEl.textContent : "");

    threads.push({
      title,
      url: canon,
      author,
      replies: [
        {
          floor_number: 1,
          floor_label: canon.includes("zhuanlan.zhihu.com") ? "专栏全文" : "回答 #1",
          author,
          content: body.slice(0, 4000),
          votes,
          direct_url: rawUrl,
        },
      ],
    });
  }

  const qThreads = threads.filter((t) => /\/question\/\d+/.test(t.url));
  for (let i = 0; i < qThreads.length && hasTime(1500); i += 4) {
    const batch = qThreads.slice(i, i + 4);
    await Promise.all(
      batch.map(async (th) => {
        const m = th.url.match(/\/question\/(\d+)/);
        if (!m) return;
        try {
          const ac = new AbortController();
          const tmr = setTimeout(() => ac.abort(), 3200);
          const resp = await fetch(
            `/api/v4/questions/${m[1]}/answers?limit=6&sort_by=default&include=content,voteup_count,author`,
            { credentials: "include", signal: ac.signal }
          );
          clearTimeout(tmr);
          if (!resp.ok) return;
          const j = await resp.json();
          const items = Array.isArray(j && j.data) ? j.data : [];
          const rawAns = [];
          const seenSigs = new Set();
          for (const a of items) {
            const txt = htmlToText(a && a.content ? a.content : "");
            if (txt.length < 25) continue;
            const sig = txt.replace(/\s+/g, "").slice(0, 60);
            if (seenSigs.has(sig)) continue;
            seenSigs.add(sig);
            rawAns.push({
              author: (a.author && a.author.name) || "",
              content: txt.slice(0, 3800),
              votesNum: Number(a.voteup_count || 0),
              votes: a.voteup_count ? `赞同 ${a.voteup_count}` : "",
              direct_url: a.id ? `${th.url}/answer/${a.id}` : th.url,
            });
          }
          rawAns.sort((a, b) => (b.content.length >= 55 ? 1 : 0) - (a.content.length >= 55 ? 1 : 0) || b.votesNum - a.votesNum || b.content.length - a.content.length);
          if (rawAns.length > 0) {
            th.replies = rawAns.slice(0, 4).map((a, idx) => ({
              floor_number: idx + 1,
              floor_label: `回答 #${idx + 1}`,
              author: a.author,
              content: a.content,
              votes: a.votes,
              direct_url: a.direct_url,
            }));
          }
        } catch (_e) {
          // keep DOM-extracted text on error
        }
      })
    );
  }

  return { threads, warning: "" };
}


// =========================================================================
// Universal & Video Platform In-Browser Co-Collector (v2.0.0)
// Supports: Bilibili, YouTube, Douyin, Weibo, and ANY custom website!
// Runs strictly with user's own Chrome session (cookies + IP + JS engine)
// inside the minimized helper window — zero popups, zero server credential leak.
// =========================================================================

const BUILTIN_SEARCH_TEMPLATES = {
  "bilibili.com": "https://search.bilibili.com/all?keyword={query}",
  "youtube.com": "https://www.youtube.com/results?search_query={query}",
  "youtu.be": "https://www.youtube.com/results?search_query={query}",
  "douyin.com": "https://www.douyin.com/search/{query}?type=video",
  "weibo.com": "https://s.weibo.com/weibo?q={query}",
  "juejin.cn": "https://juejin.cn/search?query={query}",
  "csdn.net": "https://so.csdn.net/so/search?q={query}",
  "cnblogs.com": "https://zzk.cnblogs.com/s?w={query}",
  "v2ex.com": "https://www.v2ex.com/search?q={query}",
  "segmentfault.com": "https://segmentfault.com/search?q={query}",
  "oschina.net": "https://www.oschina.net/search?scope=all&q={query}",
  "douban.com": "https://www.douban.com/search?q={query}",
  "x.com": "https://x.com/search?q={query}&src=typed_query",
  "twitter.com": "https://x.com/search?q={query}&src=typed_query",
  "github.com": "https://github.com/search?q={query}",
};

function resolveBuiltinTemplate(host) {
  const root = extractRootDomain(host);
  return BUILTIN_SEARCH_TEMPLATES[host] || BUILTIN_SEARCH_TEMPLATES[root] || "";
}

async function fetchTextWithTimeout(url, timeoutMs = 6500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { credentials: "include", signal: ac.signal });
    if (!resp.ok) return null;
    return await resp.text();
  } catch (_e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function extractBalancedJson(text, marker) {
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const start = text.indexOf("{", idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length && i < start + 1_800_000; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch (_e) {
          return null;
        }
      }
    }
  }
  return null;
}

async function searchBilibiliInBrowser(queries, maxResults, forumId, forumName, callerWinId) {
  const collected = new Map();
  let lastNote = "";
  let commentEnriched = 0;

  // Layer 1: Direct browser-session API across up to 3 rewritten queries with balanced per-query quotas!
  const qList = queries.slice(0, 3);
  const perQueryQuota = Math.max(8, Math.ceil(maxResults / Math.max(1, qList.length)) + 4);
  let rateLimited = false;

  const fetchBiliPage = async (q, pg, quotaForCall) => {
    const api = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(q)}&page=${pg}&page_size=${Math.min(30, Math.max(15, quotaForCall + 4))}`;
    const data = await fetchJsonWithTimeout(api, 6000);
    if (data && data.code === -412) {
      rateLimited = true;
      lastNote = "B站接口短暂限流，自动切换为后台页面提取";
      return 0;
    }
    if (!data || data.code !== 0 || !data.data || !Array.isArray(data.data.result)) return 0;

    const freshItems = [];
    for (const v of data.data.result) {
      const bvid = v.bvid || "";
      if (!bvid) continue;
      const url = `https://www.bilibili.com/video/${bvid}`;
      if (collected.has(url)) continue;
      freshItems.push(v);
      if (freshItems.length >= quotaForCall) break;
    }

    await Promise.all(
      freshItems.map(async (v) => {
        const bvid = v.bvid || "";
        const aid = v.aid || v.id || "";
        const url = `https://www.bilibili.com/video/${bvid}`;
        const title = stripHtmlSimple(v.title || bvid);
        const desc = stripHtmlSimple(v.description || "");
        const author = String(v.author || "");
        const metaParts = [
          author ? `UP主：${author}` : "",
          v.duration ? `时长：${v.duration}` : "",
          v.play ? `播放：${v.play}` : "",
          v.tag ? `标签：${v.tag}` : "",
        ].filter(Boolean);

        const replies = [
          {
            floor_number: 1,
            floor_label: "视频简介与信息",
            author,
            content: `${metaParts.join(" | ")}\n${desc || title}`.slice(0, 2200),
            votes: v.favorites ? `收藏 ${v.favorites}` : "",
            direct_url: url,
          },
        ];

        const shouldFetchComments = aid && commentEnriched < 12;
        if (shouldFetchComments) {
          commentEnriched++;
          const repData = await fetchJsonWithTimeout(
            `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=3&ps=5`,
            3500
          );
          const repItems =
            repData && repData.code === 0 && repData.data && Array.isArray(repData.data.replies)
              ? repData.data.replies
              : [];
          for (const r of repItems.slice(0, 4)) {
            const msg = stripHtmlSimple((r.content && r.content.message) || "");
            if (msg.length < 10) continue;
            replies.push({
              floor_number: replies.length + 1,
              floor_label: `热评 #${replies.length}`,
              author: (r.member && r.member.uname) || "",
              content: msg.slice(0, 1200),
              votes: r.like ? `赞 ${r.like}` : "",
              direct_url: url,
            });
          }
        }

        collected.set(url, {
          forum_id: forumId,
          forum_name: forumName,
          title,
          url,
          author,
          question_content: desc.slice(0, 1000),
          replies,
        });
      })
    );
    return freshItems.length;
  };

  // Pass 1: Page 1 across ALL rewritten queries (ensures Q2 & Q3 always contribute!)
  for (const q of qList) {
    if (rateLimited || collected.size >= maxResults + 6) break;
    await fetchBiliPage(q, 1, perQueryQuota);
  }
  // Pass 2: Page 2 backfill if still below target pool
  if (!rateLimited && collected.size < maxResults) {
    for (const q of qList.slice(0, 2)) {
      if (rateLimited || collected.size >= maxResults) break;
      await fetchBiliPage(q, 2, Math.max(8, maxResults - collected.size + 4));
    }
  }

  // Layer 2: Minimized helper tab fallback on search.bilibili.com (when API was rate-limited or yielded too few)
  if (collected.size < Math.min(6, maxResults)) {
    let tabId = null;
    try {
      const searchUrl = `https://search.bilibili.com/all?keyword=${encodeURIComponent(qList[0])}`;
      const acquired = await acquireHelperTab(searchUrl, callerWinId);
      tabId = acquired.tabId;
      await waitTabComplete(tabId, 11000);
      await new Promise((r) => setTimeout(r, 1400));
      const execRes = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (limit) => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          for (let s = 0; s < 3; s++) {
            window.scrollBy(0, 1600);
            await sleep(450);
          }
          window.scrollTo(0, 0);
          const out = [];
          const seen = new Set();
          const links = Array.from(document.querySelectorAll("a[href*='/video/BV']"));
          for (const a of links) {
            const href = a.href || "";
            const m = href.match(/\/video\/(BV[0-9A-Za-z]+)/);
            if (!m) continue;
            const url = `https://www.bilibili.com/video/${m[1]}`;
            if (seen.has(url)) continue;
            const card = a.closest(".bili-video-card, .video-list-item, .bili-video-card__wrap") || a.parentElement;
            const titleEl = card ? card.querySelector("h3, .bili-video-card__info--tit, [title]") : null;
            const title = ((titleEl && (titleEl.getAttribute("title") || titleEl.textContent)) || a.textContent || "").replace(/\s+/g, " ").trim();
            if (!title || title.length < 4) continue;
            const authEl = card ? card.querySelector(".bili-video-card__info--author") : null;
            const author = (authEl ? authEl.textContent : "").replace(/\s+/g, " ").trim();
            const metaText = (card ? card.textContent : "").replace(/\s+/g, " ").trim().slice(0, 500);
            seen.add(url);
            out.push({ url, title, author, metaText });
            if (out.length >= limit) break;
          }
          return out;
        },
        args: [maxResults],
      });
      const rows = (execRes && execRes[0] && execRes[0].result) || [];
      for (const row of rows) {
        if (collected.has(row.url)) continue;
        collected.set(row.url, {
          forum_id: forumId,
          forum_name: forumName,
          title: row.title,
          url: row.url,
          author: row.author || "",
          question_content: "",
          replies: [
            {
              floor_number: 1,
              floor_label: "视频检索结果",
              author: row.author || "",
              content: row.metaText || row.title,
              votes: "",
              direct_url: row.url,
            },
          ],
        });
      }
    } catch (_e) {
      // ignore fallback error
    } finally {
      if (tabId !== null) await releaseHelperTab(tabId);
    }
  }

  const threads = Array.from(collected.values()).slice(0, maxResults);
  return {
    threads,
    note: threads.length ? "" : lastNote || "B站暂未命中匹配视频",
  };
}

async function searchYouTubeInBrowser(queries, maxResults, forumId, forumName) {
  const collected = new Map();
  const qList = queries.slice(0, 3);
  const perQueryQuota = Math.max(8, Math.ceil(maxResults / Math.max(1, qList.length)) + 3);
  let watchEnriched = 0;

  for (const q of qList) {
    if (collected.size >= maxResults + 4) break;
    const html = await fetchTextWithTimeout(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
      7500
    );
    if (!html) continue;
    const initData = extractBalancedJson(html, "var ytInitialData =") || extractBalancedJson(html, "ytInitialData =");
    if (!initData) continue;

    const videos = [];
    const walk = (node) => {
      if (!node || typeof node !== "object" || videos.length >= perQueryQuota + 6) return;
      if (node.videoRenderer && node.videoRenderer.videoId) {
        const vr = node.videoRenderer;
        const vid = String(vr.videoId);
        const title = ((vr.title && vr.title.runs) || []).map((r) => r.text || "").join("").trim();
        const author = ((vr.ownerText && vr.ownerText.runs) || []).map((r) => r.text || "").join("").trim();
        const snippet = ((vr.detailedMetadataSnippets && vr.detailedMetadataSnippets[0] && vr.detailedMetadataSnippets[0].snippetText && vr.detailedMetadataSnippets[0].snippetText.runs) || [])
          .map((r) => r.text || "")
          .join("")
          .trim();
        const views = (vr.viewCountText && vr.viewCountText.simpleText) || "";
        const length = (vr.lengthText && vr.lengthText.simpleText) || "";
        if (title) videos.push({ vid, title, author, snippet, views, length });
        return;
      }
      if (Array.isArray(node)) {
        for (const el of node) walk(el);
      } else {
        for (const val of Object.values(node)) {
          if (val && typeof val === "object") walk(val);
        }
      }
    };
    walk(initData);

    const freshVideos = videos.filter((v) => !collected.has(`https://www.youtube.com/watch?v=${v.vid}`)).slice(0, perQueryQuota);
    await Promise.all(
      freshVideos.map(async (v) => {
        const url = `https://www.youtube.com/watch?v=${v.vid}`;
        let fullDesc = v.snippet || "";
        let transcript = "";
        if (watchEnriched < 8) {
          watchEnriched++;
          try {
            const wHtml = await fetchTextWithTimeout(url, 6000);
            if (wHtml) {
              const pr = extractBalancedJson(wHtml, "var ytInitialPlayerResponse =") || extractBalancedJson(wHtml, "ytInitialPlayerResponse =");
              if (pr && pr.videoDetails && pr.videoDetails.shortDescription) {
                fullDesc = String(pr.videoDetails.shortDescription).trim();
              }
              const tracks = pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer && pr.captions.playerCaptionsTracklistRenderer.captionTracks;
              if (Array.isArray(tracks) && tracks.length > 0) {
                const preferred =
                  tracks.find((t) => /^zh/i.test(t.languageCode || "")) ||
                  tracks.find((t) => /^en/i.test(t.languageCode || "")) ||
                  tracks[0];
                if (preferred && preferred.baseUrl) {
                  const capXml = await fetchTextWithTimeout(preferred.baseUrl, 4500);
                  if (capXml) {
                    transcript = stripHtmlSimple(capXml).slice(0, 2200);
                  }
                }
              }
            }
          } catch (_e) {
            // keep search metadata on error
          }
        }

        const metaLine = [v.author ? `频道：${v.author}` : "", v.length ? `时长：${v.length}` : "", v.views].filter(Boolean).join(" | ");
        const replies = [
          {
            floor_number: 1,
            floor_label: "视频简介",
            author: v.author,
            content: `${metaLine}\n${fullDesc || v.title}`.slice(0, 2200),
            votes: v.views,
            direct_url: url,
          },
        ];
        if (transcript && transcript.length >= 40) {
          replies.push({
            floor_number: 2,
            floor_label: "视频字幕文本",
            author: v.author,
            content: transcript,
            votes: "",
            direct_url: url,
          });
        }
        collected.set(url, {
          forum_id: forumId,
          forum_name: forumName,
          title: v.title,
          url,
          author: v.author,
          question_content: fullDesc.slice(0, 800),
          replies,
        });
      })
    );
  }
  const threads = Array.from(collected.values()).slice(0, maxResults);
  return {
    threads,
    note: threads.length ? "" : "YouTube 暂未命中匹配视频（请确认本机网络可正常访问 YouTube）",
  };
}

async function searchGenericSiteInBrowser(payload, callerWinId) {
  const baseUrl = String(payload.baseUrl || "").trim();
  const searchTpl = String(payload.searchUrlTemplate || "").trim();
  const queries = (Array.isArray(payload.queries) ? payload.queries : []).map((q) => String(q || "").trim()).filter(Boolean);
  const maxResults = Math.min(60, Math.max(4, Number(payload.maxResults || 12)));
  const forumId = payload.forumId ?? null;
  const forumName = String(payload.forumName || "自定义来源");

  if (!baseUrl || !queries.length) {
    return { threads: [], note: "未提供有效的目标来源地址或检索词" };
  }

  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch (_e) {
    return { threads: [], note: "目标来源网址格式无效" };
  }

  const host = parsedBase.hostname.toLowerCase();
  const rootDomain = extractRootDomain(host);
  const effectiveTpl =
    (searchTpl && searchTpl.includes("{query}") ? searchTpl : "") ||
    resolveBuiltinTemplate(host) ||
    `${parsedBase.origin}/search?q={query}`;

  const collected = [];
  const collectedUrls = new Set();
  let warning = "";
  let tabId = null;

  try {
    const queryList = queries.slice(0, 3);
    const perQueryLimit = Math.max(8, Math.ceil(maxResults / Math.max(1, queryList.length)) + 4);
    const itemsMap = new Map();

    for (let qi = 0; qi < queryList.length; qi++) {
      if (itemsMap.size >= maxResults + 4) break;
      const searchUrl = effectiveTpl.replace(/\{query\}/g, encodeURIComponent(queryList[qi]));
      if (tabId === null) {
        const acquired = await acquireHelperTab(searchUrl, callerWinId);
        tabId = acquired.tabId;
      } else {
        await navigateHelperTab(tabId, searchUrl);
      }
      await waitTabComplete(tabId, 11500);
      await new Promise((r) => setTimeout(r, 1400));

      const scanRes = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (targetRoot, limit, isDouyin) => {
          const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const bodyTxt = clean(document.body ? document.body.innerText : "");
          if (
            /安全验证|人机验证|滑动验证|captcha|verify you are human/i.test(bodyTxt.slice(0, 600)) &&
            bodyTxt.length < 1200
          ) {
            return { items: [], warning: "目标站点触发了人机/安全验证，请手动在浏览器打开该站点完成验证后重试" };
          }

          // Dynamic scroll so infinite-scroll sites (Douyin, Weibo, Juejin, CSDN, X, etc.) load enough cards
          const scrollSteps = Math.min(6, Math.max(2, Math.ceil(limit / 6)));
          for (let s = 0; s < scrollSteps; s++) {
            window.scrollBy(0, 1800);
            await sleep(550);
          }
          window.scrollTo(0, 0);

          const out = [];
          const seen = new Set();

          if (isDouyin) {
            const cards = Array.from(document.querySelectorAll("li, [data-e2e='search-card-video'], [class*='search-result-card']"));
            for (const card of cards) {
              const a = card.querySelector("a[href*='/video/'], a[href*='modal_id=']");
              if (!a) continue;
              const href = a.href || "";
              if (!href || seen.has(href)) continue;
              const txt = clean(card.innerText || a.textContent || "");
              if (txt.length < 8) continue;
              seen.add(href);
              out.push({
                url: href,
                title: txt.slice(0, 90),
                snippet: txt.slice(0, 900),
              });
              if (out.length >= limit) break;
            }
            if (out.length > 0) return { items: out, warning: "" };
          }

          const anchors = Array.from(document.querySelectorAll("main a[href], article a[href], [role='main'] a[href], a[href]"));
          for (const a of anchors) {
            const href = a.href || "";
            if (!href || !href.startsWith("http") || seen.has(href)) continue;
            if (href === location.href || href.includes("#")) continue;
            let h = "";
            try {
              h = new URL(href).hostname.toLowerCase();
            } catch (_e) {
              continue;
            }
            if (!h.endsWith(targetRoot)) continue;
            if (/\/(login|signin|signup|register|logout|about|terms|privacy|help|settings|tag\/|search\?)/i.test(href)) continue;

            const title = clean(a.getAttribute("title") || a.innerText || a.textContent || "");
            if (title.length < 8 || title.length > 220) continue;

            const container = a.closest("article, li, [class*='item'], [class*='card'], [class*='result'], [class*='post'], [class*='topic'], div");
            const snippet = clean(container ? container.innerText : title).slice(0, 1200);
            seen.add(href);
            out.push({ url: href, title, snippet });
            if (out.length >= limit + 4) break;
          }

          return { items: out, warning: "" };
        },
        args: [rootDomain, perQueryLimit, rootDomain === "douyin.com"],
      });

      const scanData = (scanRes && scanRes[0] && scanRes[0].result) || { items: [], warning: "" };
      if (scanData.warning) {
        warning = scanData.warning;
        if (/安全验证|人机验证/.test(warning)) break;
      }
      let addedThisQuery = 0;
      for (const it of Array.isArray(scanData.items) ? scanData.items : []) {
        if (it && it.url && !itemsMap.has(it.url)) {
          itemsMap.set(it.url, it);
          addedThisQuery++;
          if (addedThisQuery >= perQueryLimit) break;
        }
      }
    }

    const items = Array.from(itemsMap.values()).slice(0, maxResults);

    // For top 4 non-Douyin items whose snippet is short, visit inside the SAME minimized helper tab to extract clean article text!
    const enrichQuota = rootDomain === "douyin.com" ? 0 : Math.min(4, items.length);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (collectedUrls.has(it.url)) continue;
      collectedUrls.add(it.url);
      let content = it.snippet || it.title;
      let floorLabel = "页面摘录";
      if (i < enrichQuota && content.length < 450) {
        try {
          await navigateHelperTab(tabId, it.url);
          await waitTabComplete(tabId, 7000);
          await new Promise((r) => setTimeout(r, 700));
          const pageRes = await chrome.scripting.executeScript({
            target: { tabId },
            func: () => {
              const target = document.querySelector("article, main, [role='main'], .post-content, .article-content, .markdown-body") || document.body;
              const txt = String(target ? target.innerText : "").replace(/\s+/g, " ").trim();
              const h1 = document.querySelector("h1");
              return {
                title: h1 ? String(h1.innerText || "").replace(/\s+/g, " ").trim() : "",
                body: txt.slice(0, 3200),
              };
            },
          });
          const pr = pageRes && pageRes[0] && pageRes[0].result;
          if (pr && pr.body && pr.body.length > content.length) {
            content = pr.body;
            floorLabel = "页面全文";
          }
          if (pr && pr.title && pr.title.length >= 4 && pr.title.length <= 160) {
            it.title = pr.title;
          }
        } catch (_e) {
          // keep snippet
        }
      }
      if (content.length >= 16) {
        collected.push({
          forum_id: forumId,
          forum_name: forumName,
          title: it.title,
          url: it.url,
          author: "",
          question_content: "",
          replies: [
            {
              floor_number: 1,
              floor_label: floorLabel,
              author: "",
              content: content.slice(0, 3200),
              votes: "",
              direct_url: it.url,
            },
          ],
        });
      }
    }
  } catch (err) {
    warning = warning || `本机伴侣助采异常：${String(err && err.message ? err.message : err)}`;
  } finally {
    if (tabId !== null) await releaseHelperTab(tabId);
  }

  return {
    threads: collected,
    note: collected.length ? "" : warning || `伴侣已在 ${host} 尝试站内检索，但未提取到匹配内容`,
  };
}

async function handleSearchGeneric(payload, callerWinId) {
  const baseUrl = String(payload.baseUrl || "").toLowerCase();
  const rawQueries = Array.isArray(payload.queries) ? payload.queries : [];
  const queries = rawQueries.map((q) => String(q || "").trim()).filter(Boolean);
  const maxResults = Math.min(60, Math.max(4, Number(payload.maxResults || 12)));
  const forumId = payload.forumId ?? null;
  const forumName = String(payload.forumName || "自定义来源");

  if (!queries.length) return { threads: [], note: "未提供检索词" };

  if (baseUrl.includes("bilibili.com")) {
    return searchBilibiliInBrowser(queries, maxResults, forumId, forumName, callerWinId);
  }
  if (baseUrl.includes("youtube.com") || baseUrl.includes("youtu.be")) {
    return searchYouTubeInBrowser(queries, maxResults, forumId, forumName);
  }
  return searchGenericSiteInBrowser(payload, callerWinId);
}
