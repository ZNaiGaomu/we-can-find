// we-can-find · Local-First Multi-User Stateless Edition (v4.0)

const AUTH_TOKEN_KEY = "ecg_auth_token";
const IS_CLOUD_HOST = !["127.0.0.1", "localhost"].includes(window.location.hostname);
const FALLBACK_WEB_APP_VERSION = "5.36";

function getLocalWebAppVersion() {
  try {
    const meta = document.querySelector && document.querySelector('meta[name="wcf-web-version"]');
    const v = meta && typeof meta.getAttribute === "function" ? String(meta.getAttribute("content") || "").trim() : "";
    if (v) return v;
  } catch (_e) {}
  return FALLBACK_WEB_APP_VERSION;
}

function isMobileOrAndroidClient() {
  try {
    if (window.CompanionBridge && typeof window.CompanionBridge.isAndroidApp === "function" && window.CompanionBridge.isAndroidApp()) {
      return true;
    }
    return Number(window.innerWidth || 0) > 0 && Number(window.innerWidth) <= 768;
  } catch (_e) {
    return false;
  }
}

// Clean cache-busting ?_r= query parameter after hard reload & mark Android App root class
try {
  if (window.CompanionBridge && typeof window.CompanionBridge.isAndroidApp === "function" && window.CompanionBridge.isAndroidApp()) {
    document.documentElement && document.documentElement.classList && document.documentElement.classList.add("is-android-app");
  }
  const bootUrl = new URL(window.location.href);
  if (bootUrl.searchParams.has("_r")) {
    bootUrl.searchParams.delete("_r");
    const qs = bootUrl.searchParams.toString();
    const cleanPath = bootUrl.pathname + (qs ? `?${qs}` : "") + bootUrl.hash;
    if (window.history && typeof window.history.replaceState === "function") {
      window.history.replaceState(null, "", cleanPath);
    }
  }
} catch (_e) {}

const state = {
  // Multi-user auth & local vault state
  authToken: localStorage.getItem(AUTH_TOKEN_KEY) || "",
  user: null, // { id, username }
  authSessions: {}, // decrypted platform cookies in memory only: { xiaohongshu: { cookieHeader, cookiesCount, syncedAt }, ... }
  companionInstalled: false,
  companionVersion: "",

  forums: [],
  loggedInDomains: [],
  noteCategories: [],
  selectedForumIds: new Set(),
  modelProfiles: [],
  collabMode: false,

  // Active Multi-turn Research Session (Never overwrites previous turns!)
  currentQaId: null,
  turns: [], // [{ question, markdown, attachments }]
  activeCitations: [],
  sourceReceipts: [], // [{ forum_id, forum_name, count, target, note, pending }]
  sourceFilterKey: "all",

  // Pending Attachments (Unlimited count & size)
  mainAttachments: [],
  followupAttachments: [],

  historyItems: [],
  notesList: [],
  notesFilterCat: "",
  currentOpenNote: null,
  pendingNotePayload: null,
  loginPollTimer: null,

  // Linked Note Workbench Context (Mode B & Mode C)
  qaSearchBusy: false,
  activeTask: null, // Isolated live/recently-completed background search task
  viewingTaskId: null, // taskId currently mounted in QA workbench (null when viewing history/note/home)
  activeLinkedNoteId: null,
  activeLinkedNoteTitle: "",
  linkedNoteSyncedTurnCount: 0,
  activeJointNoteTitles: [],
  selectedNoteIds: new Set(),

  // In-Note Reader Embedded Follow-Up State (Mode A)
  nrFollowupTurns: [],
  nrFollowupAttachments: [],
  nrWorkingCitations: [],
  nrFollowupBusy: false,
  nrFollowupAbortController: null,
  nrFollowupSessionToken: 0,
};

function stripInlineHighlightTags(str) {
  return String(str || "").replace(/<\/?(?:em|strong|b|i|span|mark|font)\b[^>]*>/gi, "");
}

function sanitizeCitationsForStorage(cites) {
  return (cites || []).map((c, i) => {
    const copy = {
      ...c,
      index: Number(c.index || i + 1),
      thread_title: stripInlineHighlightTags(c.thread_title),
      reply_author: stripInlineHighlightTags(c.reply_author),
    };
    delete copy._isNewInTurn;
    return copy;
  });
}

function looksLikeTruncatedTail(md) {
  const s = String(md || "").trimEnd();
  if (s.length < 40) return false;
  const lines = s.split(/\r?\n/);
  const lastNonEmpty = [...lines].reverse().find((l) => l.trim().length > 0) || "";
  const trimmed = lastNonEmpty.trim();
  const fences = (s.match(/^\s*```/gm) || []).length;
  if (fences % 2 === 1) return true;
  if (trimmed.startsWith("|") && !trimmed.endsWith("|")) return true;
  if (/^\|[\s:\-|]+\|$/.test(trimmed) && trimmed.includes("---")) return true;
  if (/^#{2,6}\s+/.test(trimmed)) return true;
  if (/[，,、；;：（(\[「“《【]$/.test(trimmed)) return true;
  return false;
}

function abortNrFollowupStream() {
  state.nrFollowupSessionToken += 1;
  if (state.nrFollowupAbortController) {
    try { state.nrFollowupAbortController.abort(); } catch (_e) {}
    state.nrFollowupAbortController = null;
  }
  state.nrFollowupBusy = false;
  const sendBtn = document.getElementById("btn-nr-followup-send");
  if (sendBtn) sendBtn.disabled = false;
  const stopBtn = document.getElementById("btn-nr-followup-stop");
  if (stopBtn) stopBtn.classList.add("hidden");
  if (window.CompanionBridge && window.CompanionBridge.setKeepAlive && !(state.activeTask && state.activeTask.status === "running")) {
    window.CompanionBridge.setKeepAlive(false, "");
  }
}

function showToast(msg, isErr = false) {
  const wrap = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${isErr ? "err" : ""}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function apiFetch(path, options = {}) {
  const hdrs = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.authToken && !hdrs.Authorization) {
    hdrs.Authorization = `Bearer ${state.authToken}`;
  }
  const maxRetries = options.noRetry ? 0 : 2;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(path, {
      ...options,
      headers: hdrs,
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const err = new Error(data.detail || data.error || `请求异常 (${res.status})`);
    err.status = res.status;
    lastErr = err;
    if ([502, 503, 504].includes(res.status) && attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
      continue;
    }
    throw err;
  }
  throw lastErr || new Error("网络请求异常");
}

function bytesToBase64Chunked(uint8) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < uint8.length; i += chunk) {
    bin += String.fromCharCode.apply(null, uint8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function downloadBinaryFile(filename, uint8Bytes, mime = "application/octet-stream", share = false) {
  if (typeof window !== "undefined" && window.AndroidFiles && typeof window.AndroidFiles.saveBase64File === "function") {
    try {
      const b64 = bytesToBase64Chunked(uint8Bytes instanceof Uint8Array ? uint8Bytes : new Uint8Array(uint8Bytes));
      window.AndroidFiles.saveBase64File(filename, mime, b64, Boolean(share));
      return;
    } catch (_e) {
      // fallback to standard browser download
    }
  }
  const blob = new Blob([uint8Bytes], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

function downloadFile(filename, content, mime = "text/markdown;charset=utf-8") {
  if (typeof window !== "undefined" && window.AndroidFiles && typeof window.AndroidFiles.saveBase64File === "function") {
    const bytes = new TextEncoder().encode(String(content ?? ""));
    downloadBinaryFile(filename, bytes, mime, true);
    return;
  }
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

function buildPdfDateTag() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function formatPdfTimestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function setPdfProgressUi(show, text = "正在生成 PDF...") {
  const pill = document.getElementById("pdf-progress-pill");
  const lbl = document.getElementById("pdf-progress-text");
  if (lbl && text) lbl.textContent = text;
  if (pill) pill.classList.toggle("hidden", !show);
}

async function runPdfExport(filename, doc, opts = {}) {
  const engine = typeof window !== "undefined" ? window.WcfPdfExport : null;
  if (!engine || typeof engine.exportPdfFile !== "function") {
    showToast("PDF 导出模块未加载，请点击顶部 ↻ 刷新后重试", true);
    return { ok: false, missing: true };
  }
  const isAndroidBridge = Boolean(
    typeof window !== "undefined" && window.AndroidFiles && typeof window.AndroidFiles.saveBase64File === "function"
  );
  try {
    return await engine.exportPdfFile(filename, doc, {
      isAndroid: isAndroidBridge,
      disablePrintFallback: isAndroidBridge,
      ...opts,
      onToast: showToast,
      onStart: () => setPdfProgressUi(true, "正在排版计算 PDF 页数..."),
      onProgress: (cur, total) => setPdfProgressUi(true, `正在渲染 PDF · 第 ${cur} / ${total} 页...`),
      onDownload: (safeName, bytes) => downloadBinaryFile(safeName, bytes, "application/pdf", true),
      onDone: (safeName, res) => {
        setPdfProgressUi(false);
        const kb = Math.max(1, Math.round((res.byteLength || 0) / 1024));
        const sizeStr = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
        showToast(
          res.hitSizeLimit
            ? `✓ 已导出 PDF（${res.pageCount} 页 · ${sizeStr}，已触发防内存溢出安全上限，建议分批勾选导出）`
            : res.hitPageLimit
            ? `✓ 已导出 PDF（${res.pageCount} 页 · ${sizeStr}，已达单份页数上限，超长内容建议分批勾选导出）`
            : `✓ 已导出高清 PDF（${res.pageCount} 页 · ${sizeStr}）：${safeName}`
        );
      },
      onError: (err) => {
        setPdfProgressUi(false);
        showToast(`导出 PDF 失败：${(err && err.message) || "未知错误"}`, true);
      },
    });
  } catch (_err) {
    setPdfProgressUi(false);
    return { ok: false };
  } finally {
    setPdfProgressUi(false);
  }
}

function buildThreadRepliesMarkdown(thread) {
  const reps = Array.isArray(thread && thread.replies) ? thread.replies : [];
  if (reps.length > 0) {
    return reps
      .map((r) => {
        const lbl = stripInlineHighlightTags(r.floor_label || "内容").trim() || "内容";
        const auth = stripInlineHighlightTags(r.author || "").trim();
        const votes = r.votes ? ` (${r.votes})` : "";
        return `### ${lbl}${auth ? " @" + auth : ""}${votes}\n\n${r.content || ""}`;
      })
      .join("\n\n");
  }
  return String((thread && thread.question_content) || "").trim() || "（暂无正文记录）";
}

function measureElementCeilHeight(el, fallback = 0) {
  if (!el) return fallback;
  const rectH =
    typeof el.getBoundingClientRect === "function" ? Number(el.getBoundingClientRect().height || 0) : 0;
  const raw = rectH > 0 ? Math.max(rectH, Number(el.offsetHeight || 0)) : Number(el.offsetHeight || 0);
  return raw > 0 ? Math.ceil(raw) : fallback;
}

function getListStickyThresholdTop() {
  const tb = document.querySelector(".topbar");
  const tbH = measureElementCeilHeight(tb, 54);
  const bar = document.getElementById("active-task-banner");
  const bH = bar && !bar.classList.contains("hidden") ? measureElementCeilHeight(bar, 38) : 0;
  return tbH + bH + 2;
}

function updateStickyFilterBadges() {
  const libBtn = document.getElementById("btn-lib-mob-filters");
  const libBar = document.getElementById("lib-sticky-bar");
  if (libBtn) {
    let cnt = 0;
    if (typeof libraryBatchState !== "undefined") {
      if (libraryBatchState.sourceFilter) cnt++;
      if (libraryBatchState.sortBy && libraryBatchState.sortBy !== "newest") cnt++;
      if (libraryBatchState.selectedIds && libraryBatchState.selectedIds.size > 0) cnt++;
    }
    if (document.getElementById("chk-starred-only")?.checked) cnt++;
    const expanded = Boolean(libBar && libBar.classList.contains("mob-expanded"));
    const arrow = expanded ? "▴" : "▾";
    libBtn.textContent = cnt > 0 ? `筛选(${cnt}) ${arrow}` : `筛选 ${arrow}`;
    libBtn.classList.toggle("has-active", cnt > 0);
    if (typeof libBtn.setAttribute === "function") libBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
  }
  const notesBtn = document.getElementById("btn-notes-mob-filters");
  const notesBar = document.getElementById("notes-sticky-bar");
  if (notesBtn) {
    let cnt = 0;
    if (typeof state !== "undefined") {
      if (state.notesFilterCat) cnt++;
      if (state.selectedNoteIds && state.selectedNoteIds.size > 0) cnt++;
    }
    const expanded = Boolean(notesBar && notesBar.classList.contains("mob-expanded"));
    const arrow = expanded ? "▴" : "▾";
    notesBtn.textContent = cnt > 0 ? `筛选(${cnt}) ${arrow}` : `筛选 ${arrow}`;
    notesBtn.classList.toggle("has-active", cnt > 0);
    if (typeof notesBtn.setAttribute === "function") notesBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
  }
}

const LIST_STICKY_PAIRS = [
  {
    tabId: "tab-library",
    sentinelId: "lib-sticky-sentinel",
    extraSentinelId: "lib-extra-sentinel",
    barId: "lib-sticky-bar",
    slotId: "lib-sticky-extra-slot",
    extraId: "lib-sticky-extra",
    toggleId: "btn-lib-mob-filters",
    cssVar: "--lib-search-h",
  },
  {
    tabId: "tab-notes",
    sentinelId: "notes-sticky-sentinel",
    extraSentinelId: "notes-extra-sentinel",
    barId: "notes-sticky-bar",
    slotId: "notes-sticky-extra-slot",
    extraId: "notes-sticky-extra",
    toggleId: "btn-notes-mob-filters",
    cssVar: "--notes-search-h",
  },
];

function setMobileFilterSheetOpen(pair, open) {
  const bar = document.getElementById(pair.barId);
  const slot = document.getElementById(pair.slotId);
  const extra = document.getElementById(pair.extraId);
  const btn = document.getElementById(pair.toggleId);
  if (!bar) return false;
  const want = Boolean(open);
  if (want) {
    if (slot && extra && !extra.classList.contains("mob-sheet-open")) {
      const h = measureElementCeilHeight(extra, 0);
      if (h > 0 && slot.style) slot.style.height = `${h}px`;
    }
    if (document.documentElement && document.documentElement.style) {
      const barRect = typeof bar.getBoundingClientRect === "function" ? bar.getBoundingClientRect() : null;
      const bottomPx =
        barRect && Number(barRect.bottom) > 0
          ? Math.ceil(barRect.bottom)
          : getListStickyThresholdTop() + measureElementCeilHeight(bar, 49);
      document.documentElement.style.setProperty("--sticky-bar-bottom", `${bottomPx}px`);
    }
    bar.classList.add("mob-expanded");
    if (extra) extra.classList.add("mob-sheet-open");
  } else {
    bar.classList.remove("mob-expanded");
    if (extra) extra.classList.remove("mob-sheet-open");
    if (slot && slot.style) slot.style.height = "";
  }
  if (btn && typeof btn.setAttribute === "function") {
    btn.setAttribute("aria-expanded", want ? "true" : "false");
  }
  return want;
}

function closeAllMobileFilterSheets() {
  let closed = false;
  for (const p of LIST_STICKY_PAIRS) {
    const bar = document.getElementById(p.barId);
    const extra = document.getElementById(p.extraId);
    if ((bar && bar.classList.contains("mob-expanded")) || (extra && extra.classList.contains("mob-sheet-open"))) {
      setMobileFilterSheetOpen(p, false);
      closed = true;
    }
  }
  if (closed) updateStickyFilterBadges();
  return closed;
}

function updateListStickyBars() {
  const threshold = getListStickyThresholdTop();
  const HYSTERESIS_PX = 16;
  const isMobWidth = typeof window !== "undefined" ? window.innerWidth <= 768 : false;
  let badgeDirty = false;
  for (const p of LIST_STICKY_PAIRS) {
    const tabEl = document.getElementById(p.tabId);
    const sentinel = document.getElementById(p.sentinelId);
    const extraSentinel = document.getElementById(p.extraSentinelId);
    const bar = document.getElementById(p.barId);
    const slot = document.getElementById(p.slotId);
    const extra = document.getElementById(p.extraId);
    if (!bar) continue;

    const active = Boolean(tabEl && tabEl.classList.contains("active"));
    const barH = active ? measureElementCeilHeight(bar, 49) : 0;
    if (active && barH > 0 && document.documentElement && document.documentElement.style) {
      document.documentElement.style.setProperty(p.cssVar, `${barH}px`);
    }

    const hadStuck = bar.classList.contains("is-stuck");
    let stuck = false;
    if (active && sentinel && typeof sentinel.getBoundingClientRect === "function") {
      const top = sentinel.getBoundingClientRect().top;
      stuck = hadStuck ? top <= threshold + HYSTERESIS_PX : top <= threshold;
    }
    if (stuck !== hadStuck) {
      bar.classList.toggle("is-stuck", stuck);
    }
    if (slot) {
      slot.classList.toggle("is-stuck", stuck && !isMobWidth);
    }

    const hadExtraScrolled = bar.classList.contains("extra-scrolled");
    let extraScrolled = false;
    if (active && stuck && isMobWidth && extraSentinel && typeof extraSentinel.getBoundingClientRect === "function") {
      const eTop = extraSentinel.getBoundingClientRect().top;
      const eThresh = threshold + (barH || 49);
      extraScrolled = hadExtraScrolled ? eTop <= eThresh + HYSTERESIS_PX : eTop <= eThresh;
    }
    if (extraScrolled !== hadExtraScrolled) {
      bar.classList.toggle("extra-scrolled", extraScrolled);
    }

    const isOpen = bar.classList.contains("mob-expanded") || Boolean(extra && extra.classList.contains("mob-sheet-open"));
    if (isOpen && (!active || !stuck || (!isMobWidth && extra && extra.classList.contains("mob-sheet-open")) || (isMobWidth && !extraScrolled && extra && extra.classList.contains("mob-sheet-open") && hadExtraScrolled))) {
      setMobileFilterSheetOpen(p, false);
      badgeDirty = true;
    } else if (isOpen && document.documentElement && document.documentElement.style) {
      const barRect = typeof bar.getBoundingClientRect === "function" ? bar.getBoundingClientRect() : null;
      if (barRect && Number(barRect.bottom) > 0) {
        document.documentElement.style.setProperty("--sticky-bar-bottom", `${Math.ceil(barRect.bottom)}px`);
      }
    }
  }
  if (badgeDirty) updateStickyFilterBadges();
}

let _listStickyRaf = 0;
function scheduleListStickyUpdate() {
  if (_listStickyRaf) return;
  if (typeof requestAnimationFrame === "function") {
    _listStickyRaf = requestAnimationFrame(() => {
      _listStickyRaf = 0;
      updateListStickyBars();
    });
  } else {
    updateListStickyBars();
  }
}

window.__WCF_UPDATE_LIST_STICKY__ = updateListStickyBars;

function detectPlatformKey(forum) {
  const st = String((forum && forum.source_type) || "").toLowerCase();
  const u = String((forum && forum.base_url) || "").toLowerCase();
  if (st === "notebooklm" || u.includes("notebooklm.google.com")) return "notebooklm";
  if (u.includes("xiaohongshu.com")) return "xiaohongshu";
  if (u.includes("zhihu.com")) return "zhihu";
  if (u.includes("muchong.com")) return "muchong";
  if (u.includes("reddit.com")) return "reddit";
  if (u.includes("bilibili.com")) return "bilibili";
  if (u.includes("youtube.com") || u.includes("youtu.be")) return "youtube";
  if (u.includes("douyin.com")) return "douyin";
  if (u.includes("weibo.com") || u.includes("weibo.cn")) return "weibo";
  if (u.includes("github.com")) return "github";
  if (u.includes("x.com") || u.includes("twitter.com")) return "twitter";
  try {
    return new URL(forum.base_url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "custom";
  }
}

function extractForumDomains(forum) {
  if (!forum || !forum.base_url) return [];
  try {
    const h = new URL(forum.base_url).hostname.toLowerCase().replace(/^www\./, "");
    return h ? [h] : [];
  } catch {
    return [];
  }
}

function buildUserSettingsPayload() {
  const prim = state.modelProfiles.find((m) => m.is_primary) || state.modelProfiles[0] || null;
  return {
    collab_mode: state.collabMode ? "1" : "0",
    models_json: JSON.stringify(state.modelProfiles || []),
    llm_provider: prim ? prim.provider || "openai_compatible" : "openai_compatible",
    llm_base_url: prim ? prim.base_url || "" : "",
    llm_api_key: prim ? prim.api_key || "" : "",
    llm_model: prim ? prim.model || "" : "",
  };
}

function buildUserCookiesPayload() {
  const out = {};
  for (const [k, info] of Object.entries(state.authSessions || {})) {
    if (!info) continue;
    if (Array.isArray(info.cookiesList) && info.cookiesList.length > 0) {
      out[k] = { cookieHeader: info.cookieHeader || "", cookiesList: info.cookiesList };
    } else if (info.cookieHeader) {
      out[k] = info.cookieHeader;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Direct Source Link Router (Opens directly in visitor's own logged-in browser!)
// ---------------------------------------------------------------------------

async function openSourceUrl(url) {
  if (!url) return;
  hideCiteQuickPop();
  let finalUrl = String(url).trim();
  if (finalUrl.includes("xiaohongshu.com/search_result/")) {
    finalUrl = finalUrl.replace("/search_result/", "/explore/");
  }
  if (
    typeof window !== "undefined" &&
    window.AndroidCompanion &&
    typeof window.AndroidCompanion.openExternalUrl === "function" &&
    /^https?:\/\//i.test(finalUrl)
  ) {
    try {
      window.AndroidCompanion.openExternalUrl(finalUrl);
      return;
    } catch (_e) {
      // fallback to window.open
    }
  }
  window.open(finalUrl, "_blank", "noopener,noreferrer");
}

// ---------------------------------------------------------------------------
// Unified Scientific Formula & Rich Markdown Renderer
// ---------------------------------------------------------------------------

function cleanScientificHtml(escapedText) {
  let s = escapedText;
  s = s.replace(/\\\\([()\[\]])/g, "\\$1");
  s = s.replace(/\\\\(text|mathrm|mathbf|mathit|Omega|omega|Delta|mu|pm|times|cdot|approx|le|ge|circ)/g, "\\$1");
  for (let i = 0; i < 2; i++) {
    s = s.replace(/\\(?:text|mathrm|mathbf|mathit)\{([^{}]*)\}/g, "$1");
  }
  s = s
    .replace(/\\Omega/g, "Ω")
    .replace(/\\omega/g, "ω")
    .replace(/\\Delta/g, "Δ")
    .replace(/\\mu/g, "μ")
    .replace(/\\pm/g, "±")
    .replace(/\\times/g, "×")
    .replace(/\\cdot/g, "·")
    .replace(/\\approx/g, "≈")
    .replace(/\\le/g, "≤")
    .replace(/\\ge/g, "≥")
    .replace(/\\rightarrow|\\to/g, "→")
    .replace(/\^\{\\circ\}|\^\\circ/g, "°");

  s = s.replace(/\\\((.*?)\\\)/g, "$1").replace(/\\\[(.*?)\\\]/g, "$1");
  s = s.replace(/\$\$([^$]+)\$\$/g, "$1").replace(/\$([^$\n]{1,48})\$/g, "$1");

  s = s.replace(/_\{([^{}]+)\}/g, "<sub>$1</sub>");
  s = s.replace(/\^\{([^{}]+)\}/g, "<sup>$1</sup>");
  s = s.replace(/([A-Za-z)\]])_(\d+)/g, "$1<sub>$2</sub>");
  s = s.replace(/\b([RCEIZ])_([A-Za-zΩ0-9]{1,5})\b/g, "<i>$1</i><sub>$2</sub>");
  s = s.replace(/([A-Za-z0-9<\/sub>])\^([+\-]|\d+[+\-]?)/g, "$1<sup>$2</sup>");
  return s;
}

function formatInline(esc, enableCiteClicks = true) {
  let s = cleanScientificHtml(esc);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*\s*([^*]+?)\s*\*\*/g, "<strong>$1</strong>");
  if (enableCiteClicks) {
    s = s.replace(/\[(\d{1,2})\](?!\()/g, (_, num) => {
      return `<button type="button" class="cite-ref" data-cite="${num}" title="点击定位并溯源 [${num}] 号原文">[${num}]</button>`;
    });
  }
  return s;
}

function renderRichMarkdown(md, { enableCiteClicks = true } = {}) {
  let cleanMd = String(md || "");
  if (cleanMd.includes("</think>")) {
    cleanMd = cleanMd.split("</think>").pop();
  }
  const lines = cleanMd.split(/\r?\n/);
  const html = [];
  let inUl = false;
  let inOl = false;
  let quoteLines = [];
  let tableRows = [];

  const flushLists = () => {
    if (inUl) { html.push("</ul>"); inUl = false; }
    if (inOl) { html.push("</ol>"); inOl = false; }
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    html.push(`<blockquote>${quoteLines.map((q) => `<p>${q}</p>`).join("")}</blockquote>`);
    quoteLines = [];
  };

  const flushTable = () => {
    if (!tableRows.length) return;
    if (tableRows.length >= 2) {
      const parseCells = (r) =>
        r.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => formatInline(escapeHtml(c.trim()), enableCiteClicks));
      const headers = parseCells(tableRows[0]);
      const start = /^[\s|:\-]+$/.test(tableRows[1]) ? 2 : 1;
      let t = `<div class="table-wrap"><table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>`;
      for (let i = start; i < tableRows.length; i++) {
        t += `<tr>${parseCells(tableRows[i]).map((c) => `<td>${c}</td>`).join("")}</tr>`;
      }
      t += "</tbody></table></div>";
      html.push(t);
    } else {
      html.push(`<p>${formatInline(escapeHtml(tableRows[0]), enableCiteClicks)}</p>`);
    }
    tableRows = [];
  };

  for (const raw of lines) {
    const t = raw.trim();
    if (!t) {
      flushLists();
      flushQuote();
      flushTable();
      continue;
    }
    if (t === "---") {
      flushLists();
      flushQuote();
      flushTable();
      html.push(`<hr style="border:none;border-top:1px dashed #e4e4e7;margin:20px 0;" />`);
      continue;
    }
    if (t.startsWith("|") && t.endsWith("|") && t.split("|").length >= 3) {
      flushLists();
      flushQuote();
      tableRows.push(t);
      continue;
    } else {
      flushTable();
    }

    const esc = escapeHtml(t);
    if (esc.startsWith("&gt; ") || esc === "&gt;") {
      flushLists();
      quoteLines.push(formatInline(esc.replace(/^&gt;\s?/, ""), enableCiteClicks));
      continue;
    } else {
      flushQuote();
    }

    if (esc.startsWith("## ") || esc.startsWith("# ")) {
      flushLists();
      html.push(`<h2 class="sec-h2">${formatInline(esc.replace(/^#{1,2}\s+/, ""), enableCiteClicks)}</h2>`);
    } else if (esc.startsWith("### ")) {
      flushLists();
      html.push(`<h3>${formatInline(esc.slice(4), enableCiteClicks)}</h3>`);
    } else if (esc.startsWith("#### ")) {
      flushLists();
      html.push(`<h4>${formatInline(esc.slice(5), enableCiteClicks)}</h4>`);
    } else if (/^[-*]\s+/.test(esc)) {
      if (inOl) { html.push("</ol>"); inOl = false; }
      if (!inUl) { html.push("<ul>"); inUl = true; }
      html.push(`<li>${formatInline(esc.replace(/^[-*]\s+/, ""), enableCiteClicks)}</li>`);
    } else if (/^\d+\.\s+/.test(esc)) {
      if (inUl) { html.push("</ul>"); inUl = false; }
      if (!inOl) { html.push("<ol>"); inOl = true; }
      html.push(`<li>${formatInline(esc.replace(/^\d+\.\s+/, ""), enableCiteClicks)}</li>`);
    } else {
      flushLists();
      html.push(`<p>${formatInline(esc, enableCiteClicks)}</p>`);
    }
  }
  flushLists();
  flushQuote();
  flushTable();
  return html.join("\n");
}

// ---------------------------------------------------------------------------
// Interactive Citation Quick-Trace Popover (Fixes Note [n] Clicks & Long Reports!)
// ---------------------------------------------------------------------------

function hideCiteQuickPop() {
  document.getElementById("cite-quick-pop").classList.add("hidden");
}

function showCiteQuickPop(anchorBtn, citeObj, origin = "self") {
  const pop = document.getElementById("cite-quick-pop");
  document.getElementById("cp-source").textContent = `[${citeObj.index}] ${(citeObj.forum_name || "原文").split("·")[0].trim()} · ${citeObj.floor_label || ""}`;
  document.getElementById("cp-title").textContent = stripInlineHighlightTags(citeObj.thread_title);
  document.getElementById("cp-snippet").textContent = stripInlineHighlightTags(citeObj.reply_content).slice(0, 180) + ((citeObj.reply_content || "").length > 180 ? "…" : "");

  const openBtn = document.getElementById("cp-open-btn");
  const targetUrl = citeObj.direct_url || citeObj.thread_url;
  openBtn.onclick = () => openSourceUrl(targetUrl, origin);

  pop.classList.remove("hidden");
  const rect = anchorBtn.getBoundingClientRect();
  const popW = Math.min(340, window.innerWidth - 24);
  const top = Math.min(window.innerHeight - 190, rect.bottom + 8);
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left - 40));
  pop.style.top = `${Math.max(12, top)}px`;
  pop.style.left = `${left}px`;
}

function scrollCardInsideContainer(card) {
  if (!card) return;
  const isMob = window.innerWidth <= 1024;
  const sourcesPane = document.getElementById("sources-pane");
  const sourcesList = document.getElementById("res-floors-list");
  const nrViewBody = document.getElementById("nr-view-body");
  let scroller = null;
  let stickyOffset = 0;
  if (sourcesPane && typeof sourcesPane.contains === "function" && sourcesPane.contains(card)) {
    const st = sourcesPane.dataset.sheetState || "closed";
    if (isMob && (st === "half" || st === "full") && sourcesList) {
      scroller = sourcesList;
    } else if (!isMob) {
      scroller = sourcesPane;
      stickyOffset = measureElementCeilHeight(sourcesPane.querySelector(".sources-sticky-top"), 0);
    }
  } else if (nrViewBody && typeof nrViewBody.contains === "function" && nrViewBody.contains(card)) {
    scroller = nrViewBody;
    stickyOffset = measureElementCeilHeight(nrViewBody.querySelector(".nr-cites-sticky-top"), 0);
  }
  if (scroller && scroller.scrollHeight > scroller.clientHeight + 2 && typeof scroller.getBoundingClientRect === "function") {
    const sRect = scroller.getBoundingClientRect();
    const cRect = card.getBoundingClientRect();
    const targetTop = scroller.scrollTop + (cRect.top - sRect.top) - stickyOffset - 14;
    scroller.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  } else {
    card.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function bindCiteButtons(container, citationsArray, idPrefix = "floor-card-", origin = "self") {
  container.querySelectorAll(".cite-ref").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const num = Number(btn.dataset.cite);
      const citeObj = (citationsArray || []).find((c, i) => Number(c.index || i + 1) === num) || (citationsArray || [])[num - 1];

      if (idPrefix === "floor-card-") {
        const isMob = window.innerWidth <= 1024;
        if (!isMob && typeof window.__WCF_SET_SOURCES_COLLAPSED__ === "function") {
          const grid = document.getElementById("qa-result-grid");
          if (grid && grid.classList.contains("sources-collapsed")) {
            window.__WCF_SET_SOURCES_COLLAPSED__(false, false);
          }
        } else if (isMob && typeof window.__WCF_SET_MOBILE_SHEET__ === "function") {
          const grid = document.getElementById("qa-result-grid");
          if (grid && !grid.classList.contains("mob-view-sources")) {
            window.__WCF_SET_MOBILE_SHEET__("half");
          }
        }
      }

      let card = document.getElementById(`${idPrefix}${num}`);
      if (!card && idPrefix === "floor-card-") {
        const hasFilter =
          state.sourceFilterKey !== "all" ||
          Boolean(sourcesSearchState.query) ||
          Boolean(sourcesSearchState.citedOnly) ||
          Boolean(sourcesSearchState.aiMatches && sourcesSearchState.aiMatches.length);
        if (hasFilter) {
          state.sourceFilterKey = "all";
          resetSourcesSearchState();
          renderRightSourcesPane();
          card = document.getElementById(`${idPrefix}${num}`);
        }
      } else if (!card && idPrefix === "nr-floor-card-") {
        const hasNrFilter =
          nrCitesSearchState.sourceFilter !== "all" ||
          Boolean(nrCitesSearchState.citedOnly) ||
          Boolean(nrCitesSearchState.query) ||
          Boolean(nrCitesSearchState.aiMatches && nrCitesSearchState.aiMatches.length);
        if (hasNrFilter) {
          resetNoteCitationsSearchState();
          renderNoteReaderCitations(state.nrWorkingCitations || [], origin);
          card = document.getElementById(`${idPrefix}${num}`);
        }
      }
      if (card) {
        requestAnimationFrame(() => {
          scrollCardInsideContainer(card);
          card.classList.remove("highlight-flash");
          void card.offsetWidth;
          card.classList.add("highlight-flash");
          setTimeout(() => card.classList.remove("highlight-flash"), 2200);
        });
      }

      const isMobMainCite = idPrefix === "floor-card-" && window.innerWidth <= 1024 && Boolean(card);
      if (!isMobMainCite && citeObj && (citeObj.direct_url || citeObj.thread_url)) {
        showCiteQuickPop(btn, { ...citeObj, index: num }, origin);
      } else if (!card) {
        showToast(`当前记录未附带第 [${num}] 号原文链接`);
      }
    };
  });
}

// ---------------------------------------------------------------------------
// Unlimited File / Image / Video Upload Manager
// ---------------------------------------------------------------------------

function renderAttachmentStrip(targetArray, stripId, triggerLabelId = null) {
  const strip = document.getElementById(stripId);
  if (!targetArray.length) {
    strip.classList.add("hidden");
    strip.innerHTML = "";
    if (triggerLabelId) document.getElementById(triggerLabelId).textContent = "+ 上传图片/文件/视频";
    return;
  }
  strip.classList.remove("hidden");
  if (triggerLabelId) document.getElementById(triggerLabelId).textContent = `+ 继续添加 (${targetArray.length})`;

  const kindMap = { image: "图片", video: "视频", doc: "文档" };
  strip.innerHTML = targetArray
    .map(
      (f, idx) => `
      <div class="att-chip" title="${escapeHtml(f.filename)} (${formatBytes(f.size)})">
        <span style="font-weight:600;">[${kindMap[f.kind] || "附件"}]</span>
        <span class="att-chip-name">${escapeHtml(f.filename)}</span>
        <span class="muted" style="font-size:11px;">${formatBytes(f.size)}</span>
        <button type="button" class="att-chip-rm" data-idx="${idx}">✕</button>
      </div>
    `
    )
    .join("");

  strip.querySelectorAll(".att-chip-rm").forEach((rm) => {
    rm.addEventListener("click", () => {
      targetArray.splice(Number(rm.dataset.idx), 1);
      renderAttachmentStrip(targetArray, stripId, triggerLabelId);
    });
  });
}

async function uploadFilesToTarget(fileList, targetArray, stripId, triggerLabelId = null) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const formData = new FormData();
  files.forEach((f) => formData.append("files", f));

  showToast(`正在上传 ${files.length} 个附件...`);
  try {
    const res = await fetch("/api/upload", {
      method: "POST",
      headers: state.authToken ? { Authorization: `Bearer ${state.authToken}` } : {},
      body: formData,
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.detail || "上传失败");
    (data.files || []).forEach((item) => targetArray.push(item));
    renderAttachmentStrip(targetArray, stripId, triggerLabelId);
    showToast(`已就绪 ${files.length} 个附件`);
  } catch (err) {
    showToast(`上传失败：${err.message}`, true);
  }
}

// ---------------------------------------------------------------------------
// Navigation, Source Popover & Global State
// ---------------------------------------------------------------------------

function switchTab(tab) {
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `tab-${tab}`));
  if (tab === "library") loadLibrary();
  if (tab === "notes") loadNotes();
  if (tab === "forums") loadForums();
  syncActiveTaskBanner();
  updateQaReadingNav();
  updateListStickyBars();
}

function syncCategoryDatalist(categories) {
  state.noteCategories = categories || [];
  const dl = document.getElementById("note-category-datalist");
  dl.innerHTML = state.noteCategories.map((c) => `<option value="${escapeHtml(c)}"></option>`).join("");
}

function renderSourcePopover() {
  const liveOn = document.getElementById("chk-live-collect").checked;
  const listEl = document.getElementById("popover-source-list");
  const summaryEl = document.getElementById("source-summary-label");
  const enabledForums = state.forums.filter((f) => f.enabled);

  if (!state._initDone && enabledForums.length) {
    enabledForums.forEach((f) => state.selectedForumIds.add(f.id));
    state._initDone = true;
  }

  if (!liveOn) {
    summaryEl.textContent = "仅查本地库 ▾";
    listEl.style.opacity = "0.45";
    listEl.style.pointerEvents = "none";
  } else {
    const activeCount = enabledForums.filter((f) => state.selectedForumIds.has(f.id)).length;
    summaryEl.textContent = `检索源 (${activeCount}) ▾`;
    listEl.style.opacity = "1";
    listEl.style.pointerEvents = "auto";
  }

  listEl.innerHTML = enabledForums
    .map((f) => {
      const pKey = detectPlatformKey(f);
      const isCloudLocalOnly = IS_CLOUD_HOST && pKey === "notebooklm";
      const checked = state.selectedForumIds.has(f.id) ? "checked" : "";
      const maxVal = f.max_results || 5;
      return `<div class="pop-row" ${isCloudLocalOnly ? 'style="opacity:0.65;"' : ""}>
        <label class="pop-row-left" style="cursor:pointer;">
          <input type="checkbox" class="chk-pop-src" data-id="${f.id}" ${checked} />
          <span title="${escapeHtml(f.name)}">${escapeHtml(f.name)}${isCloudLocalOnly ? " (仅本地版)" : ""}</span>
        </label>
        <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;" title="自定义该数据源单次采集数量（无上限）">
          <input type="number" class="src-count-input inp-pop-max" data-id="${f.id}" min="1" value="${maxVal}" />
          <span class="muted" style="font-size:11.5px;">篇</span>
        </div>
      </div>`;
    })
    .join("");

  listEl.querySelectorAll(".chk-pop-src").forEach((chk) => {
    chk.addEventListener("change", () => {
      const id = Number(chk.dataset.id);
      if (chk.checked) state.selectedForumIds.add(id);
      else state.selectedForumIds.delete(id);
      renderSourcePopover();
    });
  });

  listEl.querySelectorAll(".inp-pop-max").forEach((inp) => {
    inp.addEventListener("click", (e) => e.stopPropagation());
    inp.addEventListener("change", async () => {
      const id = Number(inp.dataset.id);
      const val = Math.max(1, parseInt(inp.value || "5", 10) || 5);
      inp.value = String(val);
      const target = state.forums.find((x) => x.id === id);
      if (target) target.max_results = val;
      await persistAccountConfig();
      showToast(`已将「${target ? target.name : "数据源"}」单次采帖数设为 ${val} 篇`);
    });
  });

  // Also sync compact upward source pickers in Main Follow-up & In-Note Follow-up!
  const activeCount = enabledForums.filter((f) => state.selectedForumIds.has(f.id)).length;
  const fBtn = document.getElementById("btn-followup-source-pop");
  if (fBtn) fBtn.textContent = `选源 (${activeCount}) ▾`;
  const nrBtn = document.getElementById("btn-nr-source-pop");
  if (nrBtn) nrBtn.textContent = `选源 (${activeCount}) ▾`;

  const syncMiniPicker = (containerId, autoCheckId) => {
    const miniEl = document.getElementById(containerId);
    if (!miniEl) return;
    miniEl.innerHTML = enabledForums
      .map((f) => {
        const checked = state.selectedForumIds.has(f.id) ? "checked" : "";
        return `<div class="pop-row">
          <label class="pop-row-left" style="cursor:pointer;">
            <input type="checkbox" class="chk-mini-src" data-id="${f.id}" ${checked} />
            <span title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
          </label>
          <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;" title="自定义该数据源单次采集数量">
            <input type="number" class="src-count-input inp-mini-max" data-id="${f.id}" min="1" value="${f.max_results || 5}" />
            <span class="muted" style="font-size:11.5px;">篇</span>
          </div>
        </div>`;
      })
      .join("");
    miniEl.querySelectorAll(".chk-mini-src").forEach((chk) => {
      chk.addEventListener("change", () => {
        const id = Number(chk.dataset.id);
        if (chk.checked) {
          state.selectedForumIds.add(id);
          const autoBox = document.getElementById(autoCheckId);
          if (autoBox) autoBox.checked = true;
        } else {
          state.selectedForumIds.delete(id);
        }
        renderSourcePopover();
      });
    });
    miniEl.querySelectorAll(".inp-mini-max").forEach((inp) => {
      inp.addEventListener("click", (e) => e.stopPropagation());
      inp.addEventListener("change", async () => {
        const id = Number(inp.dataset.id);
        const val = Math.max(1, parseInt(inp.value || "5", 10) || 5);
        inp.value = String(val);
        const target = state.forums.find((x) => x.id === id);
        if (target) target.max_results = val;
        await persistAccountConfig();
        renderSourcePopover();
        showToast(`已将「${target ? target.name : "数据源"}」单次采帖数设为 ${val} 篇`);
      });
    });
  };
  syncMiniPicker("followup-popover-source-list", "chk-followup-recollect");
  syncMiniPicker("nr-popover-source-list", "chk-nr-live-collect");
}

async function persistAccountConfig() {
  if (!window.LocalVault || !window.LocalVault.isUnlocked()) return;
  await window.LocalVault.saveAccountConfig({
    profiles: state.modelProfiles,
    collab_mode: state.collabMode ? "1" : "0",
    forums: state.forums,
  });
}

function updateVaultTopbarUi() {
  const dot = document.getElementById("vault-dot");
  const label = document.getElementById("vault-btn-label");
  if (!state.user || !window.LocalVault || !window.LocalVault.isUnlocked()) {
    dot.className = "dot warn";
    label.textContent = "未登录";
    return;
  }
  const st = window.LocalVault.getStatus();
  if (st.isFolder || st.mode === "folder" || st.mode === "android_saf") {
    dot.className = "dot ok";
    label.textContent = `${state.user.username} · 📁 ${st.folderName}`;
  } else if (st.hasPendingHandle) {
    dot.className = "dot warn";
    label.textContent = `${state.user.username} · 待授权目录`;
  } else {
    dot.className = "dot warn";
    label.textContent = `${state.user.username} · 绑定文件夹`;
  }
}

const LATEST_COMPANION_VERSION = "2.1.4";

function compareSemver(a, b) {
  const pa = String(a || "0.0.0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function updateCompanionBannerUi() {
  const banner = document.getElementById("companion-banner");
  const dot = document.getElementById("companion-dot");
  const title = document.getElementById("companion-status-title");
  const desc = document.getElementById("companion-status-desc");
  const dlBtn = document.getElementById("btn-download-companion");
  const navUpdateBadge = document.getElementById("forums-update-badge");
  const heroStrip = document.getElementById("hero-companion-tip");
  const heroText = document.getElementById("hero-companion-text");

  const isAndroidApp = Boolean(window.CompanionBridge && window.CompanionBridge.isAndroidApp && window.CompanionBridge.isAndroidApp());
  const curVer = state.companionVersion || "1.0.0";
  const isOutdated = !isAndroidApp && state.companionInstalled && compareSemver(curVer, LATEST_COMPANION_VERSION) < 0;

  if (navUpdateBadge) {
    navUpdateBadge.classList.toggle("hidden", !isOutdated);
  }
  if (isOutdated && !state._notifiedCompanionOutdated) {
    state._notifiedCompanionOutdated = true;
    showToast(`检测到浏览器伴侣新版本 v${LATEST_COMPANION_VERSION}（当前 v${curVer}），可在「数据源」页一键下载更新`);
  }

  if (heroStrip && heroText) {
    if (isAndroidApp) {
      heroStrip.classList.add("ok");
      heroText.textContent = `✓ 已内置安卓伴侣引擎 (v${curVer || LATEST_COMPANION_VERSION})：免装扩展，直接支持任意网站一键登录同步、手机本地文件夹直连及后台静默助采。`;
    } else if (state.companionInstalled) {
      heroStrip.classList.add("ok");
      heroText.textContent = isOutdated
        ? `↑ 浏览器伴侣扩展有新版本可更新（当前 v${curVer} → 最新 v${LATEST_COMPANION_VERSION}）：前往「数据源」页一键下载覆盖并刷新扩展即可解锁最新多词多页助采优化。`
        : `✓ 浏览器伴侣扩展已连接 (v${curVer})：已支持任意网站与视频平台一键登录取证及后台静默助采。`;
    } else {
      heroStrip.classList.remove("ok");
      heroText.textContent = `安装开源「浏览器伴侣扩展 v${LATEST_COMPANION_VERSION}」即可打通任意来源：① 填入任意网站或视频平台（知乎/小红书/B站/YouTube/抖音/微博等）登录后一键获取并加密保存个人凭证至本地文件夹；② 独立最小化后台静默助采正文、字幕与评论。`;
    }
  }

  if (dlBtn) {
    dlBtn.classList.toggle("hidden", isAndroidApp);
    dlBtn.href = `/api/companion/download?v=${encodeURIComponent(LATEST_COMPANION_VERSION)}`;
    dlBtn.download = `we-can-find-companion-v${LATEST_COMPANION_VERSION}.zip`;
    dlBtn.textContent = isOutdated
      ? `下载新版 v${LATEST_COMPANION_VERSION} (.zip)`
      : "下载伴侣扩展 (.zip)";
  }

  if (!banner) return;
  if (isAndroidApp) {
    banner.classList.add("ok");
    banner.classList.remove("needs-update");
    dot.className = "dot ok";
    title.textContent = `✓ 内置安卓伴侣引擎已就绪 (v${curVer || LATEST_COMPANION_VERSION})`;
    desc.textContent = "无需额外安装浏览器插件！在下方任意来源点击「① 去原站登录」将在内置安全登录页打开（支持桌面/移动 UA 切换与保存二维码），登录后点击顶部「我已登录 · 同步返回」即可自动加密保存凭证并开启后台静默助采。";
  } else if (state.companionInstalled) {
    banner.classList.toggle("ok", !isOutdated);
    banner.classList.toggle("needs-update", isOutdated);
    dot.className = isOutdated ? "dot warn" : "dot ok";
    title.textContent = isOutdated
      ? `↑ 浏览器伴侣扩展有新版本可更新（当前 v${curVer} → 最新 v${LATEST_COMPANION_VERSION}）`
      : `✓ 浏览器伴侣扩展已连接 (v${curVer})`;
    desc.textContent = isOutdated
      ? `检测到您当前使用的是旧版伴侣 (v${curVer})，请点击右侧「下载新版 v${LATEST_COMPANION_VERSION} (.zip)」解压覆盖原文件夹，并在 chrome://extensions 点一下刷新图标 ↻ 后刷新本页（新版升级 B站/YouTube/通用站 3 词均衡多页助采与热评补全，大幅提升高配额命中率）。`
      : "操作方式：在下方任意来源先点「① 去原站登录」完成登录，再点「② 我已登录 · 保存」即可自动读取凭证并加密存入本地文件夹；检索时将用您本机真实登录态在最小化后台静默运行，用完即关。";
  } else {
    banner.classList.remove("ok", "needs-update");
    dot.className = "dot warn";
    title.textContent = `未检测到浏览器伴侣扩展（安装 v${LATEST_COMPANION_VERSION} 后即可一键打通任意网站与视频平台登录态 & 后台静默检索）`;
    desc.textContent = "安装步骤：点击右侧「下载伴侣扩展 (.zip)」→ 右键全部解压缩 → 打开 chrome://extensions 开启右上角「开发者模式」→ 点「加载未打包的扩展程序」选中含 manifest.json 的文件夹（或直接把该文件夹拖进页面）→ 刷新本页。";
  }
}

async function refreshGlobalState() {
  if (!window.LocalVault || !window.LocalVault.isUnlocked()) {
    updateVaultTopbarUi();
    return;
  }
  try {
    const [cfg, sessions, notes, threads, history] = await Promise.all([
      window.LocalVault.loadAccountConfig(),
      window.LocalVault.loadAuthSessions(),
      window.LocalVault.loadNotes(),
      window.LocalVault.loadThreads(),
      window.LocalVault.listHistory(),
    ]);

    state.forums = cfg.forums || window.LocalVault.getDefaultForums();
    state.modelProfiles = cfg.profiles || [];
    state.collabMode = String(cfg.collab_mode || "0") === "1";
    state.authSessions = sessions || {};
    state.notesList = notes || [];

    const catSet = new Set();
    state.notesList.forEach((n) => {
      if (n && n.category) catSet.add(n.category);
    });
    syncCategoryDatalist(Array.from(catSet));

    document.getElementById("badge-forums").textContent = String(state.forums.length);
    document.getElementById("badge-threads").textContent = String((threads || []).length);
    document.getElementById("badge-notes").textContent = String(state.notesList.length);
    document.getElementById("chk-top-collab").checked = state.collabMode;

    if (!state._seenIds) state._seenIds = new Set();
    state.forums.filter((f) => f.enabled).forEach((f) => {
      if (!state._seenIds.has(f.id)) {
        // On cloud host, NotebookLM local MCP is unavailable; don't auto-check it by default
        // (keeps local vault config untouched so local Python edition still auto-uses it).
        const isCloudSkip = IS_CLOUD_HOST && detectPlatformKey(f) === "notebooklm";
        if (!isCloudSkip) {
          state.selectedForumIds.add(f.id);
        }
        state._seenIds.add(f.id);
      }
    });
    renderSourcePopover();

    const dot = document.getElementById("ai-status-dot");
    const title = document.getElementById("ai-status-title");
    const validProfiles = state.modelProfiles.filter((p) => p && p.model && (p.provider === "ollama" || p.api_key));
    if (validProfiles.length > 0) {
      const prim = validProfiles.find((p) => p.is_primary) || validProfiles[0];
      dot.className = "dot ok";
      title.textContent =
        state.collabMode && validProfiles.length > 1
          ? `多模型协同 (${validProfiles.length})`
          : prim.name || prim.model || "模型已连接";
    } else {
      dot.className = "dot warn";
      title.textContent = "配置我的模型";
    }

    updateVaultTopbarUi();
    updateCompanionBannerUi();
    renderHistoryDrawer(history || []);
  } catch (err) {
    console.error("refreshGlobalState error:", err);
  }
}

const historyUiState = {
  query: "",
  starredOnly: false,
  selectedIds: new Set(),
  visibleItems: [],
};

function renderHistoryDrawer(items) {
  if (Array.isArray(items)) {
    state.historyItems = items;
  }
  const allItems = state.historyItems || [];
  const runningTask = state.activeTask && state.activeTask.status === "running" ? state.activeTask : null;
  const hasRunningDraftInList = runningTask
    ? allItems.some((x) => String(x.id) === String(runningTask.qaId))
    : false;
  const totalDisplayCount = allItems.length + (runningTask && !hasRunningDraftInList ? 1 : 0);

  const badgeEl = document.getElementById("hist-total-badge");
  const starredTotal = allItems.filter((x) => x.is_starred).length;
  if (badgeEl) badgeEl.textContent = `${totalDisplayCount} 条`;
  const btnAll = document.getElementById("btn-hist-filter-all");
  const btnStar = document.getElementById("btn-hist-filter-starred");
  if (btnAll) {
    btnAll.textContent = `全部 (${totalDisplayCount})`;
    btnAll.classList.toggle("active", !historyUiState.starredOnly);
  }
  if (btnStar) {
    btnStar.textContent = `★ 收藏 (${starredTotal})`;
    btnStar.classList.toggle("active", historyUiState.starredOnly);
  }

  const q = (historyUiState.query || "").trim().toLowerCase();
  const filtered = allItems
    .filter((it) => {
      // Avoid duplicating the live running task if its draft is already persisted in history
      if (runningTask && String(it.id) === String(runningTask.qaId)) return false;
      if (historyUiState.starredOnly && !it.is_starred) return false;
      if (!q) return true;
      const srcStr = (it.source_receipts || []).map((r) => r.forum_name || "").join(" ");
      const citeStr = (it.citations || []).slice(0, 12).map((c) => `${c.forum_name || ""} ${c.thread_title || ""}`).join(" ");
      const blob = `${it.question || ""} ${it.keywords_zh || ""} ${it.ai_answer || ""} ${srcStr} ${citeStr}`.toLowerCase();
      return blob.includes(q);
    })
    .sort((a, b) => {
      const sa = a.is_starred ? 1 : 0;
      const sb = b.is_starred ? 1 : 0;
      if (sa !== sb) return sb - sa;
      return String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || ""));
    });

  let runningRowHtml = "";
  if (runningTask && !historyUiState.starredOnly) {
    const liveBlob = `${runningTask.question || ""} ${runningTask.currentQuestion || ""} ${runningTask.keywordsZh || ""} ${runningTask.statusMsg || ""}`.toLowerCase();
    if (!q || liveBlob.includes(q)) {
      const liveCites = (runningTask.citations || []).length;
      const liveSrcs = Array.from(
        new Set(
          (runningTask.sourceReceipts || [])
            .filter((r) => Number(r.count || 0) > 0 || r.pending)
            .map((r) => shortSourceLabel(r.forum_name))
        )
      ).slice(0, 3);
      const shortStatus = String(runningTask.statusMsg || (runningTask.isFollowup ? "正在后台追问..." : "正在后台检索...")).slice(0, 34);
      const liveTitle = runningTask.isFollowup && runningTask.currentQuestion ? runningTask.currentQuestion : runningTask.question;
      const liveChars = (runningTask.currentTurn && runningTask.currentTurn.markdown ? runningTask.currentTurn.markdown.length : 0);
      const liveElapsed = Math.max(0, Math.round((Date.now() - (runningTask.startedAt || Date.now())) / 1000));
      runningRowHtml = `
      <div class="hist-row hist-running-row" data-live-task="1">
        <span class="hist-live-dot" aria-hidden="true"></span>
        <div class="hist-main">
          <div class="hist-title-line">
            <span class="hist-title" title="${escapeHtml(liveTitle)}">${runningTask.isFollowup ? "[追问] " : ""}${escapeHtml(liveTitle || "正在检索")}</span>
            <div class="hist-actions">
              <span class="hist-live-badge">${runningTask.isFollowup ? "追问中" : "进行中"}</span>
              <button type="button" class="hist-icon-btn del-btn btn-stop-live-hist" title="停止当前任务">■</button>
            </div>
          </div>
          <div class="hist-meta-line">
            <span>已收录 ${liveCites} 篇</span>
            ${liveChars > 0 ? `<span>已输出 ${liveChars} 字</span>` : ""}
            <span>${liveElapsed}s</span>
            <span>${escapeHtml(shortStatus)}</span>
            ${liveSrcs.map((s) => `<span class="hist-src-tag">${escapeHtml(s)}</span>`).join("")}
          </div>
        </div>
      </div>`;
    }
  }

  historyUiState.visibleItems = filtered;

  // Drop out-of-view selections to avoid accidental deletion of hidden records
  const visIdSet = new Set(filtered.map((x) => String(x.id)));
  for (const sid of Array.from(historyUiState.selectedIds)) {
    if (!visIdSet.has(sid)) historyUiState.selectedIds.delete(sid);
  }

  const batchBar = document.getElementById("hist-batch-bar");
  const chkAll = document.getElementById("chk-hist-select-all");
  const sumEl = document.getElementById("hist-select-summary");
  const expBtn = document.getElementById("btn-hist-batch-export");
  const expPdfBtn = document.getElementById("btn-hist-batch-export-pdf");
  const delBtn = document.getElementById("btn-hist-batch-delete");
  const selCnt = historyUiState.selectedIds.size;

  if (batchBar) batchBar.classList.toggle("hidden", filtered.length === 0);
  if (chkAll) {
    chkAll.checked = filtered.length > 0 && selCnt === filtered.length;
    chkAll.indeterminate = selCnt > 0 && selCnt < filtered.length;
  }
  if (sumEl) {
    sumEl.textContent = selCnt > 0 ? `已选 ${selCnt} / ${filtered.length} 条` : `全选当前 (${filtered.length})`;
  }
  if (expBtn) expBtn.textContent = selCnt > 0 ? `导出选中 (${selCnt})` : "导出 (.md)";
  if (expPdfBtn) expPdfBtn.textContent = selCnt > 0 ? `PDF (${selCnt})` : "导出 PDF";
  if (delBtn) {
    delBtn.disabled = selCnt === 0;
    delBtn.textContent = selCnt > 0 ? `删除 (${selCnt})` : "删除";
  }

  const box = document.getElementById("sidebar-history-list");
  if (!filtered.length && !runningRowHtml) {
    box.innerHTML = `<p class="muted" style="padding:14px 8px;text-align:center;">${
      allItems.length ? "没有匹配的检索历史，换个关键词试试" : "暂无检索历史"
    }</p>`;
    return;
  }

  box.innerHTML =
    runningRowHtml +
    filtered
      .map((it) => {
        const sid = String(it.id);
        const isSel = historyUiState.selectedIds.has(sid);
        const isStar = Boolean(it.is_starred);
        const timeStr = String(it.updated_at || it.created_at || "").slice(5, 16);
        const citeCnt = Array.isArray(it.citations) ? it.citations.length : 0;
        const srcLabels = Array.from(
          new Set(
            (it.source_receipts || [])
              .filter((r) => Number(r.count || 0) > 0)
              .map((r) => shortSourceLabel(r.forum_name))
          )
        ).slice(0, 3);
        return `
      <div class="hist-row ${isSel ? "selected" : ""} ${isStar ? "starred" : ""}" data-id="${escapeHtml(sid)}">
        <input type="checkbox" class="hist-chk" data-id="${escapeHtml(sid)}" ${isSel ? "checked" : ""} aria-label="勾选历史记录" />
        <div class="hist-main">
          <div class="hist-title-line">
            <span class="hist-title" title="${escapeHtml(it.question)}">${escapeHtml(it.question || "未命名检索")}</span>
            <div class="hist-actions">
              <button type="button" class="hist-icon-btn btn-star-hist ${isStar ? "star-on" : ""}" data-id="${escapeHtml(sid)}" title="${isStar ? "取消收藏" : "收藏并置顶"}">${isStar ? "★" : "☆"}</button>
              <button type="button" class="hist-icon-btn btn-rename-hist" data-id="${escapeHtml(sid)}" title="重命名">✎</button>
              <button type="button" class="hist-icon-btn btn-exp-hist" data-id="${escapeHtml(sid)}" title="导出为 Markdown (.md)">⬇</button>
              <button type="button" class="hist-icon-btn btn-exp-hist-pdf" data-id="${escapeHtml(sid)}" title="导出为高清排版 PDF (.pdf)">PDF</button>
              <button type="button" class="hist-icon-btn del-btn btn-del-hist" data-id="${escapeHtml(sid)}" title="删除">✕</button>
            </div>
          </div>
          <div class="hist-meta-line">
            ${timeStr ? `<span>${escapeHtml(timeStr)}</span>` : ""}
            <span>${citeCnt} 篇溯源</span>
            ${srcLabels.map((s) => `<span class="hist-src-tag">${escapeHtml(s)}</span>`).join("")}
          </div>
        </div>
      </div>`;
      })
      .join("");

  const liveRow = box.querySelector(".hist-running-row");
  if (liveRow) {
    liveRow.addEventListener("click", (e) => {
      if (e.target.closest(".btn-stop-live-hist")) return;
      document.getElementById("history-drawer").classList.add("hidden");
      attachViewToActiveTask();
    });
    const stopBtn = liveRow.querySelector(".btn-stop-live-hist");
    if (stopBtn) {
      stopBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        stopActiveTask();
      });
    }
  }

  box.querySelectorAll(".hist-chk").forEach((chk) => {
    chk.addEventListener("click", (e) => e.stopPropagation());
    chk.addEventListener("change", () => {
      const sid = String(chk.dataset.id);
      if (chk.checked) historyUiState.selectedIds.add(sid);
      else historyUiState.selectedIds.delete(sid);
      renderHistoryDrawer();
    });
  });

  box.querySelectorAll(".hist-row:not(.hist-running-row)").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest(".hist-chk, .hist-actions")) return;
      const item = filtered.find((x) => String(x.id) === String(row.dataset.id));
      if (!item) return;
      document.getElementById("history-drawer").classList.add("hidden");
      if (state.activeTask && state.activeTask.status === "running" && String(item.id) === String(state.activeTask.qaId)) {
        attachViewToActiveTask();
        return;
      }
      switchTab("qa");
      restoreReport(item);
    });
  });

  box.querySelectorAll(".btn-star-hist").forEach((b) => {
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      const next = await window.LocalVault.toggleHistoryStar(b.dataset.id);
      renderHistoryDrawer(next);
    });
  });

  box.querySelectorAll(".btn-rename-hist").forEach((b) => {
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      const target = filtered.find((x) => String(x.id) === String(b.dataset.id));
      if (!target) return;
      const newName = prompt("请输入新的历史标题：", target.question || "");
      if (newName === null || !newName.trim()) return;
      const next = await window.LocalVault.renameHistory(target.id, newName.trim());
      showToast("已更新历史标题");
      renderHistoryDrawer(next);
    });
  });

  box.querySelectorAll(".btn-exp-hist").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const it = filtered.find((x) => String(x.id) === String(b.dataset.id));
      if (!it) return;
      const refs = (it.citations || [])
        .map((c, i) => `- [${c.index || i + 1}] ${c.forum_name || ""} · ${c.thread_title || ""}: ${c.direct_url || c.thread_url || ""}`)
        .join("\n");
      const md = `# ${it.question}\n\n- 检索时间：${it.created_at || ""}\n- 溯源数量：${(it.citations || []).length} 篇\n\n${it.ai_answer || ""}\n${refs ? `\n---\n## 溯源原文\n\n${refs}\n` : ""}`;
      downloadFile(`${(it.question || "历史记录").slice(0, 32)}_${it.id}.md`, md);
      showToast("已导出该条历史记录 (.md)");
    });
  });

  box.querySelectorAll(".btn-exp-hist-pdf").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const it = filtered.find((x) => String(x.id) === String(b.dataset.id));
      if (!it) return;
      const cites = Array.isArray(it.citations) ? it.citations : [];
      const turns =
        Array.isArray(it.turns) && it.turns.length
          ? it.turns
          : parseTurnsFromMarkdown(it.question || "主回答", it.ai_answer || "", it.created_at || "");
      const sections =
        turns.length > 1
          ? turns.map((t, i) => ({
              isMain: i === 0,
              badge: i === 0 ? "主回答" : `追问 #${i}`,
              time: t.time || "",
              heading: i === 0 ? "" : String(t.question || `追问 #${i}`).trim(),
              markdown: String(t.markdown || "").trim(),
            }))
          : [{ markdown: String(it.ai_answer || "").trim() }];
      runPdfExport(`${String(it.question || "历史记录").slice(0, 34)}_${buildPdfDateTag()}.pdf`, {
        title: it.question || "未命名检索记录",
        subtitle: turns.length > 1 ? `历史多轮检索归档（共 ${turns.length} 轮问答）` : "历史检索报告归档",
        badges: [`溯源 ${cites.length} 篇`, it.created_at ? String(it.created_at).slice(0, 16) : formatPdfTimestamp()].filter(Boolean),
        sections,
        citations: cites,
      });
    });
  });

  box.querySelectorAll(".btn-del-hist").forEach((b) => {
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      const target = filtered.find((x) => String(x.id) === String(b.dataset.id));
      const rawTitle = (target && target.question ? String(target.question) : "该条历史记录").trim();
      const shortTitle = rawTitle.length > 36 ? `${rawTitle.slice(0, 36)}…` : rawTitle;
      if (!confirm(`确定要删除检索历史「${shortTitle}」吗？\n删除后将无法恢复。`)) return;
      historyUiState.selectedIds.delete(String(b.dataset.id));
      await window.LocalVault.deleteHistory(b.dataset.id);
      showToast("已删除该条历史记录");
      refreshGlobalState();
    });
  });
}

// ---------------------------------------------------------------------------
// Source Reference Cards & Stacked Multi-Turn Research Engine
// ---------------------------------------------------------------------------

// ==================== SOURCES PANE & NOTE CITATIONS SEARCH, HIGHLIGHT & AI LOCATOR ====================
const sourcesSearchState = {
  query: "",
  citedOnly: false,
  aiLoading: false,
  aiMode: "",
  aiNote: "",
  aiMatches: [],
  abortCtrl: null,
};

const nrCitesSearchState = {
  sourceFilter: "all",
  citedOnly: false,
  query: "",
  aiLoading: false,
  aiMode: "",
  aiNote: "",
  aiMatches: [],
  abortCtrl: null,
};

const _citeJumpCursor = new Map();

function resetSourcesSearchState() {
  if (sourcesSearchState.abortCtrl) {
    try { sourcesSearchState.abortCtrl.abort(); } catch (_e) {}
    sourcesSearchState.abortCtrl = null;
  }
  sourcesSearchState.query = "";
  sourcesSearchState.citedOnly = false;
  sourcesSearchState.aiLoading = false;
  sourcesSearchState.aiMode = "";
  sourcesSearchState.aiNote = "";
  sourcesSearchState.aiMatches = [];
  _citeJumpCursor.clear();
  const inp = document.getElementById("sources-search-input");
  if (inp) inp.value = "";
  renderSourcesAiBanner();
}

function resetNoteCitationsSearchState() {
  if (nrCitesSearchState.abortCtrl) {
    try { nrCitesSearchState.abortCtrl.abort(); } catch (_e) {}
    nrCitesSearchState.abortCtrl = null;
  }
  nrCitesSearchState.sourceFilter = "all";
  nrCitesSearchState.citedOnly = false;
  nrCitesSearchState.query = "";
  nrCitesSearchState.aiLoading = false;
  nrCitesSearchState.aiMode = "";
  nrCitesSearchState.aiNote = "";
  nrCitesSearchState.aiMatches = [];
  const inp = document.getElementById("nr-cites-search-input");
  if (inp) inp.value = "";
  renderNoteCitationsAiBanner();
}

function getCitedIndicesFromMarkdownList(mdStrings) {
  const cited = new Set();
  const re = /\[(\d+)\](?!\()/g;
  for (const s of mdStrings || []) {
    const raw = String(s || "");
    let m;
    while ((m = re.exec(raw)) !== null) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) cited.add(n);
    }
  }
  return cited;
}

function parseCitationFilterQuery(rawQ) {
  const q = String(rawQ || "").trim();
  if (!q) return { directCiteIndex: -1, explicitIndex: false, tokens: [], highlightTokens: [] };
  const explicitM = q.match(/^(?:[#\[\(第]|原帖\s*#?)\s*(\d{1,3})\s*(?:[\]\)篇号条])?$/);
  if (explicitM) {
    return { directCiteIndex: Number(explicitM[1]), explicitIndex: true, tokens: [], highlightTokens: [] };
  }
  const suffixM = q.match(/^(\d{1,3})\s*(?:[\]\)篇号条])$/);
  if (suffixM) {
    return { directCiteIndex: Number(suffixM[1]), explicitIndex: true, tokens: [], highlightTokens: [] };
  }
  const bareNumM = q.match(/^(\d{1,3})$/);
  if (bareNumM) {
    return { directCiteIndex: Number(bareNumM[1]), explicitIndex: false, tokens: [q.toLowerCase()], highlightTokens: [q] };
  }
  const tokens = Array.from(
    new Set(
      q
        .toLowerCase()
        .split(/[\s,，;；]+/)
        .map((x) => x.trim())
        .filter(Boolean)
    )
  );
  const highlightTokens = tokens.map((tk) => (tk.startsWith("@") && tk.length > 1 ? tk.slice(1) : tk)).filter(Boolean);
  return { directCiteIndex: -1, explicitIndex: false, tokens, highlightTokens };
}

function filterCitationsLocally(citations, rawQuery) {
  const list = Array.isArray(citations) ? citations : [];
  const parsed = parseCitationFilterQuery(rawQuery);
  if (parsed.directCiteIndex > 0) {
    const exactHits = list.filter((c) => Number(c && c.index) === parsed.directCiteIndex);
    if (parsed.explicitIndex || exactHits.length > 0) {
      return {
        items: exactHits,
        highlightTokens: [],
      };
    }
    // Bare numeric query (e.g. "10" for "10C / 10μm") when citation [10] doesn't exist -> fall through to full-text search!
  }
  if (!parsed.tokens.length) {
    return { items: list, highlightTokens: [] };
  }
  const matched = list.filter((c) => {
    if (!c) return false;
    const authorLow = stripInlineHighlightTags(c.reply_author || "").toLowerCase();
    const contentLow = String(c.reply_content || "").toLowerCase();
    const fullBlob = `${c.index || ""} ${c.forum_name || ""} ${stripInlineHighlightTags(c.thread_title || "")} ${c.floor_label || ""} ${authorLow} ${contentLow} ${c.direct_url || ""} ${c.thread_url || ""}`.toLowerCase();
    return parsed.tokens.every((tk) => {
      if (tk.startsWith("@") && tk.length > 1) {
        const aName = tk.slice(1);
        return authorLow.includes(aName) || contentLow.includes(`@${aName}`) || contentLow.includes(aName);
      }
      return fullBlob.includes(tk);
    });
  });
  return { items: matched, highlightTokens: parsed.highlightTokens };
}

function highlightTextNodesSafe(rootEl, tokens) {
  if (!rootEl || !Array.isArray(tokens) || !tokens.length) return null;
  if (typeof document.createTextNode !== "function" || typeof document.createElement !== "function") return null;
  const escaped = tokens
    .filter((t) => t && t.length >= 1)
    .sort((a, b) => b.length - a.length)
    .slice(0, 6)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!escaped.length) return null;
  let re;
  try {
    re = new RegExp(`(${escaped.join("|")})`, "gi");
  } catch (_e) {
    return null;
  }

  const skipTags = new Set(["CODE", "PRE", "A", "BUTTON", "SCRIPT", "STYLE", "MARK"]);
  let firstMark = null;
  const walk = (node) => {
    if (!node || !node.childNodes || !node.childNodes.length) return;
    const kids = Array.from(node.childNodes);
    for (const child of kids) {
      if (child.nodeType === 3) {
        const txt = String(child.nodeValue || "");
        re.lastIndex = 0;
        if (!re.test(txt)) continue;
        re.lastIndex = 0;
        const frag = typeof document.createDocumentFragment === "function" ? document.createDocumentFragment() : null;
        let lastIdx = 0;
        let m;
        const nodesToInsert = [];
        while ((m = re.exec(txt)) !== null) {
          if (m.index > lastIdx) nodesToInsert.push(document.createTextNode(txt.slice(lastIdx, m.index)));
          const mk = document.createElement("mark");
          mk.textContent = m[0];
          if (!firstMark) firstMark = mk;
          nodesToInsert.push(mk);
          lastIdx = m.index + m[0].length;
          if (m[0].length === 0) break;
        }
        if (lastIdx < txt.length) nodesToInsert.push(document.createTextNode(txt.slice(lastIdx)));
        if (frag && child.parentNode) {
          nodesToInsert.forEach((n) => frag.appendChild(n));
          child.parentNode.replaceChild(frag, child);
        }
      } else if (child.nodeType === 1 && !skipTags.has(String(child.tagName || "").toUpperCase())) {
        walk(child);
      }
    }
  };
  walk(rootEl);
  return firstMark;
}

function citationToThreadObject(c) {
  const raw = String((c && c.reply_content) || "").trim();
  const cleanAuthor = stripInlineHighlightTags((c && c.reply_author) || "").trim();
  const cleanTitle = stripInlineHighlightTags((c && c.thread_title) || "原帖详情").trim();
  const replies = [];
  const markerRe = /(?:^|\n)(?:【((?:热评|评论|高赞回答|回答|楼层)[^】\n]{0,40})】|###\s+([^\n]{1,60}))\s*\n?/g;
  const splits = [];
  let m;
  while ((m = markerRe.exec(raw)) !== null) {
    splits.push({ start: m.index, end: m.index + m[0].length, label: String(m[1] || m[2] || "评论").trim() });
  }
  if (splits.length > 0) {
    const headTxt = raw.slice(0, splits[0].start).trim();
    if (headTxt) {
      replies.push({ floor_label: c.floor_label || "主楼/正文", author: cleanAuthor, content: headTxt });
    }
    for (let i = 0; i < splits.length; i++) {
      const seg = raw.slice(splits[i].end, i + 1 < splits.length ? splits[i + 1].start : raw.length).trim();
      if (!seg) continue;
      const lbl = splits[i].label;
      const atM = lbl.match(/@([^\s·(（)）]+)/);
      replies.push({
        floor_label: lbl.replace(/\s*·\s*@[^\s·(（)）]+/, "").trim() || `评论 #${i + 1}`,
        author: atM ? atM[1] : "",
        content: seg,
      });
    }
  } else {
    replies.push({
      floor_label: (c && c.floor_label) || "正文与评论",
      author: cleanAuthor,
      content: raw || cleanTitle,
    });
  }
  return {
    id: `cite_${(c && c.index) || Date.now()}`,
    forum_name: (c && c.forum_name) || "检索原帖",
    title: cleanTitle,
    url: (c && (c.direct_url || c.thread_url)) || "",
    author: cleanAuthor,
    question_content: "",
    replies,
    is_starred: 0,
    collected_at: "",
  };
}

function collectCiteRefButtons(roots, citeNum) {
  const sel = `.cite-ref[data-cite="${citeNum}"]`;
  const all = [];
  for (const r of roots) {
    if (!r) continue;
    if (typeof r.querySelectorAll === "function") {
      const found = Array.from(r.querySelectorAll(sel));
      if (found.length > 0) {
        all.push(...found);
        continue;
      }
    }
    if (typeof r.querySelector === "function") {
      const single = r.querySelector(sel);
      if (single) all.push(single);
    }
  }
  return all;
}

function jumpFromCitationToAnswer(citeNum, targetContext = "qa") {
  const num = Number(citeNum);
  if (!Number.isInteger(num) || num <= 0) return false;
  const cursorKey = `${targetContext}:${num}`;

  if (targetContext === "note") {
    const viewBody = document.getElementById("nr-view-body");
    const mdBox = document.getElementById("nr-rendered-md");
    const ftBox = document.getElementById("nr-followup-turns");
    const hits = collectCiteRefButtons([mdBox, ftBox], num);
    if (!hits.length || !viewBody) {
      showToast(`当前笔记正文中暂未出现 [${num}] 号引用角标`);
      return false;
    }
    const nextIdx = ((_citeJumpCursor.has(cursorKey) ? _citeJumpCursor.get(cursorKey) : -1) + 1) % hits.length;
    _citeJumpCursor.set(cursorKey, nextIdx);
    const hitBtn = hits[nextIdx];
    const block = (hitBtn.closest && hitBtn.closest("p, li, tr, blockquote, h2, h3, .nr-turn-block")) || hitBtn;
    requestAnimationFrame(() => {
      if (typeof viewBody.scrollTo === "function" && typeof viewBody.getBoundingClientRect === "function" && typeof block.getBoundingClientRect === "function") {
        const vRect = viewBody.getBoundingClientRect();
        const bRect = block.getBoundingClientRect();
        viewBody.scrollTo({ top: Math.max(0, viewBody.scrollTop + (bRect.top - vRect.top) - 24), behavior: "smooth" });
      } else if (typeof block.scrollIntoView === "function") {
        block.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      block.classList.remove("turn-jump-flash");
      void block.offsetWidth;
      block.classList.add("turn-jump-flash");
      setTimeout(() => block.classList.remove("turn-jump-flash"), 1600);
    });
    if (hits.length > 1) {
      showToast(`已定位到 [${num}] 的第 ${nextIdx + 1} / ${hits.length} 处引用`);
    }
    return true;
  }

  ensureMobileAnswerViewVisible();
  const turnsContainer = document.getElementById("turns-container");
  const hits = collectCiteRefButtons([turnsContainer], num);
  if (!hits.length) {
    showToast(`当前综合解答正文中暂未出现 [${num}] 号引用角标`);
    return false;
  }
  const nextIdx = ((_citeJumpCursor.has(cursorKey) ? _citeJumpCursor.get(cursorKey) : -1) + 1) % hits.length;
  _citeJumpCursor.set(cursorKey, nextIdx);
  const hitBtn = hits[nextIdx];
  const block = (hitBtn.closest && hitBtn.closest("p, li, tr, blockquote, h2, h3, .turn-block")) || hitBtn;
  scrollToElementInAnswerPane(block, block);
  if (hits.length > 1) {
    showToast(`已定位到 [${num}] 的第 ${nextIdx + 1} / ${hits.length} 处引用`);
  }
  return true;
}

function buildRefCard(
  c,
  {
    origin = "self",
    cardIdPrefix = "floor-card-",
    showExcerptBtn = true,
    highlightTokens = [],
    aiMatch = null,
    isCitedInAnswer = false,
    reverseTarget = "qa",
  } = {}
) {
  const div = document.createElement("div");
  div.className = `ref-card${aiMatch ? " ai-hit" : ""}`;
  div.id = `${cardIdPrefix}${c.index}`;

  const shortSource = (c.forum_name || "").split("·")[0].trim();
  const cleanAuthor = stripInlineHighlightTags(c.reply_author).trim();
  const cleanTitle = stripInlineHighlightTags(c.thread_title).trim();
  const metaParts = [shortSource, c.floor_label, cleanAuthor ? `@${cleanAuthor}` : "", c.votes].filter(Boolean);
  const metaText = metaParts.join(" · ");
  const targetUrl = c.direct_url || c.thread_url;
  const titleHtml = highlightTokens && highlightTokens.length ? highlightKeywordsSafe(cleanTitle, highlightTokens) : escapeHtml(cleanTitle);

  div.innerHTML = `
    <div class="ref-meta">
      <div class="ref-meta-left">
        <span class="ref-num">[${c.index}]</span>
        <span class="ref-meta-txt" title="${escapeHtml(metaText)}">${escapeHtml(metaText)}</span>
        ${c._isNewInTurn ? `<span class="new-turn-badge">本轮新增</span>` : ""}
        ${aiMatch ? `<span class="toc-ai-pill">AI 推荐</span>` : ""}
      </div>
      <button type="button" class="ref-link-btn">原文 ↗</button>
    </div>
    ${aiMatch && aiMatch.reason ? `<div class="ref-ai-reason">✨ 定位理由：${escapeHtml(aiMatch.reason)}</div>` : ""}
    <div class="ref-title">${titleHtml}</div>
    <div class="ref-body prose prose-compact">${renderRichMarkdown(c.reply_content, { enableCiteClicks: false })}</div>
    <div class="ref-foot">
      <div class="ref-foot-left">
        ${isCitedInAnswer ? `<button type="button" class="text-btn btn-ref-locate-ans" title="跳回正文查看 AI 在哪里引用了本条原帖">定位正文 ↖</button>` : ""}
        <button type="button" class="text-btn btn-ref-expand" title="展开全文并在当前原帖的评论楼层内搜索">展开全文</button>
      </div>
      <div class="ref-foot-right">
        ${showExcerptBtn ? `<button type="button" class="text-btn btn-excerpt">摘录至笔记</button>` : ""}
      </div>
    </div>
  `;

  const bodyEl = div.querySelector(".ref-body");
  if (bodyEl) bodyEl.scrollTop = 0;
  if (highlightTokens && highlightTokens.length && bodyEl) {
    const firstMark = highlightTextNodesSafe(bodyEl, highlightTokens);
    if (firstMark) {
      requestAnimationFrame(() => {
        if (typeof firstMark.offsetTop === "number" && bodyEl.scrollHeight > bodyEl.clientHeight + 4) {
          bodyEl.scrollTop = Math.max(0, firstMark.offsetTop - 36);
        }
      });
    }
  }

  div.querySelector(".ref-link-btn")?.addEventListener("click", () => openSourceUrl(targetUrl, origin));
  div.querySelector(".btn-ref-locate-ans")?.addEventListener("click", () => jumpFromCitationToAnswer(c.index, reverseTarget));
  div.querySelector(".btn-ref-expand")?.addEventListener("click", () => openThreadReader(citationToThreadObject(c)));

  if (showExcerptBtn) {
    div.querySelector(".btn-excerpt")?.addEventListener("click", () => {
      openQuickSaveNoteModal({
        modalTitle: "摘录原文至我的笔记",
        title: `${c.thread_title} (${c.floor_label})`,
        category: state.noteCategories[0] || "原文摘录",
        content: c.reply_content,
        comment: `摘自 ${c.forum_name}${c.reply_author ? " @" + c.reply_author : ""}`,
        source_name: c.forum_name,
        source_url: targetUrl,
        citations: [{ ...c, index: 1 }],
      });
    });
  }

  return div;
}

function shortSourceLabel(name) {
  const s = String(name || "数据源").trim();
  if (s.includes("Reddit ·")) return s.replace("Reddit · ", "");
  return s.split("·")[0].trim();
}

function renderSourcesAiBanner() {
  const banner = document.getElementById("sources-ai-banner");
  const aiBtn = document.getElementById("btn-sources-ai-search");
  if (aiBtn) {
    aiBtn.disabled = Boolean(sourcesSearchState.aiLoading);
    aiBtn.textContent = sourcesSearchState.aiLoading ? "定位中..." : "✨ AI 找";
  }
  if (!banner) return;
  if (sourcesSearchState.aiLoading) {
    banner.className = "toc-ai-status sources-ai-banner loading";
    banner.innerHTML = `<span><span class="spinner-xs" style="display:inline-block;vertical-align:middle;margin-right:6px;"></span>AI 正在检索当前原帖与全部评论...</span>`;
  } else if (sourcesSearchState.aiMatches.length > 0) {
    const lbl = sourcesSearchState.aiMode === "ai" ? "AI 语义命中" : "本地智能命中";
    banner.className = "toc-ai-status sources-ai-banner";
    banner.innerHTML = `
      <span>✨ ${lbl} ${sourcesSearchState.aiMatches.length} 篇原帖${sourcesSearchState.aiNote ? ` · ${escapeHtml(sourcesSearchState.aiNote)}` : ""}</span>
      <button type="button" class="text-btn btn-src-ai-reset" style="font-size:11.5px;color:#065f46;">显示全部</button>
    `;
    banner.querySelector(".btn-src-ai-reset")?.addEventListener("click", () => {
      resetSourcesSearchState();
      renderRightSourcesPane();
    });
  } else if (sourcesSearchState.aiNote) {
    banner.className = "toc-ai-status sources-ai-banner warn";
    banner.innerHTML = `
      <span>${escapeHtml(sourcesSearchState.aiNote)}</span>
      <button type="button" class="text-btn btn-src-ai-reset" style="font-size:11.5px;color:#92400e;">清除</button>
    `;
    banner.querySelector(".btn-src-ai-reset")?.addEventListener("click", () => {
      resetSourcesSearchState();
      renderRightSourcesPane();
    });
  } else {
    banner.className = "toc-ai-status sources-ai-banner hidden";
    banner.innerHTML = "";
  }
}

function getPlatformFilteredCitations(cites) {
  const fk = state.sourceFilterKey || "all";
  return (cites || []).filter((c) => {
    if (fk === "all") return true;
    if (fk.startsWith("id:") && c.forum_id != null) return `id:${c.forum_id}` === fk;
    const rec = (state.sourceReceipts || []).find((r) => (r.forum_id != null ? `id:${r.forum_id}` : `name:${r.forum_name}`) === fk);
    if (rec) return c.forum_name === rec.forum_name || shortSourceLabel(c.forum_name) === shortSourceLabel(rec.forum_name);
    return `name:${c.forum_name}` === fk;
  });
}

async function runSourcesAiSearch(queryOverride) {
  const inp = document.getElementById("sources-search-input");
  const q = String(queryOverride !== undefined ? queryOverride : inp ? inp.value : sourcesSearchState.query || "").trim();
  if (!q) {
    showToast("请先输入想在原帖与评论中查找的关键词或模糊描述");
    return { mode: "empty", matches: [] };
  }
  const citedSet = getCitedIndicesFromMarkdownList((state.turns || []).map((t) => t && t.markdown));
  const scoped = getPlatformFilteredCitations(state.activeCitations).filter((c) => !sourcesSearchState.citedOnly || citedSet.has(Number(c.index)));
  if (!scoped.length) {
    showToast("当前筛选范围内暂无原帖可检索");
    return { mode: "empty", matches: [] };
  }

  sourcesSearchState.query = q;
  if (inp && inp.value !== q) inp.value = q;
  if (sourcesSearchState.abortCtrl) {
    try { sourcesSearchState.abortCtrl.abort(); } catch (_e) {}
  }
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  sourcesSearchState.abortCtrl = ac;
  sourcesSearchState.aiLoading = true;
  sourcesSearchState.aiMatches = [];
  sourcesSearchState.aiNote = "";
  renderSourcesAiBanner();

  const candidates = scoped.slice(0, 50);
  const digests = candidates.map((c, idx) => {
    const cleanTitle = stripInlineHighlightTags(c.thread_title || "未命名原帖").trim();
    const cleanAuthor = stripInlineHighlightTags(c.reply_author || "").trim();
    const body = stripMarkdownNoise(c.reply_content || "");
    const excerpt = body.length <= 520 ? body : `${body.slice(0, 340)} … ${body.slice(-170)}`;
    return {
      index: idx,
      question: `[#${c.index} ${shortSourceLabel(c.forum_name || "来源")}] ${cleanTitle.slice(0, 140)}`,
      headings: [c.floor_label, cleanAuthor ? `@${cleanAuthor}` : "", c.votes].filter(Boolean),
      excerpt,
    };
  });

  try {
    const resp = await apiFetch("/api/locate-turn", {
      method: "POST",
      signal: ac ? ac.signal : undefined,
      body: JSON.stringify({
        query: q,
        turns: digests,
        scope: "sources",
        user_settings: buildUserSettingsPayload(),
      }),
    });
    if (sourcesSearchState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const valid = Array.isArray(resp && resp.matches)
      ? resp.matches
          .filter((m) => m && Number.isInteger(Number(m.index)) && candidates[Number(m.index)])
          .map((m) => ({
            citeIndex: Number(candidates[Number(m.index)].index),
            confidence: m.confidence || "medium",
            reason: String(m.reason || "与描述语义高度相关"),
          }))
      : [];
    sourcesSearchState.aiMode = (resp && resp.mode) || "ai";
    sourcesSearchState.aiMatches = valid;
    sourcesSearchState.aiNote =
      (resp && resp.note) || (valid.length === 0 ? "AI 未找到与该描述明显相关的原帖或评论，请换个说法试试" : "");
    return { mode: sourcesSearchState.aiMode, matches: valid };
  } catch (err) {
    if (err && err.name === "AbortError") return { mode: "aborted", matches: [] };
    if (sourcesSearchState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const fbRaw = localFuzzyScoreTurns(
      q,
      scoped.map((c) => ({
        question: `${c.forum_name || ""} ${stripInlineHighlightTags(c.thread_title || "")} ${stripInlineHighlightTags(c.reply_author || "")}`,
        markdown: c.reply_content || "",
      }))
    );
    const fb = fbRaw
      .filter((m) => scoped[m.index])
      .map((m) => ({
        citeIndex: Number(scoped[m.index].index),
        confidence: m.confidence,
        reason: m.reason,
      }));
    sourcesSearchState.aiMode = "local_fallback";
    sourcesSearchState.aiMatches = fb;
    sourcesSearchState.aiNote = fb.length
      ? "网络/模型暂不可用，已自动切换本地智能匹配"
      : "AI 定位暂不可用且本地未找到匹配原帖";
    return { mode: "local_fallback", matches: fb };
  } finally {
    if (sourcesSearchState.abortCtrl === ac) {
      sourcesSearchState.abortCtrl = null;
      sourcesSearchState.aiLoading = false;
      renderSourcesAiBanner();
      renderRightSourcesPane();
    }
  }
}

function renderSourceReceiptsBar() {
  const bar = document.getElementById("source-receipts-bar");
  const receipts = state.sourceReceipts || [];
  const totalCount = state.activeCitations.length;
  const citedSet = getCitedIndicesFromMarkdownList((state.turns || []).map((t) => t && t.markdown));
  const showCitedPill = citedSet.size > 0 && (citedSet.size < totalCount || sourcesSearchState.citedOnly);

  if (!receipts.length && !showCitedPill) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  bar.classList.remove("hidden");

  const pillsHtml = [
    `<button type="button" class="receipt-pill ${state.sourceFilterKey === "all" ? "active" : ""}" data-fkey="all">
      <span>全部</span><span class="rp-cnt">${totalCount}篇</span>
    </button>`,
    ...receipts.map((r) => {
      const fkey = r.forum_id != null ? `id:${r.forum_id}` : `name:${r.forum_name}`;
      const isZero = !r.pending && Number(r.count || 0) === 0;
      const activeCls = state.sourceFilterKey === fkey ? "active" : "";
      const zeroCls = isZero ? "zero" : "";
      const statusTxt = r.pending ? "检索中…" : `${r.count}篇`;
      const tip = r.pending
        ? `${r.forum_name}：正在实时检索（上限 ${r.target} 篇）`
        : `${r.forum_name}：检索到 ${r.count} 篇（设置上限 ${r.target || "-"} 篇）${r.note ? " · " + r.note : ""}`;
      return `<button type="button" class="receipt-pill ${activeCls} ${zeroCls}" data-fkey="${escapeHtml(fkey)}" title="${escapeHtml(tip)}">
        <span>${escapeHtml(shortSourceLabel(r.forum_name))}</span>
        <span class="rp-cnt">${statusTxt}</span>
      </button>`;
    }),
    ...(showCitedPill
      ? [
          `<button type="button" class="receipt-pill cited-pill ${sourcesSearchState.citedOnly ? "active" : ""}" data-cited-toggle="1" title="仅显示综合解答正文中通过 [n] 实际引用的原帖">
            <span>仅看正文引用</span><span class="rp-cnt">${citedSet.size}篇</span>
          </button>`,
        ]
      : []),
  ];

  bar.innerHTML = pillsHtml.join("");
  bar.querySelectorAll(".receipt-pill[data-fkey]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.sourceFilterKey = btn.dataset.fkey || "all";
      renderRightSourcesPane();
    });
  });
  bar.querySelector(".receipt-pill[data-cited-toggle]")?.addEventListener("click", () => {
    sourcesSearchState.citedOnly = !sourcesSearchState.citedOnly;
    renderRightSourcesPane();
  });
}

function renderRightSourcesPane() {
  renderSourceReceiptsBar();
  renderSourcesAiBanner();
  const list = document.getElementById("res-floors-list");
  list.innerHTML = "";
  const totalCount = state.activeCitations.length;
  const searchRowEl = document.getElementById("sources-search-row");
  if (searchRowEl) {
    searchRowEl.classList.toggle("hidden", totalCount === 0);
  }
  const mobBadge = document.getElementById("mob-sources-badge");
  if (mobBadge) mobBadge.textContent = String(totalCount);
  const reopenLbl = document.getElementById("btn-sources-reopen-label");
  if (reopenLbl) {
    reopenLbl.textContent =
      window.innerWidth <= 1024 ? `原帖 ${totalCount} 篇 ⌃` : `‹ 原帖 ${totalCount} 篇`;
  }

  const fk = state.sourceFilterKey || "all";
  if (fk !== "all") {
    const activeRec = (state.sourceReceipts || []).find(
      (r) => (r.forum_id != null ? `id:${r.forum_id}` : `name:${r.forum_name}`) === fk
    );
    if (activeRec && !activeRec.pending && Number(activeRec.count || 0) > 0 && activeRec.note) {
      const infoDiv = document.createElement("div");
      infoDiv.className = "zero-receipt-card";
      infoDiv.style.borderStyle = "solid";
      infoDiv.innerHTML = `<strong>${escapeHtml(activeRec.forum_name)}</strong> · ${escapeHtml(activeRec.note)}`;
      list.appendChild(infoDiv);
    }
  }

  const citedSet = getCitedIndicesFromMarkdownList((state.turns || []).map((t) => t && t.markdown));
  const platformScoped = getPlatformFilteredCitations(state.activeCitations).filter(
    (c) => !sourcesSearchState.citedOnly || citedSet.has(Number(c.index))
  );

  const aiMap = new Map((sourcesSearchState.aiMatches || []).map((m) => [Number(m.citeIndex), m]));
  let displayCites = [];
  let highlightTokens = [];
  const hasSearchFilter = Boolean(sourcesSearchState.query.trim() || sourcesSearchState.aiMatches.length || sourcesSearchState.citedOnly || fk !== "all");

  if (sourcesSearchState.aiMatches.length > 0) {
    const byIdx = new Map(platformScoped.map((c) => [Number(c.index), c]));
    displayCites = sourcesSearchState.aiMatches.map((m) => byIdx.get(Number(m.citeIndex))).filter(Boolean);
    highlightTokens = parseCitationFilterQuery(sourcesSearchState.query).highlightTokens;
  } else {
    const res = filterCitationsLocally(platformScoped, sourcesSearchState.query);
    displayCites = res.items;
    highlightTokens = res.highlightTokens;
  }

  const countEl = document.getElementById("res-floors-count");
  if (countEl) {
    countEl.textContent = hasSearchFilter && totalCount > 0 ? `命中 ${displayCites.length} / ${totalCount} 篇` : `${totalCount} 篇`;
  }

  displayCites.forEach((c) =>
    list.appendChild(
      buildRefCard(c, {
        origin: "self",
        highlightTokens,
        aiMatch: aiMap.get(Number(c.index)) || null,
        isCitedInAnswer: citedSet.has(Number(c.index)),
        reverseTarget: "qa",
      })
    )
  );

  if (displayCites.length === 0 && totalCount > 0 && (sourcesSearchState.query.trim() || sourcesSearchState.citedOnly || sourcesSearchState.aiMatches.length)) {
    const emptyDiv = document.createElement("div");
    emptyDiv.className = "zero-receipt-card";
    emptyDiv.style.textAlign = "center";
    emptyDiv.style.padding = "16px 12px";
    const qEsc = escapeHtml(sourcesSearchState.query.trim());
    emptyDiv.innerHTML = `
      <div style="margin-bottom:8px;">${qEsc ? `未在当前原帖与评论中找到字面包含「${qEsc}」的内容` : "当前筛选条件下暂无匹配原帖"}</div>
      <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
        ${qEsc ? `<button type="button" class="btn-dark btn-xs btn-src-try-ai">✨ 改用 AI 语义查找</button>` : ""}
        <button type="button" class="btn-light btn-xs btn-src-reset-all">显示全部原帖</button>
      </div>
    `;
    emptyDiv.querySelector(".btn-src-try-ai")?.addEventListener("click", () => runSourcesAiSearch(sourcesSearchState.query));
    emptyDiv.querySelector(".btn-src-reset-all")?.addEventListener("click", () => {
      state.sourceFilterKey = "all";
      resetSourcesSearchState();
      renderRightSourcesPane();
    });
    list.appendChild(emptyDiv);
    return;
  }

  // Always show explicit receipt cards for finished sources that returned 0 posts (never stay silent!)
  if (!sourcesSearchState.query.trim() && !sourcesSearchState.aiMatches.length && !sourcesSearchState.citedOnly) {
    const zeroReceipts = (state.sourceReceipts || []).filter((r) => {
      if (r.pending || Number(r.count || 0) > 0) return false;
      const rKey = r.forum_id != null ? `id:${r.forum_id}` : `name:${r.forum_name}`;
      return fk === "all" || fk === rKey;
    });

    zeroReceipts.forEach((zr) => {
      const zDiv = document.createElement("div");
      zDiv.className = "zero-receipt-card";
      zDiv.innerHTML = `<strong>【${escapeHtml(zr.forum_name)}】本次检索到 0 篇</strong><div>${escapeHtml(
        zr.note || "未命中与当前问题直接匹配的原帖"
      )}</div>`;
      list.appendChild(zDiv);
    });
  }
}

window.__WCF_SOURCES_AI_SEARCH__ = runSourcesAiSearch;
window.__WCF_RESET_SOURCES_SEARCH__ = resetSourcesSearchState;
window.__WCF_SET_SOURCES_CITED_ONLY__ = (v) => {
  sourcesSearchState.citedOnly = Boolean(v);
  renderRightSourcesPane();
};
window.__WCF_JUMP_CITE_TO_ANSWER__ = jumpFromCitationToAnswer;

function getCombinedConversationMarkdown(turnsOverride = null) {
  const turns = Array.isArray(turnsOverride) ? turnsOverride : state.turns;
  return turns
    .map((t, i) => (i === 0 ? `${t.markdown}` : `### 追问：${t.question}\n\n${t.markdown}`))
    .join("\n\n---\n\n");
}

function nowShortStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function parseTurnsFromMarkdown(mainQuestion, fullMd, createdAt = "") {
  const raw = String(fullMd || "");
  const fallbackMainQ = String(mainQuestion || "主回答").trim() || "主回答";
  if (!raw.trim()) {
    return [{ question: fallbackMainQ, markdown: "", created_at: createdAt || "", attachments: [] }];
  }
  // Strictly match our exact multi-turn serializer boundary so normal Markdown `---` dividers are NEVER split
  const splitRe = /(?:^|\r?\n)---\r?\n+###\s*追问(?:\s*#?\d+)?[：:]\s*([^\r\n]+)(?:\r?\n|$)/g;
  const matches = [];
  let m;
  while ((m = splitRe.exec(raw)) !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length, question: String(m[1] || "").trim() });
  }
  if (!matches.length) {
    return [{ question: fallbackMainQ, markdown: raw.trim(), created_at: createdAt || "", attachments: [] }];
  }
  const turns = [];
  const mainBody = raw.slice(0, matches[0].start).trim();
  turns.push({ question: fallbackMainQ, markdown: mainBody, created_at: createdAt || "", attachments: [] });
  for (let i = 0; i < matches.length; i++) {
    const segStart = matches[i].end;
    const segEnd = i + 1 < matches.length ? matches[i + 1].start : raw.length;
    turns.push({
      question: matches[i].question || `追问 #${i + 1}`,
      markdown: raw.slice(segStart, segEnd).trim(),
      created_at: "",
      attachments: [],
    });
  }
  return turns;
}

function parseTurnsFromRecord(record) {
  if (!record || typeof record !== "object") return [];
  if (Array.isArray(record.turns) && record.turns.length > 0) {
    return record.turns.map((t, idx) => ({
      question: String((t && t.question) || (idx === 0 ? record.question || "主回答" : `追问 #${idx}`)),
      markdown: String((t && t.markdown) || ""),
      created_at: String((t && t.created_at) || (idx === 0 ? record.created_at || "" : "")),
      attachments: Array.isArray(t && t.attachments) ? t.attachments : [],
    }));
  }
  return parseTurnsFromMarkdown(record.question || "主回答", record.ai_answer || "", record.created_at || "");
}

// ==================== COLLAPSIBLE FOLLOW-UP DIRECTORY, LOCAL SEARCH & AI LOCATOR ====================
const turnTocState = {
  open: false,
  query: "",
  aiLoading: false,
  aiMode: "",
  aiNote: "",
  aiMatches: [],
  abortCtrl: null,
  expandedTurns: new Set(),
  manuallyCollapsedMain: false,
};

function resetTurnTocState() {
  if (turnTocState.abortCtrl) {
    try { turnTocState.abortCtrl.abort(); } catch (_e) {}
    turnTocState.abortCtrl = null;
  }
  turnTocState.open = false;
  turnTocState.query = "";
  turnTocState.aiLoading = false;
  turnTocState.aiMode = "";
  turnTocState.aiNote = "";
  turnTocState.aiMatches = [];
  turnTocState.expandedTurns.clear();
  turnTocState.manuallyCollapsedMain = false;
  resetSourcesSearchState();
  const modal = document.getElementById("turn-toc-modal");
  if (modal) modal.classList.add("hidden");
  updateQaReadingNav();
}

const BOILERPLATE_SECTION_RE = /^(?:追问深度解答|深度追问解答|追问解答|综合解答)$/;

function filterBoilerplateHeadingEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length <= 1) return list;
  const filtered = list.filter((e) => !BOILERPLATE_SECTION_RE.test(String((e && e.title) || "").trim()));
  return filtered.length > 0 ? filtered : list;
}

function extractTurnHeadings(md) {
  const raw = [];
  const re = /^\s*#{2,3}\s+([^\r\n#]+)$/gm;
  let m;
  while ((m = re.exec(String(md || ""))) !== null) {
    const h = String(m[1] || "").replace(/\*\*|`/g, "").replace(/\[\d+\]/g, "").trim();
    if (h) raw.push({ title: h.slice(0, 56) });
    if (raw.length >= 24) break;
  }
  return filterBoilerplateHeadingEntries(raw).slice(0, 20).map((x) => x.title);
}

function annotateOverflowTables(rootEl) {
  const host = rootEl || document.getElementById("turns-container");
  if (!host || typeof host.querySelectorAll !== "function") return;
  const run = () => {
    host.querySelectorAll(".table-wrap").forEach((wrap) => {
      const overflows = Number(wrap.scrollWidth || 0) > Number(wrap.clientWidth || 0) + 8;
      let hint = wrap.querySelector(".table-scroll-hint");
      if (overflows) {
        if (!hint) {
          hint = document.createElement("div");
          hint.className = "table-scroll-hint";
          hint.setAttribute("aria-hidden", "true");
          hint.textContent = "← 左右滑动查看完整表格 →";
          wrap.insertBefore(hint, wrap.firstChild);
        }
      } else if (hint) {
        hint.remove();
      }
    });
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run);
  } else {
    run();
  }
}

function assignTurnSectionAnchors(rootEl) {
  const container = rootEl || document.getElementById("turns-container");
  if (!container || typeof container.querySelectorAll !== "function") return;
  container.querySelectorAll(".turn-block").forEach((blk, fallbackIdx) => {
    const tIdx = blk.dataset && blk.dataset.turnIdx !== undefined ? Number(blk.dataset.turnIdx) : fallbackIdx;
    const prose = blk.querySelector && blk.querySelector(".turn-prose");
    if (!prose || typeof prose.querySelectorAll !== "function") return;
    const headings = Array.from(prose.querySelectorAll("h2, h3"));
    headings.forEach((hEl, sIdx) => {
      hEl.id = `turn-${tIdx}-sec-${sIdx}`;
    });
  });
  annotateOverflowTables(container);
}

function getTurnSubHeadings(turn, turnIdx) {
  const blk = document.getElementById(`turn-block-${turnIdx}`);
  const prose = blk && blk.querySelector ? blk.querySelector(".turn-prose") : null;
  if (prose && typeof prose.querySelectorAll === "function") {
    const domHs = Array.from(prose.querySelectorAll("h2, h3"))
      .map((el, sIdx) => ({
        sIdx,
        title: String(el.textContent || "").replace(/\[\d+\]/g, "").trim().slice(0, 56),
      }))
      .filter((x) => x.title);
    if (domHs.length > 0) return filterBoilerplateHeadingEntries(domHs).slice(0, 20);
  }
  const mdRaw = [];
  const re = /^\s*#{2,3}\s+([^\r\n#]+)$/gm;
  let m;
  let sIdx = 0;
  while ((m = re.exec(String((turn && turn.markdown) || ""))) !== null) {
    const title = String(m[1] || "").replace(/\*\*|`/g, "").replace(/\[\d+\]/g, "").trim().slice(0, 56);
    if (title) mdRaw.push({ sIdx, title });
    sIdx++;
    if (mdRaw.length >= 24) break;
  }
  return filterBoilerplateHeadingEntries(mdRaw).slice(0, 20);
}

function buildTurnHeaderHtml(turn, idx, opts = {}) {
  const totalTurns = Number(opts.totalTurns || (state.turns ? state.turns.length : 1));
  const followCount = Math.max(0, totalTurns - 1);
  const shortTime = turn && turn.created_at ? String(turn.created_at).slice(5, 16) : "";
  if (idx === 0) {
    const mainBadge = opts.mainBadgeLabel || "主回答";
    const tocLabel = followCount > 0 ? `追问目录 (${followCount})` : "对话目录";
    return `
      <div class="turn-head-row main-turn-head">
        <div class="turn-head-title-col">
          <div class="turn-q-row">
            <span class="turn-q-badge main-badge">${escapeHtml(mainBadge)}</span>
            ${shortTime ? `<span class="turn-q-time">${escapeHtml(shortTime)}</span>` : ""}
          </div>
          <h2 class="answer-heading">${escapeHtml(turn.question || "主回答")}</h2>
        </div>
        <button type="button" id="btn-turn-toc-toggle" class="toc-toggle-pill ${followCount > 0 ? "has-followups" : ""} ${turnTocState.open ? "open" : ""}" aria-expanded="${turnTocState.open ? "true" : "false"}" title="展开或收起追问目录、本地搜索与 AI 定位">
          <span aria-hidden="true">📑</span>
          <span id="turn-toc-toggle-label">${escapeHtml(tocLabel)}</span>
          <span class="toc-chevron" aria-hidden="true">▾</span>
        </button>
      </div>
      <div id="turn-toc-panel" class="turn-toc-panel ${turnTocState.open ? "" : "hidden"}"></div>
    `;
  }
  return `
    <div class="turn-head-row sub-turn-head">
      <div class="turn-q-row">
        <span class="turn-q-badge">追问 #${idx}</span>
        ${shortTime ? `<span class="turn-q-time">${escapeHtml(shortTime)}</span>` : ""}
      </div>
      <button type="button" class="toc-mini-btn btn-open-turn-toc" title="打开追问目录快速搜索或跳转">📑 目录${followCount > 0 ? ` (${followCount})` : ""}</button>
    </div>
    <h2 class="answer-heading">${escapeHtml(turn.question || `追问 #${idx}`)}</h2>
  `;
}

function highlightKeywordsSafe(text, tokens) {
  const safe = escapeHtml(String(text || ""));
  if (!tokens || !tokens.length) return safe;
  const escaped = tokens
    .filter((t) => t && t.length >= 1)
    .sort((a, b) => b.length - a.length)
    .slice(0, 6)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!escaped.length) return safe;
  try {
    return safe.replace(new RegExp(`(${escaped.join("|")})`, "gi"), "<mark>$1</mark>");
  } catch (_e) {
    return safe;
  }
}

function filterTurnsLocally(turns, rawQuery) {
  const list = Array.isArray(turns) ? turns : [];
  const q = String(rawQuery || "").trim();
  const qLow = q.toLowerCase();
  if (!qLow) {
    return list.map((t, idx) => ({ index: idx, turn: t, snippetHtml: "", score: 1, directIdxHit: false }));
  }

  const idxMatch = qLow.match(/^(?:#|第|追问\s*#?)?\s*(\d{1,3})\s*(?:次|轮|条)?$/);
  const directIdx = idxMatch ? Number(idxMatch[1]) : -1;
  const tokens = Array.from(
    new Set(
      qLow
        .split(/[\s,，。！？、;；:：/|]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );

  const hits = [];
  list.forEach((t, idx) => {
    const qText = String((t && t.question) || "");
    const mdText = String((t && t.markdown) || "").replace(/[#*`>|]/g, " ").replace(/\s+/g, " ").trim();
    const qTextLow = qText.toLowerCase();
    const mdLow = mdText.toLowerCase();

    let score = 0;
    let directIdxHit = false;
    if (directIdx >= 0 && idx === directIdx) {
      score += 100;
      directIdxHit = true;
    }
    if (qTextLow.includes(qLow)) score += 30;
    if (mdLow.includes(qLow)) score += 16;

    let firstPos = mdLow.indexOf(qLow);
    let matchedTkCount = 0;
    for (const tk of tokens) {
      const inQ = qTextLow.includes(tk);
      const posM = mdLow.indexOf(tk);
      if (inQ || posM >= 0) {
        matchedTkCount++;
        score += inQ ? 8 : 4;
        if (firstPos < 0 && posM >= 0) firstPos = posM;
      }
    }

    if (score > 0 || (tokens.length > 0 && matchedTkCount === tokens.length)) {
      let snippetHtml = "";
      if (firstPos >= 0 && mdText) {
        const start = Math.max(0, firstPos - 26);
        const end = Math.min(mdText.length, firstPos + 76);
        const rawSnip = `${start > 0 ? "…" : ""}${mdText.slice(start, end)}${end < mdText.length ? "…" : ""}`;
        snippetHtml = highlightKeywordsSafe(rawSnip, tokens);
      }
      hits.push({ index: idx, turn: t, snippetHtml, score, directIdxHit });
    }
  });

  hits.sort((a, b) => b.score - a.score || a.index - b.index);
  return hits;
}

function localFuzzyScoreTurns(rawQuery, turns) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q || !Array.isArray(turns) || !turns.length) return [];
  const cjk = q.replace(/[^\u4e00-\u9fff]/g, "");
  const bigrams = [];
  for (let i = 0; i < cjk.length - 1; i++) bigrams.push(cjk.slice(i, i + 2));
  const uniqBg = Array.from(new Set(bigrams));
  const tokens = Array.from(new Set(q.split(/[\s,，。！？、;；:：/|]+/).filter((x) => x.length >= 2)));
  const out = [];
  turns.forEach((t, idx) => {
    const qLow = String((t && t.question) || "").toLowerCase();
    const mLow = String((t && t.markdown) || "").toLowerCase();
    let score = 0;
    let inQ = false;
    for (const tk of tokens) {
      if (qLow.includes(tk)) { score += 6; inQ = true; }
      if (mLow.includes(tk)) score += 3;
    }
    for (const bg of uniqBg) {
      if (qLow.includes(bg)) { score += 3; inQ = true; }
      if (mLow.includes(bg)) score += 1.2;
    }
    if (score > 0) {
      out.push({
        index: idx,
        confidence: score >= 10 ? "high" : "medium",
        reason: inQ ? "提问主题与描述高度相关（本地智能匹配）" : "解答正文内容包含相关细节（本地智能匹配）",
        score,
      });
    }
  });
  out.sort((a, b) => b.score - a.score || a.index - b.index);
  return out.slice(0, 4).map(({ index, confidence, reason }) => ({ index, confidence, reason }));
}

function closeTurnTocOverlaysBeforeJump() {
  const modal = document.getElementById("turn-toc-modal");
  if (modal) modal.classList.add("hidden");
  if (window.innerWidth <= 1024 && turnTocState.open) {
    turnTocState.open = false;
    refreshTurnTocUi();
  }
}

function ensureMobileAnswerViewVisible() {
  if (window.innerWidth <= 1024) {
    if (typeof window.__WCF_SET_MOBILE_SHEET__ === "function") {
      window.__WCF_SET_MOBILE_SHEET__("closed");
    }
    const ansTabBtn = document.getElementById("btn-mob-tab-answer");
    if (ansTabBtn && !ansTabBtn.classList.contains("active") && typeof ansTabBtn.click === "function") {
      ansTabBtn.click();
    }
  }
}

function scrollToElementInAnswerPane(scrollTarget, flashEl) {
  if (!scrollTarget) return;
  const performScroll = () => {
    const ap = document.getElementById("answer-pane");
    const qaNav = document.getElementById("qa-reading-nav");
    const navH = qaNav && !qaNav.classList.contains("hidden") ? qaNav.offsetHeight || 38 : 0;
    if (window.innerWidth > 1024 && ap && ap.scrollHeight > ap.clientHeight + 2 && typeof ap.getBoundingClientRect === "function" && typeof scrollTarget.getBoundingClientRect === "function") {
      const aRect = ap.getBoundingClientRect();
      const tRect = scrollTarget.getBoundingClientRect();
      ap.scrollTo({ top: Math.max(0, ap.scrollTop + (tRect.top - aRect.top) - navH - 14), behavior: "smooth" });
    } else if (typeof window.scrollTo === "function" && typeof scrollTarget.getBoundingClientRect === "function") {
      const topbar = document.querySelector(".topbar");
      const mobTabs = document.getElementById("mobile-reading-tabs");
      const actBanner = document.getElementById("active-task-banner");
      let offset = (topbar && topbar.offsetHeight) || 56;
      if (mobTabs && !mobTabs.classList.contains("hidden")) offset += mobTabs.offsetHeight || 42;
      if (actBanner && !actBanner.classList.contains("hidden")) offset += actBanner.offsetHeight || 38;
      offset += navH;
      const topPos = Math.max(0, (window.scrollY || 0) + scrollTarget.getBoundingClientRect().top - offset - 12);
      window.scrollTo({ top: topPos, behavior: "smooth" });
    } else if (typeof scrollTarget.scrollIntoView === "function") {
      scrollTarget.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    const hl = flashEl || scrollTarget;
    if (hl && hl.classList) {
      hl.classList.remove("turn-jump-flash");
      void hl.offsetWidth;
      hl.classList.add("turn-jump-flash");
      setTimeout(() => hl.classList.remove("turn-jump-flash"), 1500);
    }
    setTimeout(updateQaReadingNav, 260);
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(performScroll);
  } else {
    performScroll();
  }
}

function jumpToTurn(turnIdx, highlightQuery = "") {
  const idx = Number(turnIdx);
  if (!Number.isInteger(idx) || idx < 0) return false;

  closeTurnTocOverlaysBeforeJump();
  ensureMobileAnswerViewVisible();

  const targetEl = document.getElementById(`turn-block-${idx}`);
  if (!targetEl) return false;

  // Optional: if user searched a non-numeric keyword, check for matching child paragraph inside target turn
  let scrollTarget = targetEl;
  const cleanQ = String(highlightQuery || "").trim().toLowerCase();
  if (cleanQ && !/^(?:#|第|追问\s*#?)?\s*\d+\s*(?:次|轮|条)?$/.test(cleanQ)) {
    const prose = targetEl.querySelector && targetEl.querySelector(".turn-prose");
    if (prose && typeof prose.querySelectorAll === "function") {
      const blocks = Array.from(prose.querySelectorAll("h2, h3, h4, p, li, tr"));
      const hitEl = blocks.find((el) => String(el.textContent || "").toLowerCase().includes(cleanQ));
      if (hitEl) scrollTarget = hitEl;
    }
  }

  scrollToElementInAnswerPane(scrollTarget, targetEl);
  return true;
}

function jumpToTurnSection(turnIdx, secIdx) {
  const tIdx = Number(turnIdx);
  const sIdx = Number(secIdx);
  if (!Number.isInteger(tIdx) || tIdx < 0) return false;
  closeTurnTocOverlaysBeforeJump();
  ensureMobileAnswerViewVisible();
  assignTurnSectionAnchors();
  const secEl = document.getElementById(`turn-${tIdx}-sec-${sIdx}`);
  const fallbackEl = document.getElementById(`turn-block-${tIdx}`);
  const target = secEl || fallbackEl;
  if (!target) return false;
  scrollToElementInAnswerPane(target, target);
  return true;
}

function jumpToQaSpecial(kind) {
  closeTurnTocOverlaysBeforeJump();
  if (kind === "top") {
    ensureMobileAnswerViewVisible();
    const ap = document.getElementById("answer-pane");
    if (window.innerWidth > 1024 && ap && ap.scrollHeight > ap.clientHeight + 2) {
      ap.scrollTo({ top: 0, behavior: "smooth" });
    } else if (ap && typeof ap.getBoundingClientRect === "function" && typeof window.scrollTo === "function") {
      const topbar = document.querySelector(".topbar");
      const mobTabs = document.getElementById("mobile-reading-tabs");
      let off = (topbar && topbar.offsetHeight) || 56;
      if (mobTabs && !mobTabs.classList.contains("hidden")) off += mobTabs.offsetHeight || 42;
      const topPos = Math.max(0, (window.scrollY || 0) + ap.getBoundingClientRect().top - off - 6);
      window.scrollTo({ top: topPos, behavior: "smooth" });
    } else if (typeof window.scrollTo === "function") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
    setTimeout(updateQaReadingNav, 260);
    return true;
  }
  if (kind === "followup") {
    ensureMobileAnswerViewVisible();
    const fb = document.getElementById("followup-box");
    const fi = document.getElementById("followup-input");
    if (fb) {
      fb.classList.remove("hidden");
      scrollToElementInAnswerPane(fb, fb);
    }
    if (fi && typeof fi.focus === "function" && window.innerWidth > 768) {
      setTimeout(() => fi.focus(), 220);
    }
    return Boolean(fb);
  }
  if (kind === "sources") {
    if (window.innerWidth <= 1024) {
      const srcBtn = document.getElementById("btn-mob-tab-sources");
      if (srcBtn && typeof srcBtn.click === "function") {
        srcBtn.click();
        return true;
      }
      if (typeof window.__WCF_SET_MOBILE_SHEET__ === "function") {
        window.__WCF_SET_MOBILE_SHEET__("full");
        return true;
      }
    } else {
      const grid = document.getElementById("qa-result-grid");
      if (grid && grid.classList.contains("sources-collapsed") && typeof window.__WCF_SET_SOURCES_COLLAPSED__ === "function") {
        window.__WCF_SET_SOURCES_COLLAPSED__(false, false);
      }
      const sp = document.getElementById("sources-pane");
      if (sp) {
        sp.classList.remove("turn-jump-flash");
        void sp.offsetWidth;
        sp.classList.add("turn-jump-flash");
        setTimeout(() => sp.classList.remove("turn-jump-flash"), 1200);
      }
      return true;
    }
  }
  return false;
}

let _qaNavRaf = false;
function scheduleQaReadingNavUpdate() {
  if (_qaNavRaf) return;
  _qaNavRaf = true;
  const run = () => {
    _qaNavRaf = false;
    updateQaReadingNav();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else run();
}

function updateQaReadingNav() {
  const nav = document.getElementById("qa-reading-nav");
  if (!nav) return;
  const grid = document.getElementById("qa-result-grid");
  const ap = document.getElementById("answer-pane");
  const turns = Array.isArray(state.turns) ? state.turns : [];
  const qaTabActive = document.getElementById("tab-qa") ? document.getElementById("tab-qa").classList.contains("active") : true;
  const gridVisible = Boolean(grid && !grid.classList.contains("hidden") && qaTabActive);
  const inMobSources = Boolean(window.innerWidth <= 1024 && grid && grid.classList.contains("mob-view-sources"));

  if (!gridVisible || !turns.length || inMobSources) {
    nav.classList.add("hidden");
    return;
  }
  nav.classList.remove("hidden");

  // Update TOC chip count label
  const tocChip = document.getElementById("btn-qa-nav-toc");
  if (tocChip) {
    const followCount = Math.max(0, turns.length - 1);
    const mainHs = getTurnSubHeadings(turns[0], 0);
    if (followCount > 0) tocChip.textContent = `📑 目录 (${followCount})`;
    else if (mainHs.length > 0) tocChip.textContent = `📑 目录 (${mainHs.length}节)`;
    else tocChip.textContent = "📑 目录";
  }

  // Update 2px reading progress fill
  const fill = document.getElementById("qa-reading-progress-fill");
  const isDeskInner = Boolean(window.innerWidth > 1024 && ap && ap.scrollHeight > ap.clientHeight + 2);
  let pct = 0;
  if (isDeskInner) {
    pct = Math.min(100, Math.max(0, Math.round((ap.scrollTop / Math.max(1, ap.scrollHeight - ap.clientHeight)) * 100)));
  } else if (ap && typeof ap.getBoundingClientRect === "function") {
    const topbar = document.querySelector(".topbar");
    const mobTabs = document.getElementById("mobile-reading-tabs");
    const stickyH = ((topbar && topbar.offsetHeight) || 56) + (mobTabs && !mobTabs.classList.contains("hidden") ? mobTabs.offsetHeight || 42 : 0);
    const rect = ap.getBoundingClientRect();
    const viewH = window.innerHeight || 720;
    const totalScrollable = Math.max(1, (ap.scrollHeight || rect.height || 1) - Math.max(180, viewH - stickyH));
    const scrolled = Math.max(0, stickyH - rect.top);
    pct = Math.min(100, Math.max(0, Math.round((scrolled / totalScrollable) * 100)));
  }
  if (fill) fill.style.width = `${pct}%`;

  // Scroll-Spy active Turn + H2/H3 Section heading
  const locEl = document.getElementById("qa-nav-loc-text");
  if (!locEl) return;
  const container = document.getElementById("turns-container");
  const blocks = container && typeof container.querySelectorAll === "function" ? Array.from(container.querySelectorAll(".turn-block")) : [];
  if (!blocks.length) {
    locEl.textContent = turns[0] ? `主回答 · ${String(turns[0].question || "").slice(0, 28)}` : "主回答";
    return;
  }

  const navH = nav.offsetHeight || 38;
  let anchorY = navH + 28;
  if (isDeskInner && ap && typeof ap.getBoundingClientRect === "function") {
    anchorY = ap.getBoundingClientRect().top + navH + 28;
  } else {
    const topbar = document.querySelector(".topbar");
    const mobTabs = document.getElementById("mobile-reading-tabs");
    const topH = (topbar && topbar.offsetHeight) || 56;
    const mobH = mobTabs && !mobTabs.classList.contains("hidden") ? mobTabs.offsetHeight || 42 : 0;
    anchorY = topH + mobH + navH + 28;
  }

  let activeBlock = blocks[0];
  let activeIdx = 0;
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i];
    if (typeof blk.getBoundingClientRect !== "function") continue;
    const top = blk.getBoundingClientRect().top;
    if (top <= anchorY) {
      activeBlock = blk;
      activeIdx = blk.dataset && blk.dataset.turnIdx !== undefined ? Number(blk.dataset.turnIdx) : i;
    } else {
      break;
    }
  }

  let activeSecTitle = "";
  const prose = activeBlock && activeBlock.querySelector ? activeBlock.querySelector(".turn-prose") : null;
  if (prose && typeof prose.querySelectorAll === "function") {
    const hList = Array.from(prose.querySelectorAll("h2, h3"));
    for (let i = 0; i < hList.length; i++) {
      const h = hList[i];
      if (typeof h.getBoundingClientRect !== "function") continue;
      if (h.getBoundingClientRect().top <= anchorY + 14) {
        activeSecTitle = String(h.textContent || "").replace(/\[\d+\]/g, "").trim();
      } else {
        break;
      }
    }
  }

  const turnObj = turns[activeIdx] || turns[0];
  const prefix = activeIdx === 0 ? "主回答" : `追问 #${activeIdx}`;
  if (activeSecTitle) {
    locEl.textContent = `${prefix} · ${activeSecTitle}`;
  } else if (turnObj && turnObj.question) {
    locEl.textContent = `${prefix} · ${String(turnObj.question).trim()}`;
  } else {
    locEl.textContent = prefix;
  }
}

function renderTurnTocListOnly(containerEl) {
  if (!containerEl) return;
  const listEl = containerEl.querySelector(".toc-list");
  const statusEl = containerEl.querySelector(".toc-ai-status");
  const aiBtn = containerEl.querySelector(".toc-ai-btn");
  if (!listEl) return;

  const turns = Array.isArray(state.turns) ? state.turns : [];
  const activeTask = state.activeTask && isViewingTask(state.activeTask) && state.activeTask.status === "running"
    ? state.activeTask
    : null;
  const activeTurnIdx = activeTask ? turns.indexOf(activeTask.currentTurn) : -1;

  if (aiBtn) {
    aiBtn.disabled = Boolean(turnTocState.aiLoading || !turns.length);
    aiBtn.textContent = turnTocState.aiLoading ? "定位中..." : "✨ AI 定位";
  }

  if (statusEl) {
    if (turnTocState.aiLoading) {
      statusEl.className = "toc-ai-status loading";
      statusEl.innerHTML = `<span><span class="spinner-xs" style="display:inline-block;vertical-align:middle;margin-right:6px;"></span>AI 正在根据描述语义定位对应追问...</span>`;
    } else if (turnTocState.aiMatches.length > 0) {
      const modeLbl = turnTocState.aiMode === "ai" ? "AI 语义定位命中" : "本地智能匹配命中";
      statusEl.className = "toc-ai-status";
      statusEl.innerHTML = `
        <span>✨ ${modeLbl} ${turnTocState.aiMatches.length} 轮${turnTocState.aiNote ? ` · ${escapeHtml(turnTocState.aiNote)}` : ""}</span>
        <button type="button" class="text-btn btn-toc-clear-ai" style="font-size:11.5px;color:#065f46;">显示全部</button>
      `;
      statusEl.querySelector(".btn-toc-clear-ai")?.addEventListener("click", () => {
        turnTocState.aiMatches = [];
        turnTocState.aiNote = "";
        turnTocState.query = "";
        const inp = containerEl.querySelector(".toc-search-input");
        if (inp) inp.value = "";
        refreshTurnTocUi();
      });
    } else if (turnTocState.aiNote) {
      statusEl.className = "toc-ai-status warn";
      statusEl.innerHTML = `<span>${escapeHtml(turnTocState.aiNote)}</span>`;
    } else {
      statusEl.className = "toc-ai-status hidden";
      statusEl.innerHTML = "";
    }
  }

  const aiMap = new Map(turnTocState.aiMatches.map((m) => [Number(m.index), m]));
  let rows = [];
  if (turnTocState.aiMatches.length > 0) {
    rows = turnTocState.aiMatches
      .filter((m) => turns[m.index])
      .map((m) => ({
        index: m.index,
        turn: turns[m.index],
        snippetHtml: "",
        aiMatch: m,
      }));
  } else {
    rows = filterTurnsLocally(turns, turnTocState.query).map((h) => ({
      index: h.index,
      turn: h.turn,
      snippetHtml: h.snippetHtml,
      aiMatch: aiMap.get(h.index) || null,
    }));
  }

  if (!rows.length) {
    const qEsc = escapeHtml(turnTocState.query);
    listEl.innerHTML = `
      <div class="toc-empty">
        <span>${turns.length ? `未找到包含「${qEsc}」的字面匹配` : "当前暂无对话内容"}</span>
        ${
          turns.length && turnTocState.query.trim()
            ? `<button type="button" class="btn-dark btn-xs btn-toc-try-ai">✨ 改用 AI 按语义定位</button>`
            : ""
        }
      </div>
    `;
    listEl.querySelector(".btn-toc-try-ai")?.addEventListener("click", () => {
      runAiLocateTurns(turnTocState.query);
    });
    return;
  }

  const qLow = String(turnTocState.query || "").trim().toLowerCase();
  listEl.innerHTML = rows
    .map(({ index, turn, snippetHtml, aiMatch }) => {
      const isMain = index === 0;
      const isLive = index === activeTurnIdx;
      const idxLabel = isMain ? "主" : `#${index}`;
      const titleText = String((turn && turn.question) || (isMain ? "主回答" : `追问 #${index}`));
      const chars = turn && turn.markdown ? turn.markdown.length : 0;
      const subHeadings = getTurnSubHeadings(turn, index);
      const hasSubHit = Boolean(qLow && subHeadings.some((h) => h.title.toLowerCase().includes(qLow)));
      const autoExpandSingleMain = turns.length === 1 && isMain && subHeadings.length > 0 && !turnTocState.manuallyCollapsedMain;
      const isExpanded = subHeadings.length > 0 && (turnTocState.expandedTurns.has(index) || autoExpandSingleMain || hasSubHit);
      const subToggleHtml = subHeadings.length > 0
        ? `<span class="toc-sub-toggle" role="button" tabindex="0" data-sub-toggle="${index}" title="展开或收起本轮内部章节小标题">${subHeadings.length} 节 ${isExpanded ? "▴" : "▾"}</span>`
        : "";
      const subListHtml = isExpanded
        ? `<div class="toc-sub-list">${subHeadings
            .map(
              (h) =>
                `<button type="button" class="toc-sub-chip" data-turn-idx="${index}" data-sec-idx="${h.sIdx}" title="${escapeHtml(h.title)}">${escapeHtml(h.title)}</button>`
            )
            .join("")}</div>`
        : "";
      return `
        <div class="toc-item-wrap">
          <button type="button" class="toc-item ${aiMatch ? "ai-hit" : ""}" data-turn-idx="${index}">
            <div class="toc-item-top">
              <span class="toc-idx ${isMain ? "main-idx" : ""}">${escapeHtml(idxLabel)}</span>
              <span class="toc-title" title="${escapeHtml(titleText)}">${escapeHtml(titleText)}</span>
              ${subToggleHtml}
              ${isLive ? `<span class="toc-live-pill">进行中</span>` : ""}
              ${aiMatch ? `<span class="toc-ai-pill">AI 推荐</span>` : ""}
              <span class="toc-jump-tag">${chars > 0 ? `${chars}字 · ` : ""}直达 ↘</span>
            </div>
            ${aiMatch && aiMatch.reason ? `<div class="toc-ai-reason">定位理由：${escapeHtml(aiMatch.reason)}</div>` : ""}
            ${snippetHtml ? `<div class="toc-snippet">${snippetHtml}</div>` : ""}
          </button>
          ${subListHtml}
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".toc-sub-toggle").forEach((tog) => {
    const handleToggle = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const tIdx = Number(tog.dataset.subToggle);
      const isSingleMain = turns.length === 1 && tIdx === 0;
      const currentlyExpanded =
        turnTocState.expandedTurns.has(tIdx) || (isSingleMain && !turnTocState.manuallyCollapsedMain);
      if (currentlyExpanded) {
        turnTocState.expandedTurns.delete(tIdx);
        if (isSingleMain) turnTocState.manuallyCollapsedMain = true;
      } else {
        turnTocState.expandedTurns.add(tIdx);
        if (isSingleMain) turnTocState.manuallyCollapsedMain = false;
      }
      renderTurnTocListOnly(containerEl);
    };
    tog.addEventListener("click", handleToggle);
    tog.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") handleToggle(e);
    });
  });

  listEl.querySelectorAll(".toc-sub-chip").forEach((chip) => {
    chip.addEventListener("click", (e) => {
      e.stopPropagation();
      jumpToTurnSection(Number(chip.dataset.turnIdx), Number(chip.dataset.secIdx));
    });
  });

  listEl.querySelectorAll(".toc-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetIdx = Number(btn.dataset.turnIdx);
      const qForHighlight = turnTocState.aiMatches.length ? "" : turnTocState.query;
      jumpToTurn(targetIdx, qForHighlight);
    });
  });

  const quickBar = containerEl.querySelector(".toc-quick-bar");
  if (quickBar) {
    const srcCnt = (state.activeCitations || []).length;
    quickBar.innerHTML = `
      <button type="button" class="toc-quick-chip" data-qa-jump="top">⬆ 回到顶部</button>
      <button type="button" class="toc-quick-chip" data-qa-jump="followup">💬 底部继续追问</button>
      <button type="button" class="toc-quick-chip" data-qa-jump="sources">📎 原帖与评论 (${srcCnt})</button>
    `;
    quickBar.querySelectorAll(".toc-quick-chip").forEach((b) => {
      b.addEventListener("click", () => jumpToQaSpecial(b.dataset.qaJump));
    });
  }
}

function mountTurnTocScaffold(containerEl) {
  if (!containerEl) return;
  if (!containerEl.querySelector(".toc-search-input")) {
    containerEl.innerHTML = `
      <div class="toc-search-row">
        <input type="search" class="toc-search-input" placeholder="搜关键词、章节、序号(#2)或模糊描述..." />
        <button type="button" class="btn-dark btn-xs toc-ai-btn" title="根据模糊描述让 AI 定位是第几次追问">✨ AI 定位</button>
      </div>
      <div class="toc-ai-status hidden"></div>
      <div class="toc-list"></div>
      <div class="toc-quick-bar"></div>
    `;
    const inp = containerEl.querySelector(".toc-search-input");
    const aiBtn = containerEl.querySelector(".toc-ai-btn");
    if (inp) {
      inp.addEventListener("input", () => {
        turnTocState.query = inp.value;
        turnTocState.aiMatches = [];
        turnTocState.aiNote = "";
        renderTurnTocListOnly(containerEl);
      });
      inp.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          const q = inp.value.trim();
          if (!q) return;
          // Direct numeric jump on Enter (e.g. "#2" or "2")
          const idxM = q.match(/^(?:#|第|追问\s*#?)?\s*(\d{1,3})\s*(?:次|轮|条)?$/);
          if (idxM && state.turns[Number(idxM[1])]) {
            jumpToTurn(Number(idxM[1]));
            return;
          }
          runAiLocateTurns(q);
        }
      });
    }
    if (aiBtn) {
      aiBtn.addEventListener("click", () => {
        const q = (inp ? inp.value : turnTocState.query).trim();
        runAiLocateTurns(q);
      });
    }
  }
  const inp = containerEl.querySelector(".toc-search-input");
  if (inp && inp.value !== turnTocState.query) {
    inp.value = turnTocState.query;
  }
  renderTurnTocListOnly(containerEl);
}

function refreshTurnTocUi() {
  const turns = Array.isArray(state.turns) ? state.turns : [];
  const followCount = Math.max(0, turns.length - 1);

  const toggleBtn = document.getElementById("btn-turn-toc-toggle");
  const toggleLbl = document.getElementById("turn-toc-toggle-label");
  if (toggleBtn) {
    toggleBtn.classList.toggle("has-followups", followCount > 0);
    toggleBtn.classList.toggle("open", Boolean(turnTocState.open));
    toggleBtn.setAttribute && toggleBtn.setAttribute("aria-expanded", turnTocState.open ? "true" : "false");
  }
  if (toggleLbl) {
    toggleLbl.textContent = followCount > 0 ? `追问目录 (${followCount})` : "对话目录";
  }

  const turnsContainer = document.getElementById("turns-container");
  if (turnsContainer && typeof turnsContainer.querySelectorAll === "function") {
    turnsContainer.querySelectorAll(".btn-open-turn-toc").forEach((b) => {
      b.textContent = followCount > 0 ? `📑 目录 (${followCount})` : "📑 目录";
    });
  }

  const inlinePanel = document.getElementById("turn-toc-panel");
  if (inlinePanel) {
    inlinePanel.classList.toggle("hidden", !turnTocState.open);
    if (turnTocState.open) {
      mountTurnTocScaffold(inlinePanel);
    }
  }

  const modal = document.getElementById("turn-toc-modal");
  const modalCount = document.getElementById("turn-toc-modal-count");
  const modalBody = document.getElementById("turn-toc-modal-body");
  if (modalCount) {
    modalCount.textContent = followCount > 0 ? `主回答 + ${followCount} 次追问` : `${turns.length} 轮`;
  }
  if (modal && !modal.classList.contains("hidden") && modalBody) {
    mountTurnTocScaffold(modalBody);
  }
  updateQaReadingNav();
}

function toggleInlineTurnToc(forceOpen) {
  turnTocState.open = typeof forceOpen === "boolean" ? forceOpen : !turnTocState.open;
  refreshTurnTocUi();
  if (turnTocState.open) {
    const inp = document.querySelector("#turn-toc-panel .toc-search-input");
    if (inp && typeof inp.focus === "function" && window.innerWidth > 768) {
      inp.focus();
    }
  }
}

function openTurnTocModal() {
  const modal = document.getElementById("turn-toc-modal");
  const body = document.getElementById("turn-toc-modal-body");
  if (!modal || !body) {
    toggleInlineTurnToc(true);
    return;
  }
  modal.classList.remove("hidden");
  refreshTurnTocUi();
  const inp = body.querySelector(".toc-search-input");
  if (inp && typeof inp.focus === "function") {
    setTimeout(() => inp.focus(), 50);
  }
}

function bindTurnTocTriggers(rootEl) {
  const toggleBtn = document.getElementById("btn-turn-toc-toggle");
  if (toggleBtn && !toggleBtn._tocBound) {
    toggleBtn._tocBound = true;
    toggleBtn.addEventListener("click", () => toggleInlineTurnToc());
  }
  if (rootEl && typeof rootEl.querySelectorAll === "function") {
    rootEl.querySelectorAll(".btn-open-turn-toc").forEach((b) => {
      if (b._tocBound) return;
      b._tocBound = true;
      b.addEventListener("click", () => openTurnTocModal());
    });
  }
}

async function runAiLocateTurns(queryOverride) {
  const q = String(queryOverride !== undefined ? queryOverride : turnTocState.query || "").trim();
  const turns = Array.isArray(state.turns) ? state.turns : [];
  if (!q) {
    showToast("请先输入想找的内容描述或关键词");
    return { mode: "empty", matches: [] };
  }
  if (!turns.length) return { mode: "empty", matches: [] };

  turnTocState.query = q;
  if (turnTocState.abortCtrl) {
    try { turnTocState.abortCtrl.abort(); } catch (_e) {}
  }
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  turnTocState.abortCtrl = ac;
  turnTocState.aiLoading = true;
  turnTocState.aiMatches = [];
  turnTocState.aiNote = "";
  refreshTurnTocUi();

  const digests = turns.map((t, idx) => {
    const md = String((t && t.markdown) || "").trim();
    const excerpt = md.length <= 420 ? md : `${md.slice(0, 280)} … ${md.slice(-140)}`;
    return {
      index: idx,
      question: String((t && t.question) || (idx === 0 ? "主回答" : `追问 #${idx}`)).slice(0, 180),
      headings: extractTurnHeadings(md),
      excerpt,
    };
  });

  try {
    const resp = await apiFetch("/api/locate-turn", {
      method: "POST",
      signal: ac ? ac.signal : undefined,
      body: JSON.stringify({
        query: q,
        turns: digests,
        scope: "turns",
        user_settings: buildUserSettingsPayload(),
      }),
    });
    if (turnTocState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const validMatches = Array.isArray(resp && resp.matches)
      ? resp.matches.filter((m) => m && Number.isInteger(Number(m.index)) && Number(m.index) >= 0 && Number(m.index) < turns.length)
      : [];
    turnTocState.aiMode = (resp && resp.mode) || "ai";
    turnTocState.aiMatches = validMatches;
    turnTocState.aiNote =
      (resp && resp.note) ||
      (validMatches.length === 0 ? "AI 未找到与该描述明显相关的追问，请换个关键词试试" : "");
    return { mode: turnTocState.aiMode, matches: validMatches };
  } catch (err) {
    if (err && err.name === "AbortError") return { mode: "aborted", matches: [] };
    if (turnTocState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const fb = localFuzzyScoreTurns(q, turns);
    turnTocState.aiMode = "local_fallback";
    turnTocState.aiMatches = fb;
    turnTocState.aiNote = fb.length
      ? "网络/模型暂不可用，已自动切换本地智能匹配"
      : "AI 定位暂不可用且本地未找到匹配，请尝试输入关键词或序号(#1/#2)";
    return { mode: "local_fallback", matches: fb };
  } finally {
    if (turnTocState.abortCtrl === ac) {
      turnTocState.abortCtrl = null;
      turnTocState.aiLoading = false;
      refreshTurnTocUi();
    }
  }
}

window.__WCF_PARSE_TURNS__ = parseTurnsFromRecord;
window.__WCF_JUMP_TO_TURN__ = jumpToTurn;
window.__WCF_JUMP_TURN_SECTION__ = jumpToTurnSection;
window.__WCF_JUMP_QA_SPECIAL__ = jumpToQaSpecial;
window.__WCF_UPDATE_QA_NAV__ = updateQaReadingNav;
window.__WCF_ANNOTATE_TABLES__ = annotateOverflowTables;
window.__WCF_LOCATE_TURNS_AI__ = runAiLocateTurns;
window.__WCF_TOGGLE_TURN_TOC__ = toggleInlineTurnToc;
window.__WCF_OPEN_TURN_TOC_MODAL__ = openTurnTocModal;

function getCombinedPreviousContext() {
  if (!state.turns.length) return "";
  // Compact head + tail digest used for fast query rewriting & legacy fallback
  const formatted = state.turns
    .filter((t) => t && t.question && t.markdown)
    .map((t, i) => {
      const isFirst = i === 0;
      const isRecent = i >= state.turns.length - 2;
      const budget = isRecent ? 1800 : isFirst ? 1200 : 650;
      return `【第${i + 1}轮问题】${t.question}\n【第${i + 1}轮解答摘要】\n${(t.markdown || "").slice(0, budget)}`;
    });
  if (formatted.length <= 3) return formatted.join("\n\n");
  const head = formatted[0];
  const tail = formatted.slice(-3);
  return [head, ...(formatted.length > 4 ? ["...(中间较早轮次已折叠)..."] : []), ...tail].join("\n\n");
}

function getStructuredConversationHistory(turns, maxTotalChars = 160000) {
  const valid = (turns || [])
    .filter((t) => t && String(t.question || "").trim() && String(t.markdown || "").trim())
    .map((t) => ({
      question: String(t.question).trim(),
      answer: String(t.markdown).trim(),
    }));
  if (!valid.length) return [];
  const total = valid.reduce((acc, x) => acc + x.question.length + x.answer.length, 0);
  if (total <= maxTotalChars) return valid;
  // Preserve Turn 1 + most recent turns up to safety ceiling; backend will further fit to exact model window
  const head = valid[0];
  const headBudget = Math.min(head.question.length + head.answer.length, Math.floor(maxTotalChars * 0.32));
  const keptHead = {
    question: head.question.slice(0, 1600),
    answer: head.answer.slice(0, Math.max(2000, headBudget - 1600)),
  };
  let rem = Math.max(4000, maxTotalChars - keptHead.question.length - keptHead.answer.length);
  const tail = [];
  for (let i = valid.length - 1; i >= 1; i--) {
    const item = valid[i];
    const sz = item.question.length + item.answer.length;
    if (sz <= rem) {
      tail.unshift(item);
      rem -= sz;
    } else {
      break;
    }
  }
  return [keptHead, ...tail];
}

function updateLinkedNoteContextBarUi() {
  const bar = document.getElementById("qa-note-context-bar");
  const lbl = document.getElementById("qa-note-context-label");
  const ctxUpdBtn = document.getElementById("btn-ctx-update-note");
  const toolUpdBtn = document.getElementById("btn-update-linked-note");
  if (!bar) return;

  if (state.activeLinkedNoteId) {
    const startIdx = Math.max(1, Number(state.linkedNoteSyncedTurnCount || 1));
    const unsyncedCount = state.turns.slice(startIdx).filter((t) => t && String(t.markdown || "").trim()).length;
    bar.classList.remove("hidden");
    lbl.textContent =
      unsyncedCount > 0
        ? `当前正在基于笔记《${state.activeLinkedNoteTitle}》继续追问（待同步 +${unsyncedCount} 轮）`
        : `当前正在基于笔记《${state.activeLinkedNoteTitle}》继续追问`;
    const btnText = unsyncedCount > 0 ? `同步更新回原笔记 (+${unsyncedCount} 轮)` : "同步更新回原笔记";
    if (ctxUpdBtn) {
      ctxUpdBtn.classList.remove("hidden");
      ctxUpdBtn.textContent = btnText;
    }
    if (toolUpdBtn) {
      toolUpdBtn.classList.remove("hidden");
      toolUpdBtn.textContent = btnText;
    }
  } else if (state.activeJointNoteTitles && state.activeJointNoteTitles.length > 0) {
    bar.classList.remove("hidden");
    const preview = state.activeJointNoteTitles.slice(0, 3).map((t) => `《${t}》`).join("、");
    const extra = state.activeJointNoteTitles.length > 3 ? ` 等 ${state.activeJointNoteTitles.length} 篇` : "";
    lbl.textContent = `当前正在联合追问 ${state.activeJointNoteTitles.length} 篇笔记：${preview}${extra}`;
    if (ctxUpdBtn) ctxUpdBtn.classList.add("hidden");
    if (toolUpdBtn) toolUpdBtn.classList.add("hidden");
  } else {
    bar.classList.add("hidden");
    if (ctxUpdBtn) ctxUpdBtn.classList.add("hidden");
    if (toolUpdBtn) toolUpdBtn.classList.add("hidden");
  }
}

function clearLinkedNoteContext() {
  state.activeLinkedNoteId = null;
  state.activeLinkedNoteTitle = "";
  state.linkedNoteSyncedTurnCount = 0;
  state.activeJointNoteTitles = [];
  updateLinkedNoteContextBarUi();
}

// ---------------------------------------------------------------------------
// Isolated Active Search Task Controller (Decouples Background Execution & Foreground View)
// ---------------------------------------------------------------------------

function isViewingTask(task) {
  return Boolean(task && state.viewingTaskId === task.taskId);
}

function isViewingQaTab() {
  return Boolean(document.getElementById("tab-qa")?.classList.contains("active"));
}

function detachViewFromActiveTask() {
  state.viewingTaskId = null;
  if (state.activeTask) {
    state.activeTask.liveProseEl = null;
    state.activeTask.liveTurnDiv = null;
    state.activeTask.liveStatusBar = null;
  }
  syncActiveTaskBanner();
}

function buildTurnLiveBarHtml(task) {
  const isRun = Boolean(task && task.status === "running");
  const isWarn = Boolean(task && (task.truncated || task.status === "partial" || task.status === "aborted" || task.status === "error"));
  const cls = isRun ? "turn-live-bar" : isWarn ? "turn-live-bar warn" : "turn-live-bar done";
  const chars = task && task.currentTurn && task.currentTurn.markdown ? task.currentTurn.markdown.length : 0;
  const elapsed = task
    ? Math.max(0, Math.round(isRun ? (Date.now() - (task.startedAt || Date.now())) / 1000 : task.elapsedSec || 0))
    : 0;
  const stageText = (task && task.statusMsg) || (task && task.isFollowup ? "正在深度追问解答..." : "正在检索并撰写解答...");
  const metaText = chars > 0 ? `已输出 ${chars} 字 · ${elapsed}s` : `耗时 ${elapsed}s`;
  const kwText = task && task.keywordsZh ? `重写检索式：${task.keywordsZh}` : "";
  return `
    <div class="${cls}">
      <div class="turn-live-top">
        <div class="turn-live-main">
          <span class="spinner-xs turn-live-sp ${isRun ? "" : "hidden"}"></span>
          <span class="turn-live-icon ${isRun ? "hidden" : ""}">${isWarn ? "!" : "✓"}</span>
          <span class="turn-live-stage">${escapeHtml(stageText)}</span>
        </div>
        <div class="turn-live-right">
          <span class="turn-live-meta">${escapeHtml(metaText)}</span>
          <button type="button" class="btn-danger-soft btn-xs btn-turn-stop ${isRun ? "" : "hidden"}">停止</button>
        </div>
      </div>
      <div class="turn-live-kw ${kwText ? "" : "hidden"}">${escapeHtml(kwText)}</div>
    </div>
  `;
}

function syncTurnLiveBar(task) {
  if (!task || !isViewingTask(task) || !task.liveStatusBar || !task.liveStatusBar.isConnected) return;
  const bar = task.liveStatusBar;
  const isRun = task.status === "running";
  const isWarn = Boolean(task.truncated || task.status === "partial" || task.status === "aborted" || task.status === "error");
  bar.classList.toggle("done", !isRun && !isWarn);
  bar.classList.toggle("warn", !isRun && isWarn);
  const sp = bar.querySelector(".turn-live-sp");
  const ico = bar.querySelector(".turn-live-icon");
  const stageEl = bar.querySelector(".turn-live-stage");
  const metaEl = bar.querySelector(".turn-live-meta");
  const stopBtn = bar.querySelector(".btn-turn-stop");
  const kwEl = bar.querySelector(".turn-live-kw");
  if (sp) sp.classList.toggle("hidden", !isRun);
  if (ico) {
    ico.classList.toggle("hidden", isRun);
    ico.textContent = isWarn ? "!" : "✓";
  }
  if (stopBtn) stopBtn.classList.toggle("hidden", !isRun);
  if (stageEl) stageEl.textContent = task.statusMsg || (isRun ? "正在生成..." : "已完成");
  const chars = task.currentTurn && task.currentTurn.markdown ? task.currentTurn.markdown.length : 0;
  const elapsed = Math.max(0, Math.round(isRun ? (Date.now() - (task.startedAt || Date.now())) / 1000 : task.elapsedSec || 0));
  if (metaEl) {
    metaEl.textContent = isRun
      ? chars > 0
        ? `已输出 ${chars} 字 · ${elapsed}s`
        : `进行中 · ${elapsed}s`
      : chars > 0
      ? `共 ${chars} 字 · ${elapsed}s`
      : `耗时 ${elapsed}s`;
  }
  if (kwEl) {
    const kwText = task.keywordsZh ? `重写检索式：${task.keywordsZh}` : "";
    kwEl.textContent = kwText;
    kwEl.classList.toggle("hidden", !kwText);
  }
}

function syncActiveTaskBanner() {
  const bar = document.getElementById("active-task-banner");
  const sp = document.getElementById("atb-spinner");
  const doneIcon = document.getElementById("atb-done-icon");
  const txt = document.getElementById("atb-text");
  const btnRet = document.getElementById("btn-atb-return");
  const btnStop = document.getElementById("btn-atb-stop");
  const btnDis = document.getElementById("btn-atb-dismiss");
  const inlineStop = document.getElementById("btn-stream-stop");
  const btnAsk = document.getElementById("btn-ask");
  const btnAskText = document.getElementById("btn-ask-text");
  const btnFollow = document.getElementById("btn-followup-send");

  const t = state.activeTask;
  const isRunning = Boolean(t && t.status === "running");
  const watchingLive = Boolean(t && isViewingTask(t) && isViewingQaTab());

  if (inlineStop) {
    inlineStop.classList.toggle("hidden", !(isRunning && isViewingTask(t)));
  }
  if (btnAsk && btnAskText) {
    btnAsk.disabled = Boolean(isRunning && watchingLive);
    btnAskText.textContent = isRunning && watchingLive ? "检索中" : "检索";
  }
  if (btnFollow) {
    btnFollow.disabled = Boolean(isRunning && watchingLive);
    btnFollow.textContent = isRunning && watchingLive ? (t && t.isFollowup ? "追问中..." : "生成中...") : "继续追问";
  }

  if (!bar) {
    if (document.documentElement && document.documentElement.style) {
      document.documentElement.style.setProperty("--banner-h", "0px");
    }
    return;
  }
  if (!t || t.dismissedBanner || watchingLive) {
    bar.classList.add("hidden");
    if (document.documentElement && document.documentElement.style) {
      document.documentElement.style.setProperty("--banner-h", "0px");
    }
    if (typeof updateListStickyBars === "function") updateListStickyBars();
    return;
  }

  const labelRaw = t.isFollowup && t.currentQuestion ? t.currentQuestion : t.question || "当前检索";
  const shortQ = String(labelRaw).slice(0, 18) + (String(labelRaw).length > 18 ? "…" : "");
  const citeCnt = (t.citations || []).length;
  const chars = t.currentTurn && t.currentTurn.markdown ? t.currentTurn.markdown.length : 0;
  const elapsed = Math.max(0, Math.round(isRunning ? (Date.now() - (t.startedAt || Date.now())) / 1000 : t.elapsedSec || 0));
  const kindLabel = t.isFollowup ? "追问" : "检索";
  bar.classList.remove("hidden", "done", "err");

  if (t.status === "running") {
    sp?.classList.remove("hidden");
    doneIcon?.classList.add("hidden");
    btnStop?.classList.remove("hidden");
    btnDis?.classList.add("hidden");
    if (btnRet) btnRet.textContent = "返回查看";
    if (txt) {
      const stageHint = String(t.statusMsg || `正在后台${kindLabel}...`).slice(0, 26);
      const statPart = chars > 0 ? `已输出 ${chars} 字 · ${elapsed}s` : `已收录 ${citeCnt} 篇 · ${elapsed}s`;
      txt.textContent = `正在${kindLabel}「${shortQ}」· ${statPart} · ${stageHint}`;
    }
  } else if (t.status === "done" && !t.truncated) {
    bar.classList.add("done");
    sp?.classList.add("hidden");
    if (doneIcon) {
      doneIcon.textContent = "✓";
      doneIcon.classList.remove("hidden");
    }
    btnStop?.classList.add("hidden");
    btnDis?.classList.remove("hidden");
    if (btnRet) btnRet.textContent = "立即查看";
    if (txt) {
      txt.textContent = t.isFollowup
        ? `后台追问已完成「${shortQ}」· 共 ${chars} 字（已自动存档）`
        : `后台检索已完成「${shortQ}」· 共 ${citeCnt} 篇溯源（已自动存档）`;
    }
  } else {
    bar.classList.add("err");
    sp?.classList.add("hidden");
    if (doneIcon) {
      doneIcon.textContent = "!";
      doneIcon.classList.remove("hidden");
    }
    btnStop?.classList.add("hidden");
    btnDis?.classList.remove("hidden");
    if (btnRet) btnRet.textContent = "查看详情";
    const reason = t.truncated
      ? `${kindLabel}输出被截断（可一键续写）`
      : t.status === "aborted"
      ? "已手动停止"
      : t.status === "partial"
      ? "中途断开（已保留草稿）"
      : `${kindLabel}异常`;
    if (txt) txt.textContent = `${reason}「${shortQ}」· 已保留 ${chars > 0 ? `${chars} 字 / ` : ""}${citeCnt} 篇溯源`;
  }
  const bannerH = bar.classList.contains("hidden") ? 0 : measureElementCeilHeight(bar, 38);
  if (document.documentElement && document.documentElement.style) {
    document.documentElement.style.setProperty("--banner-h", `${bannerH}px`);
  }
  if (typeof updateListStickyBars === "function") updateListStickyBars();
}

function stopActiveTask() {
  const t = state.activeTask;
  if (!t || t.status !== "running") return;
  t.abortedByUser = true;
  t.statusMsg = t.isFollowup ? "正在停止当前追问..." : "正在停止当前检索...";
  try {
    t.abortController.abort();
  } catch (_e) {}
  if (isViewingTask(t)) {
    const statusMsgEl = document.getElementById("telemetry-msg");
    if (statusMsgEl) statusMsgEl.textContent = t.statusMsg;
    syncTurnLiveBar(t);
  }
  syncActiveTaskBanner();
  const drawer = document.getElementById("history-drawer");
  if (drawer && !drawer.classList.contains("hidden")) {
    renderHistoryDrawer();
  }
}

function appendTaskRecoveryActions(turnDiv, proseEl, task) {
  if (!turnDiv || !proseEl || !task) return;
  const turnObj = task.currentTurn;
  if (task.status === "error" && (!turnObj || !String(turnObj.markdown || "").trim())) {
    proseEl.innerHTML = `
      <p class="muted" style="color:#e11d48;">本轮请求失败：${escapeHtml(task.errorMsg || "网络或模型异常")}</p>
      <div class="turn-err-actions">
        <button type="button" class="btn-dark btn-xs btn-retry-turn">重试本轮</button>
        <button type="button" class="text-btn btn-remove-turn" style="font-size:12px;">移除此轮</button>
      </div>
    `;
    proseEl.querySelector(".btn-retry-turn")?.addEventListener("click", () => {
      turnDiv.remove();
      executeSearch(task.retryArgs);
    });
    proseEl.querySelector(".btn-remove-turn")?.addEventListener("click", () => {
      turnDiv.remove();
    });
  } else if (
    task.truncated ||
    task.status === "partial" ||
    task.status === "aborted" ||
    (task.status === "error" && turnObj && turnObj.markdown.trim())
  ) {
    const existing = turnDiv.querySelector(".turn-err-actions");
    if (existing) existing.remove();
    const recBar = document.createElement("div");
    recBar.className = "turn-err-actions";
    recBar.style.marginTop = "12px";
    const notice = task.truncated
      ? "检测到上游模型在输出末尾发生截断（已保留全部已生成内容）："
      : task.status === "aborted"
      ? "已手动停止生成，已为您保留上方正文与右侧溯源："
      : task.errorMsg || "上游连接在输出中途断开，已为您保留上方全部正文与右侧溯源：";
    recBar.innerHTML = `
      <span class="muted" style="font-size:12px;">${escapeHtml(notice)}</span>
      <button type="button" class="btn-dark btn-xs btn-continue-partial">无缝续写剩余内容</button>
    `;
    turnDiv.appendChild(recBar);
    recBar.querySelector(".btn-continue-partial")?.addEventListener("click", () => {
      recBar.remove();
      executeSearch({
        question: "请从刚才中断的位置无缝继续写完剩余章节与表格，严禁重复已输出内容，保留真实 [n] 引用角标。",
        liveCollect: false,
        isFollowup: true,
        attachments: [],
      });
    });
  }
}

function attachViewToActiveTask() {
  const task = state.activeTask;
  if (!task) return;

  resetSourcesSearchState();
  state.viewingTaskId = task.taskId;
  state.currentQaId = task.qaId;
  state.turns = task.turns;
  state.activeCitations = task.citations;
  state.sourceReceipts = task.sourceReceipts;
  state.sourceFilterKey = "all";
  state.activeLinkedNoteId = task.linkedNoteId || null;
  state.activeLinkedNoteTitle = task.linkedNoteTitle || "";
  state.linkedNoteSyncedTurnCount = task.linkedNoteSyncedTurnCount || 0;
  state.activeJointNoteTitles = [...(task.jointNoteTitles || [])];

  if (task.status !== "running") {
    task.dismissedBanner = true;
  }

  document.getElementById("history-drawer")?.classList.add("hidden");
  switchTab("qa");

  const stage = document.getElementById("qa-stage");
  stage.classList.remove("centered");
  stage.classList.add("compact");
  document.getElementById("studio-hero").classList.add("hidden");
  document.getElementById("stream-status-bar").classList.remove("hidden");
  document.getElementById("qa-result-grid").classList.remove("hidden");
  document.getElementById("followup-box").classList.toggle("hidden", task.status === "running" && task.turns.length <= 1);

  document.getElementById("telemetry-spinner").classList.toggle("hidden", task.status !== "running");
  document.getElementById("telemetry-msg").textContent = task.statusMsg || (task.status === "running" ? "正在检索..." : "已完成");
  document.getElementById("telemetry-kw").textContent = task.keywordsZh ? `重写检索式：${task.keywordsZh}` : "";

  const turnsContainer = document.getElementById("turns-container");
  turnsContainer.innerHTML = "";
  task.liveTurnDiv = null;
  task.liveProseEl = null;
  task.liveStatusBar = null;

  task.turns.forEach((t, idx) => {
    const isCur = t === task.currentTurn;
    const attSummaryHtml =
      Array.isArray(t.attachments) && t.attachments.length
        ? `<div class="muted" style="font-size:12px;margin-bottom:8px;">附带文件：${t.attachments.map((a) => escapeHtml(a.filename)).join("、")}</div>`
        : "";
    const div = document.createElement("div");
    div.className = "turn-block";
    div.id = `turn-block-${idx}`;
    div.dataset.turnIdx = String(idx);
    const placeholder =
      task.isFollowup && !task.liveCollect ? "正在承接完整上下文深度追问解答..." : "正在剖析问题并搜集多源解答...";
    const bodyHtml = t.markdown
      ? renderRichMarkdown(t.markdown)
      : isCur && task.status === "running"
      ? `<p class="muted">${placeholder}</p>`
      : "";
    div.innerHTML = `
      ${buildTurnHeaderHtml(t, idx, { totalTurns: task.turns.length, mainBadgeLabel: task.linkedNoteId ? "已载入笔记" : "主回答" })}
      ${attSummaryHtml}
      ${isCur ? buildTurnLiveBarHtml(task) : ""}
      <div class="prose turn-prose">${bodyHtml}</div>
    `;
    turnsContainer.appendChild(div);
    const proseEl = div.querySelector(".turn-prose");
    if (t.markdown) {
      bindCiteButtons(proseEl, task.citations, "floor-card-", "self");
    }
    if (isCur) {
      task.liveTurnDiv = div;
      task.liveProseEl = proseEl;
      task.liveStatusBar = div.querySelector(".turn-live-bar");
      const stopBtn = task.liveStatusBar && task.liveStatusBar.querySelector(".btn-turn-stop");
      if (stopBtn) stopBtn.addEventListener("click", stopActiveTask);
      syncTurnLiveBar(task);
      if (task.status !== "running" && (task.status !== "done" || task.truncated)) {
        appendTaskRecoveryActions(div, proseEl, task);
      }
    }
  });
  assignTurnSectionAnchors(turnsContainer);
  bindTurnTocTriggers(turnsContainer);
  refreshTurnTocUi();

  // If failed on first/empty turn and turn was popped from task.turns, still show retry card cleanly
  if (task.status === "error" && !task.liveTurnDiv) {
    const div = document.createElement("div");
    div.className = "turn-block";
    div.innerHTML = `
      <h2 class="answer-heading">${escapeHtml(task.currentQuestion || task.question)}</h2>
      <div class="prose turn-prose"></div>
    `;
    turnsContainer.appendChild(div);
    appendTaskRecoveryActions(div, div.querySelector(".turn-prose"), task);
  }

  renderRightSourcesPane();
  if (task.status === "done" && !task.citations.length && !task.sourceReceipts.length) {
    document.getElementById("res-floors-list").innerHTML = `<div class="ref-card"><p class="muted">暂未命中直接原帖，已结合可靠知识为您作答。</p></div>`;
  }
  updateLinkedNoteContextBarUi();
  syncActiveTaskBanner();

  // When returning to a follow-up task, scroll straight to the live/completed follow-up turn!
  if (task.isFollowup && task.liveTurnDiv) {
    requestAnimationFrame(() => {
      const ap = document.getElementById("answer-pane");
      if (window.innerWidth > 1024 && ap && ap.scrollHeight > ap.clientHeight + 2) {
        const aRect = ap.getBoundingClientRect();
        const tRect = task.liveTurnDiv.getBoundingClientRect();
        ap.scrollTo({ top: Math.max(0, ap.scrollTop + (tRect.top - aRect.top) - 18), behavior: "smooth" });
      } else if (typeof task.liveTurnDiv.scrollIntoView === "function") {
        task.liveTurnDiv.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  }
}

async function persistTaskDraft(task, force = false) {
  if (!task || !window.LocalVault || !window.LocalVault.isUnlocked()) return;
  if (task._draftSaving) {
    if (force && task._draftPromise) {
      await task._draftPromise.catch(() => {});
    } else {
      return;
    }
  }
  const now = Date.now();
  if (!force && now - (task.lastDraftSaveMs || 0) < 4000) return;
  const hasContent =
    (task.citations && task.citations.length > 0) ||
    (task.currentTurn && String(task.currentTurn.markdown || "").trim().length >= 40);
  if (!hasContent) return;

  task._draftSaving = true;
  task.lastDraftSaveMs = now;
  const p = (async () => {
    try {
      await window.LocalVault.saveSearchRecord({
        id: task.qaId,
        question: task.question,
        keywords_zh: task.keywordsZh || "",
        keywords_en: task.keywordsEn || "",
        ai_answer: getCombinedConversationMarkdown(task.turns),
        turns: task.turns,
        citations: sanitizeCitationsForStorage(task.citations),
        source_receipts: task.sourceReceipts,
        duration_sec: 0,
      });
      task.draftSaved = true;
    } catch (_e) {
      // ignore background draft save error
    } finally {
      task._draftSaving = false;
    }
  })();
  task._draftPromise = p;
  await p;
}

function resetHome() {
  detachViewFromActiveTask();
  resetTurnTocState();
  state.currentQaId = null;
  state.turns = [];
  state.activeCitations = [];
  state.sourceReceipts = [];
  state.sourceFilterKey = "all";
  clearLinkedNoteContext();
  state.mainAttachments = [];
  state.followupAttachments = [];
  renderAttachmentStrip(state.mainAttachments, "attachment-chips", "btn-attach-label");
  renderAttachmentStrip(state.followupAttachments, "followup-att-chips");
  document.getElementById("question-input").value = "";
  document.getElementById("turns-container").innerHTML = "";
  document.getElementById("source-receipts-bar").classList.add("hidden");
  document.getElementById("source-receipts-bar").innerHTML = "";
  const stage = document.getElementById("qa-stage");
  stage.classList.add("centered");
  stage.classList.remove("compact");
  document.getElementById("studio-hero").classList.remove("hidden");
  document.getElementById("stream-status-bar").classList.add("hidden");
  document.getElementById("qa-result-grid").classList.add("hidden");
  updateQaReadingNav();
}

function restoreReport(record) {
  detachViewFromActiveTask();
  resetTurnTocState();
  clearLinkedNoteContext();
  state.currentQaId = record.id;
  state.turns = parseTurnsFromRecord(record);
  state.activeCitations = sanitizeCitationsForStorage(record.citations || []);
  state.sourceFilterKey = "all";

  // Preserve exact saved per-source receipts (including 0-hit notes) if present; else reconstruct from citations
  if (Array.isArray(record.source_receipts) && record.source_receipts.length > 0) {
    state.sourceReceipts = record.source_receipts.map((r) => ({ ...r, pending: false }));
  } else {
    const groupedCounts = new Map();
    state.activeCitations.forEach((c) => {
      const fname = c.forum_name || "来源";
      groupedCounts.set(fname, (groupedCounts.get(fname) || 0) + 1);
    });
    state.sourceReceipts = Array.from(groupedCounts.entries()).map(([fname, cnt]) => ({
      forum_id: null,
      forum_name: fname,
      count: cnt,
      target: cnt,
      note: "",
      pending: false,
    }));
  }

  const stage = document.getElementById("qa-stage");
  stage.classList.remove("centered");
  stage.classList.add("compact");
  document.getElementById("studio-hero").classList.add("hidden");
  document.getElementById("stream-status-bar").classList.add("hidden");
  document.getElementById("qa-result-grid").classList.remove("hidden");
  document.getElementById("followup-box").classList.remove("hidden");

  const turnsContainer = document.getElementById("turns-container");
  turnsContainer.innerHTML = state.turns
    .map(
      (t, idx) => `
    <div class="turn-block" id="turn-block-${idx}" data-turn-idx="${idx}">
      ${buildTurnHeaderHtml(t, idx, { totalTurns: state.turns.length })}
      <div class="prose turn-prose">${renderRichMarkdown(t.markdown || "")}</div>
    </div>`
    )
    .join("");
  bindCiteButtons(turnsContainer, state.activeCitations, "floor-card-", "self");
  assignTurnSectionAnchors(turnsContainer);
  bindTurnTocTriggers(turnsContainer);
  refreshTurnTocUi();
  renderRightSourcesPane();
  if (typeof window.__WCF_RESET_READING_VIEW__ === "function") {
    window.__WCF_RESET_READING_VIEW__();
  }
}

async function executeSearch({ question, liveCollect, isFollowup = false, attachments = [] }) {
  if (!question && (!attachments || !attachments.length)) return;
  if (state.qaSearchBusy || (state.activeTask && state.activeTask.status === "running")) {
    const runQ = (state.activeTask && state.activeTask.question) || "当前任务";
    showToast(`后台检索「${runQ.slice(0, 16)}」正在进行，请点击顶部横条「返回查看」或先「停止」`);
    syncActiveTaskBanner();
    return;
  }
  state.qaSearchBusy = true;

  const selectedIdsPreview = Array.from(state.selectedForumIds);
  const enabledSelectedPreview = state.forums.filter((f) => f.enabled && selectedIdsPreview.includes(Number(f.id)));
  if (liveCollect && enabledSelectedPreview.length === 0) {
    liveCollect = false;
    showToast("当前未勾选任何外部数据源，本次将直接基于已有上下文与知识作答");
  }

  const stage = document.getElementById("qa-stage");
  stage.classList.remove("centered");
  stage.classList.add("compact");
  document.getElementById("studio-hero").classList.add("hidden");
  document.getElementById("source-popover").classList.add("hidden");
  const fPop = document.getElementById("followup-source-popover");
  if (fPop) fPop.classList.add("hidden");

  const statusBar = document.getElementById("stream-status-bar");
  const spinner = document.getElementById("telemetry-spinner");
  const statusMsg = document.getElementById("telemetry-msg");
  const statusKw = document.getElementById("telemetry-kw");
  const grid = document.getElementById("qa-result-grid");
  const turnsContainer = document.getElementById("turns-container");
  const floorsList = document.getElementById("res-floors-list");

  if (window.CompanionBridge && window.CompanionBridge.setKeepAlive) {
    window.CompanionBridge.setKeepAlive(true, `正在检索并综合分析：${String(question || "").slice(0, 28)}`);
  }

  const prevCtx = isFollowup ? getCombinedPreviousContext() : "";
  const convHistorySnapshot = isFollowup ? getStructuredConversationHistory(state.turns) : [];
  const baseTurns = isFollowup ? state.turns.map((t) => ({ ...t })) : [];
  const baseCites = isFollowup
    ? state.activeCitations.map((c) => {
        const copy = { ...c };
        delete copy._isNewInTurn;
        return copy;
      })
    : [];
  const baseReceipts = isFollowup ? state.sourceReceipts.map((r) => ({ ...r })) : [];
  const prevCitationsSnapshot = isFollowup ? [...baseCites] : null;

  const turnObj = { question: question || "多模态附件分析", markdown: "", created_at: nowShortStamp(), attachments };
  const turnIdx = baseTurns.length;
  baseTurns.push(turnObj);

  if (!isFollowup) {
    clearLinkedNoteContext();
    resetTurnTocState();
  }

  const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const taskQaId = isFollowup && state.currentQaId ? state.currentQaId : Date.now();
  const task = {
    taskId,
    qaId: taskQaId,
    isFollowup,
    liveCollect,
    question: (baseTurns[0] && baseTurns[0].question) || turnObj.question,
    currentQuestion: turnObj.question,
    turns: baseTurns,
    currentTurn: turnObj,
    citations: baseCites,
    sourceReceipts: baseReceipts,
    keywordsZh: "",
    keywordsEn: "",
    statusMsg: isFollowup && !liveCollect ? "正在承接上下文进行深度追问解答..." : "正在启动分析与检索...",
    status: "running",
    startedAt: Date.now(),
    elapsedSec: 0,
    truncated: false,
    truncateReason: "",
    errorMsg: "",
    abortController: new AbortController(),
    abortedByUser: false,
    dismissedBanner: false,
    draftSaved: false,
    lastDraftSaveMs: 0,
    _draftSaving: false,
    linkedNoteId: isFollowup ? state.activeLinkedNoteId : null,
    linkedNoteTitle: isFollowup ? state.activeLinkedNoteTitle : "",
    linkedNoteSyncedTurnCount: isFollowup ? state.linkedNoteSyncedTurnCount : 0,
    jointNoteTitles: isFollowup ? [...(state.activeJointNoteTitles || [])] : [],
    retryArgs: { question, liveCollect, isFollowup, attachments },
    liveTurnDiv: null,
    liveProseEl: null,
    liveStatusBar: null,
  };

  // Mount isolated task into foreground view
  state.activeTask = task;
  state.viewingTaskId = task.taskId;
  state.currentQaId = task.qaId;
  state.turns = task.turns;
  state.activeCitations = task.citations;
  state.sourceReceipts = task.sourceReceipts;
  if (!isFollowup) {
    state.sourceFilterKey = "all";
    turnsContainer.innerHTML = "";
    floorsList.innerHTML = "";
    document.getElementById("res-floors-count").textContent = "0 篇";
    document.getElementById("sources-search-row")?.classList.add("hidden");
    renderSourceReceiptsBar();
  }

  const attSummaryHtml = attachments.length
    ? `<div class="muted" style="font-size:12px;margin-bottom:8px;">附带文件：${attachments.map((a) => escapeHtml(a.filename)).join("、")}</div>`
    : "";

  const turnDiv = document.createElement("div");
  turnDiv.className = "turn-block";
  turnDiv.id = `turn-block-${turnIdx}`;
  turnDiv.dataset.turnIdx = String(turnIdx);
  turnDiv.innerHTML = `
    ${buildTurnHeaderHtml(turnObj, turnIdx, { totalTurns: task.turns.length, mainBadgeLabel: task.linkedNoteId ? "已载入笔记" : "主回答" })}
    ${attSummaryHtml}
    ${buildTurnLiveBarHtml(task)}
    <div class="prose turn-prose"><p class="muted">${isFollowup && !liveCollect ? "正在承接完整上下文深度追问解答..." : "正在剖析问题并搜集多源解答..."}</p></div>
  `;
  turnsContainer.appendChild(turnDiv);
  bindTurnTocTriggers(turnDiv);
  refreshTurnTocUi();
  task.liveTurnDiv = turnDiv;
  task.liveProseEl = turnDiv.querySelector(".turn-prose");
  task.liveStatusBar = turnDiv.querySelector(".turn-live-bar");
  const turnStopBtn = task.liveStatusBar && task.liveStatusBar.querySelector(".btn-turn-stop");
  if (turnStopBtn) turnStopBtn.addEventListener("click", stopActiveTask);

  if (isFollowup) {
    const ap = document.getElementById("answer-pane");
    if (window.innerWidth > 1024 && ap && ap.scrollHeight > ap.clientHeight + 2) {
      const aRect = ap.getBoundingClientRect();
      const tRect = turnDiv.getBoundingClientRect();
      ap.scrollTo({ top: Math.max(0, ap.scrollTop + (tRect.top - aRect.top) - 18), behavior: "smooth" });
    } else {
      turnDiv.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  } else if (typeof window.__WCF_RESET_READING_VIEW__ === "function") {
    window.__WCF_RESET_READING_VIEW__();
  }

  statusBar.classList.remove("hidden");
  spinner.classList.remove("hidden");
  grid.classList.remove("hidden");
  statusMsg.textContent = task.statusMsg;
  statusKw.textContent = "";
  syncTurnLiveBar(task);
  syncActiveTaskBanner();

  let liveHistRefreshMs = 0;
  let lastLiveMetaMs = 0;
  const elapsedTimer = setInterval(() => {
    if (task.status !== "running") return;
    task.elapsedSec = Math.max(0, Math.round((Date.now() - task.startedAt) / 1000));
    syncTurnLiveBar(task);
    syncActiveTaskBanner();
  }, 1000);

  const setTaskStatus = (msg, kw = null) => {
    if (typeof msg === "string") task.statusMsg = msg;
    if (typeof kw === "string") task.keywordsZh = kw;
    if (isViewingTask(task)) {
      if (typeof msg === "string") statusMsg.textContent = msg;
      if (typeof kw === "string") statusKw.textContent = kw ? `重写检索式：${kw}` : "";
      syncTurnLiveBar(task);
    }
    syncActiveTaskBanner();
    const drawer = document.getElementById("history-drawer");
    const now = Date.now();
    if (drawer && !drawer.classList.contains("hidden") && now - liveHistRefreshMs > 900) {
      liveHistRefreshMs = now;
      renderHistoryDrawer();
    }
  };

  let rafScheduled = false;
  const scheduleTurnRender = () => {
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      if (!isViewingTask(task) || !task.liveProseEl || !task.liveProseEl.isConnected) return;
      task.liveProseEl.innerHTML = renderRichMarkdown(turnObj.markdown);
      bindCiteButtons(task.liveProseEl, task.citations, "floor-card-", "self");
    });
  };

  let stalledTimeout = false;
  let stallTimer = null;

  try {
    const userSettingsPayload = buildUserSettingsPayload();
    const userCookiesPayload = buildUserCookiesPayload();
    const selectedIds = Array.from(state.selectedForumIds);
    const activeForums = state.forums.filter((f) => f.enabled && selectedIds.includes(Number(f.id)));
    const xhsForum = activeForums.find((f) => detectPlatformKey(f) === "xiaohongshu");
    const zhihuForum = activeForums.find((f) => detectPlatformKey(f) === "zhihu");
    const isCompanionV2 =
      state.companionInstalled &&
      Number(String(state.companionVersion || "0").split(".")[0] || 0) >= 2;
    const pureCloudKeys = new Set(["muchong", "reddit", "notebooklm", "xiaohongshu", "zhihu"]);
    const pureOpenHosts = /(?:^|\.)(?:wikipedia\.org|stackoverflow\.com|stackexchange\.com|arxiv\.org|news\.ycombinator\.com|github\.com)$/i;
    const genericCompanionForums = isCompanionV2
      ? activeForums.filter((f) => {
          const pk = detectPlatformKey(f);
          if (pureCloudKeys.has(pk)) return false;
          let h = "";
          try { h = new URL(f.base_url).hostname.toLowerCase(); } catch { h = ""; }
          const hasSavedAuth = Boolean(state.authSessions && state.authSessions[pk] && state.authSessions[pk].cookieHeader);
          const isVideoOrDynamic =
            ["bilibili", "youtube", "douyin", "weibo", "twitter"].includes(pk) ||
            /(?:^|\.)(?:juejin\.cn|csdn\.net|v2ex\.com|cnblogs\.com|douban\.com|segmentfault\.com|oschina\.net)$/i.test(h);
          const hasTpl = Boolean(f.search_url_template && f.search_url_template.includes("{query}"));
          if (isVideoOrDynamic) return true;
          if (pureOpenHosts.test(h) && !hasSavedAuth) return false;
          return hasSavedAuth || hasTpl;
        })
      : [];

    let precomputedPlan = null;
    let clientCollectedThreads = [];
    const companionNotes = {};

    // Local-only mode (`liveCollect === false` & first turn): search visitor's OWN LocalVault saved threads!
    if (!liveCollect && !isFollowup && window.LocalVault && window.LocalVault.isUnlocked()) {
      setTaskStatus("正在检索您本地存档文件夹中的已存原帖与评论...");
      const localMatches = await window.LocalVault.searchLocalThreads(turnObj.question, 12);
      if (localMatches.length > 0) {
        clientCollectedThreads = localMatches;
      }
    }

    if (task.abortedByUser || task.abortController.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    // If live collection includes Xiaohongshu, Zhihu, Video Platforms, or Logged-In/Custom Sources AND Browser Companion is installed:
    if (liveCollect && (xhsForum || zhihuForum || genericCompanionForums.length > 0) && state.companionInstalled && window.CompanionBridge) {
      try {
        setTaskStatus("正在剖析问题并生成各平台专属检索词...");
        const rwRes = await apiFetch("/api/query-rewrite", {
          method: "POST",
          signal: task.abortController.signal,
          body: JSON.stringify({
            question: turnObj.question,
            user_settings: userSettingsPayload,
            previous_context: isFollowup ? prevCtx : "",
            is_followup: isFollowup,
            stateless: true,
          }),
        });
        if (task.abortedByUser || task.abortController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (rwRes && rwRes.plan) {
          precomputedPlan = rwRes.plan;
          const xhsQueries = precomputedPlan.xhs_queries || precomputedPlan.zh_queries || [turnObj.question];
          const zhQueries = precomputedPlan.zh_queries || [turnObj.question];
          const enQueries = precomputedPlan.en_queries || [precomputedPlan.en_query || turnObj.question];
          setTaskStatus(null, zhQueries.join(" / "));

          const pendingNames = new Set(
            [
              xhsForum ? "小红书" : "",
              zhihuForum ? "知乎" : "",
              ...genericCompanionForums.map((gf) => shortSourceLabel(gf.name)),
            ].filter(Boolean)
          );
          const doneSummaries = [];
          const refreshCompanionStatus = () => {
            if (task.abortedByUser) return;
            const donePart = doneSummaries.length ? `${doneSummaries.join("，")}` : "";
            const waitPart = pendingNames.size ? `正在后台助采：${Array.from(pendingNames).join("、")}...` : "本机后台助采完成，正在提交云端筛选与深度综合...";
            setTaskStatus(donePart ? `${donePart}；${waitPart}` : waitPart);
          };
          refreshCompanionStatus();

          const jobs = [];
          if (xhsForum) {
            const fMaxXhs = Math.max(1, Number(xhsForum.max_results || 5));
            const maxNotes = Math.min(55, Math.max(Math.ceil(fMaxXhs * 2.0) + 8, 18));
            jobs.push(
              window.CompanionBridge.searchXiaohongshu(xhsQueries, maxNotes, xhsForum)
                .then(async (out) => {
                  pendingNames.delete("小红书");
                  const cnt = out && Array.isArray(out.threads) ? out.threads.length : 0;
                  if (cnt > 0) {
                    clientCollectedThreads.push(...out.threads);
                    doneSummaries.push(`小红书命中 ${cnt} 篇`);
                    await window.LocalVault.appendRunLog(
                      `浏览器伴侣小红书后台助采完成：命中 ${cnt} 篇候选笔记（检索词：${xhsQueries.join(" / ")}）`
                    );
                  } else {
                    const msg = (out && out.note) || "小红书未命中匹配笔记";
                    companionNotes.xiaohongshu = msg;
                    doneSummaries.push("小红书 0 篇");
                    if (/安全验证|未登录|尚未登录|请先|过期/.test(msg)) showToast(msg);
                    await window.LocalVault.appendRunLog(`浏览器伴侣小红书提示：${msg}`);
                  }
                  refreshCompanionStatus();
                })
                .catch(async (err) => {
                  pendingNames.delete("小红书");
                  const errMsg = (err && err.message) || "小红书后台助采异常";
                  companionNotes.xiaohongshu = errMsg;
                  doneSummaries.push("小红书异常");
                  showToast(errMsg, true);
                  if (window.LocalVault && window.LocalVault.isUnlocked()) {
                    await window.LocalVault.appendRunLog(`浏览器伴侣小红书异常：${errMsg}`).catch(() => {});
                  }
                  refreshCompanionStatus();
                })
            );
          }
          if (zhihuForum) {
            const fMaxZh = Math.max(1, Number(zhihuForum.max_results || 5));
            const maxZh = Math.min(60, Math.max(Math.ceil(fMaxZh * 1.6) + 6, 16));
            jobs.push(
              window.CompanionBridge.searchZhihu(zhQueries, maxZh, zhihuForum)
                .then(async (out) => {
                  pendingNames.delete("知乎");
                  const cnt = out && Array.isArray(out.threads) ? out.threads.length : 0;
                  if (cnt > 0) {
                    clientCollectedThreads.push(...out.threads);
                    doneSummaries.push(`知乎命中 ${cnt} 篇`);
                    await window.LocalVault.appendRunLog(
                      `浏览器伴侣知乎后台助采完成：命中 ${cnt} 篇候选问答/专栏`
                    );
                  } else {
                    const msg = (out && out.note) || "知乎未命中匹配问答/专栏";
                    companionNotes.zhihu = msg;
                    doneSummaries.push("知乎 0 篇");
                    if (/安全验证|未登录|登录个人账号|请先|过期/.test(msg)) showToast(msg);
                    await window.LocalVault.appendRunLog(`浏览器伴侣知乎提示：${msg}`);
                  }
                  refreshCompanionStatus();
                })
                .catch(async (err) => {
                  pendingNames.delete("知乎");
                  const errMsg = (err && err.message) || "知乎后台助采异常";
                  companionNotes.zhihu = errMsg;
                  doneSummaries.push("知乎异常");
                  showToast(errMsg, true);
                  if (window.LocalVault && window.LocalVault.isUnlocked()) {
                    await window.LocalVault.appendRunLog(`浏览器伴侣知乎异常：${errMsg}`).catch(() => {});
                  }
                  refreshCompanionStatus();
                })
            );
          }
          for (const gf of genericCompanionForums) {
            const gfLabel = shortSourceLabel(gf.name);
            const fMaxG = Math.max(1, Number(gf.max_results || 5));
            const maxG = Math.min(55, Math.max(Math.ceil(fMaxG * 2.4) + 8, 22));
            const gfQueries = (gf.lang || "").toLowerCase() === "en" ? enQueries : zhQueries;
            jobs.push(
              window.CompanionBridge.searchGenericSource(gfQueries, maxG, gf)
                .then(async (out) => {
                  pendingNames.delete(gfLabel);
                  const cnt = out && Array.isArray(out.threads) ? out.threads.length : 0;
                  if (cnt > 0) {
                    clientCollectedThreads.push(...out.threads);
                    doneSummaries.push(`${gfLabel}命中 ${cnt} 条`);
                    await window.LocalVault.appendRunLog(`浏览器伴侣助采「${gfLabel}」完成：命中 ${cnt} 条`);
                  } else {
                    const msg = (out && out.note) || `${gfLabel} 伴侣未命中，将由云端继续兜底`;
                    companionNotes[String(gf.id)] = msg;
                    doneSummaries.push(`${gfLabel}转云端`);
                    if (/安全验证|人机验证|未登录/.test(msg)) showToast(msg);
                    await window.LocalVault.appendRunLog(`浏览器伴侣「${gfLabel}」提示：${msg}`);
                  }
                  refreshCompanionStatus();
                })
                .catch(async (err) => {
                  pendingNames.delete(gfLabel);
                  const errMsg = (err && err.message) || `${gfLabel} 后台助采异常`;
                  companionNotes[String(gf.id)] = errMsg;
                  doneSummaries.push(`${gfLabel}转云端`);
                  if (window.LocalVault && window.LocalVault.isUnlocked()) {
                    await window.LocalVault.appendRunLog(`浏览器伴侣「${gfLabel}」异常：${errMsg}`).catch(() => {});
                  }
                  refreshCompanionStatus();
                })
            );
          }
          await Promise.all(jobs);
        }
      } catch (compErr) {
        if (task.abortedByUser || task.abortController.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        console.warn("Companion pre-collect skipped:", compErr);
        const msg = (compErr && compErr.message) || "伴侣预处理跳过";
        if (window.LocalVault && window.LocalVault.isUnlocked()) {
          window.LocalVault.appendRunLog(`伴侣预检索跳过：${msg}`).catch(() => {});
        }
      }
    }

    if (task.abortedByUser || task.abortController.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalledTimeout = true;
        try { task.abortController.abort(); } catch (_e) {}
      }, 75000);
    };
    resetStallTimer();

    const res = await fetch("/api/ask/stream", {
      method: "POST",
      signal: task.abortController.signal,
      headers: {
        "Content-Type": "application/json",
        ...(state.authToken ? { Authorization: `Bearer ${state.authToken}` } : {}),
      },
      body: JSON.stringify({
        question: turnObj.question,
        live_collect: liveCollect,
        forum_ids: selectedIds,
        previous_context: prevCtx,
        conversation_history: convHistorySnapshot,
        reuse_citations: prevCitationsSnapshot,
        attachments,
        is_followup: isFollowup,
        parent_qa_id: task.qaId,
        stateless: true,
        user_settings: userSettingsPayload,
        user_forums: state.forums,
        user_cookies: userCookiesPayload,
        client_collected_threads: clientCollectedThreads,
        precomputed_plan: precomputedPlan,
        companion_meta: {
          installed: Boolean(state.companionInstalled),
          version: state.companionVersion || "",
          notes: companionNotes,
        },
      }),
    });
    resetStallTimer();

    if (!res.ok || !res.body) throw new Error(`请求失败 (${res.status})`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let newCiteInTurnCount = 0;
    let receivedDone = false;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetStallTimer();
        buf += decoder.decode(value, { stream: true });
        const chunks = buf.split("\n\n");
        buf = chunks.pop() || "";

        for (const blk of chunks) {
          const line = blk.trim();
          if (!line.startsWith("data:")) continue;
          let ev;
          try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }

          const matchCiteToReceipt = (c, rec) =>
            (c.forum_id != null && rec.forum_id != null && Number(c.forum_id) === Number(rec.forum_id)) ||
            (rec.forum_name && shortSourceLabel(c.forum_name) === shortSourceLabel(rec.forum_name));

          if (ev.type === "keywords") {
            task.keywordsEn = ev.keywords_en || task.keywordsEn;
            setTaskStatus(null, ev.keywords_zh || "");
          } else if (ev.type === "status") {
            setTaskStatus(ev.message || "");
          } else if (ev.type === "source_init") {
            const incoming = (ev.sources || []).map((s) => ({
              forum_id: s.forum_id,
              forum_name: s.forum_name,
              count: isFollowup
                ? task.citations.filter((c) => matchCiteToReceipt(c, s)).length
                : 0,
              target: s.target,
              note: "",
              pending: true,
            }));
            if (isFollowup && task.sourceReceipts.length > 0) {
              for (const inc of incoming) {
                const idx = task.sourceReceipts.findIndex(
                  (r) =>
                    (r.forum_id != null && Number(r.forum_id) === Number(inc.forum_id)) ||
                    shortSourceLabel(r.forum_name) === shortSourceLabel(inc.forum_name)
                );
                if (idx >= 0) task.sourceReceipts[idx] = { ...task.sourceReceipts[idx], forum_id: inc.forum_id, pending: true };
                else task.sourceReceipts.push(inc);
              }
            } else {
              task.sourceReceipts.splice(0, task.sourceReceipts.length, ...incoming);
            }
            if (isViewingTask(task)) {
              state.sourceReceipts = task.sourceReceipts;
              renderSourceReceiptsBar();
            }
            syncActiveTaskBanner();
          } else if (ev.type === "source_receipt") {
            const rec = ev.receipt;
            if (rec) {
              const totalForSource = isFollowup
                ? task.citations.filter((c) => matchCiteToReceipt(c, rec)).length
                : rec.count;
              const mergedRec = { ...rec, count: totalForSource, pending: false };
              const idx = task.sourceReceipts.findIndex(
                (r) =>
                  (r.forum_id != null && Number(r.forum_id) === Number(rec.forum_id)) ||
                  shortSourceLabel(r.forum_name) === shortSourceLabel(rec.forum_name)
              );
              if (idx >= 0) {
                task.sourceReceipts[idx] = mergedRec;
              } else {
                task.sourceReceipts.push(mergedRec);
              }
              if (isViewingTask(task)) {
                state.sourceReceipts = task.sourceReceipts;
                renderRightSourcesPane();
              }
              syncActiveTaskBanner();
            }
          } else if (ev.type === "warning") {
            if (ev.message.includes("登录") || ev.message.includes("验证") || ev.message.includes("过期") || ev.message.includes("伴侣")) {
              showToast(ev.message);
            }
          } else if (ev.type === "citation") {
            const cleanCite = {
              ...ev.citation,
              thread_title: stripInlineHighlightTags(ev.citation.thread_title),
              reply_author: stripInlineHighlightTags(ev.citation.reply_author),
            };
            const citeObj = isFollowup ? { ...cleanCite, _isNewInTurn: true } : cleanCite;
            task.citations.push(citeObj);
            newCiteInTurnCount++;
            if (isViewingTask(task) && isFollowup) {
              const hasOldSrcFilter =
                state.sourceFilterKey !== "all" ||
                Boolean(sourcesSearchState.query.trim()) ||
                Boolean(sourcesSearchState.citedOnly) ||
                Boolean(sourcesSearchState.aiMatches.length);
              if (hasOldSrcFilter) {
                state.sourceFilterKey = "all";
                resetSourcesSearchState();
              }
            }
            const pRec = task.sourceReceipts.find((r) => matchCiteToReceipt(citeObj, r));
            if (pRec && pRec.pending) {
              pRec.count = task.citations.filter((c) => matchCiteToReceipt(c, pRec)).length;
            }
            if (isViewingTask(task)) {
              state.activeCitations = task.citations;
              renderRightSourcesPane();
            }
            syncActiveTaskBanner();
            persistTaskDraft(task, false);
          } else if (ev.type === "delta") {
            turnObj.markdown += ev.text;
            scheduleTurnRender();
            const nowMs = Date.now();
            if (nowMs - lastLiveMetaMs >= 180) {
              lastLiveMetaMs = nowMs;
              syncTurnLiveBar(task);
            }
            persistTaskDraft(task, false);
          } else if (ev.type === "done") {
            receivedDone = true;
            if (ev.keywords_zh) task.keywordsZh = ev.keywords_zh;
            if (ev.keywords_en) task.keywordsEn = ev.keywords_en;
            if (Array.isArray(ev.source_receipts) && ev.source_receipts.length) {
              if (isFollowup) {
                for (const r of ev.source_receipts) {
                  const totalForSrc = task.citations.filter((c) => matchCiteToReceipt(c, r)).length;
                  const idx = task.sourceReceipts.findIndex(
                    (x) =>
                      (x.forum_id != null && Number(x.forum_id) === Number(r.forum_id)) ||
                      shortSourceLabel(x.forum_name) === shortSourceLabel(r.forum_name)
                  );
                  if (idx >= 0) task.sourceReceipts[idx] = { ...r, count: totalForSrc, pending: false };
                  else task.sourceReceipts.push({ ...r, count: totalForSrc, pending: false });
                }
              } else {
                task.sourceReceipts.splice(
                  0,
                  task.sourceReceipts.length,
                  ...ev.source_receipts.map((r) => ({ ...r, pending: false }))
                );
              }
            }
            const isTruncated = Boolean(ev.truncated) || looksLikeTruncatedTail(turnObj.markdown);
            task.truncated = isTruncated;
            task.truncateReason = ev.truncate_reason || (isTruncated ? "incomplete_tail" : "");
            task.elapsedSec = Math.max(1, Math.round(ev.duration_sec || (Date.now() - task.startedAt) / 1000));
            task.status = "done";
            if (isTruncated) {
              task.statusMsg = `生成在末尾发生截断 · 已保留 ${turnObj.markdown.length} 字（可点击下方「无缝续写剩余内容」继续补齐）`;
            } else if (isFollowup && !liveCollect) {
              task.statusMsg = `追问完成 · 已基于完整上下文与 ${task.citations.length} 条溯源作答（已自动写入本地存档）`;
            } else if (isFollowup && liveCollect) {
              task.statusMsg =
                newCiteInTurnCount > 0
                  ? `追问完成 · 本轮新增 ${newCiteInTurnCount} 篇，累计 ${task.citations.length} 篇原帖与评论（已自动写入本地存档）`
                  : `追问完成 · 累计 ${task.citations.length} 篇原帖（本轮无重复新增，已自动写入本地存档）`;
            } else {
              task.statusMsg = `已完成 · 共检索收录 ${task.citations.length} 篇原帖与评论记录（已自动写入本地存档）`;
            }

            if (isViewingTask(task)) {
              state.currentQaId = task.qaId;
              state.turns = task.turns;
              state.activeCitations = task.citations;
              state.sourceReceipts = task.sourceReceipts;
              spinner.classList.add("hidden");
              statusMsg.textContent = task.statusMsg;
              syncTurnLiveBar(task);
              renderRightSourcesPane();
              document.getElementById("followup-box").classList.remove("hidden");
              if (!task.citations.length && !task.sourceReceipts.length) {
                floorsList.innerHTML = `<div class="ref-card"><p class="muted">暂未命中直接原帖，已结合可靠知识为您作答。</p></div>`;
              }
              if (isTruncated) {
                appendTaskRecoveryActions(task.liveTurnDiv, task.liveProseEl, task);
              }
            }

            // Wait for any in-flight throttled draft write before persisting final record (prevents stale draft race!)
            if (task._draftPromise) {
              await task._draftPromise.catch(() => {});
            }
            // Persist history (.json + .md), collected threads, and run log strictly from isolated `task`!
            try {
              const fullMd = getCombinedConversationMarkdown(task.turns);
              await window.LocalVault.saveSearchRecord({
                id: task.qaId,
                question: task.question,
                keywords_zh: task.keywordsZh || "",
                keywords_en: task.keywordsEn || "",
                ai_answer: fullMd,
                turns: task.turns,
                citations: sanitizeCitationsForStorage(task.citations),
                source_receipts: task.sourceReceipts,
                duration_sec: ev.duration_sec || 0,
              });
              if (Array.isArray(ev.collected_threads) && ev.collected_threads.length > 0) {
                await window.LocalVault.upsertThreads(ev.collected_threads);
              }
              const recSummary = (task.sourceReceipts || [])
                .map((r) => `${shortSourceLabel(r.forum_name)}:${r.count}篇`)
                .join(", ");
              await window.LocalVault.appendRunLog(
                `完成检索「${turnObj.question.slice(0, 40)}」| 耗时 ${ev.duration_sec || 0}s | 共 ${task.citations.length} 篇 (${recSummary || "本地/直答"})`
              );
            } catch (saveErr) {
              console.error("LocalVault save error:", saveErr);
            }

            if (isViewingTask(task)) {
              updateLinkedNoteContextBarUi();
            } else {
              const labelRaw = task.isFollowup && task.currentQuestion ? task.currentQuestion : task.question;
              const shortTitle = labelRaw.slice(0, 18) + (labelRaw.length > 18 ? "…" : "");
              const kindLabel = task.isFollowup ? "追问" : "检索";
              showToast(
                task.truncated
                  ? `后台${kindLabel}「${shortTitle}」在末尾被截断，点顶部横条可一键无缝续写`
                  : `✓ 后台${kindLabel}「${shortTitle}」已完成（${task.citations.length} 篇溯源），可点顶部横条立即查看`,
                task.truncated
              );
            }
            await refreshGlobalState();
            syncActiveTaskBanner();
          }
        }
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }

    if (isViewingTask(task) && task.liveProseEl && task.liveProseEl.isConnected) {
      task.liveProseEl.innerHTML = renderRichMarkdown(turnObj.markdown);
      bindCiteButtons(task.liveProseEl, task.citations, "floor-card-", "self");
      assignTurnSectionAnchors();
    }

    // Graceful recovery when upstream/edge SSE stream closes early without emitting `done`
    if (!receivedDone) {
      task.sourceReceipts.forEach((r) => { r.pending = false; });
      if (!turnObj.markdown.trim()) {
        throw new Error("模型流式连接提前中断，未收到正文输出，请点击重试本轮");
      }

      task.elapsedSec = Math.max(1, Math.round((Date.now() - task.startedAt) / 1000));
      task.status = "partial";
      task.statusMsg = `连接中途断开 · 已保留已生成的 ${turnObj.markdown.length} 字与全部 ${task.citations.length} 篇溯源（可一键无缝续写）`;
      await persistTaskDraft(task, true);
      await refreshGlobalState();

      if (isViewingTask(task)) {
        spinner.classList.add("hidden");
        statusMsg.textContent = task.statusMsg;
        syncTurnLiveBar(task);
        renderRightSourcesPane();
        document.getElementById("followup-box").classList.remove("hidden");
        appendTaskRecoveryActions(task.liveTurnDiv, task.liveProseEl, task);
      } else {
        showToast(`后台${task.isFollowup ? "追问" : "检索"}中途断开，已为您保留 ${turnObj.markdown.length} 字与 ${task.citations.length} 篇溯源`, true);
      }
    }
  } catch (err) {
    task.elapsedSec = Math.max(1, Math.round((Date.now() - task.startedAt) / 1000));
    const errMsg = task.abortedByUser
      ? `已手动停止当前${task.isFollowup ? "追问" : "检索"}`
      : stalledTimeout
      ? "上游模型长时间无响应已自动断开（可点击无缝续写或重试本轮）"
      : (err && err.message) || "网络或模型异常";
    task.errorMsg = errMsg;
    task.sourceReceipts.forEach((r) => { r.pending = false; });

    if (!turnObj.markdown.trim()) {
      const idx = task.turns.indexOf(turnObj);
      if (idx >= 0) task.turns.splice(idx, 1);
      task.status = task.abortedByUser ? "aborted" : "error";
      task.statusMsg = task.abortedByUser ? `已手动停止${task.isFollowup ? "追问" : "检索"}` : stalledTimeout ? "响应超时已自动断开" : `${task.isFollowup ? "追问" : "检索"}中断`;
      if (task.citations.length > 0) {
        await persistTaskDraft(task, true);
        await refreshGlobalState();
      }
    } else {
      task.status = task.abortedByUser ? "aborted" : "partial";
      task.statusMsg = task.abortedByUser
        ? `已手动停止 · 已保留 ${turnObj.markdown.length} 字与 ${task.citations.length} 篇溯源`
        : stalledTimeout
        ? "响应超时已自动断开（已保留已生成正文）"
        : "生成中断（已保留已生成正文）";
      await persistTaskDraft(task, true);
      await refreshGlobalState();
    }

    showToast(errMsg, !task.abortedByUser);
    if (isViewingTask(task)) {
      spinner.classList.add("hidden");
      statusMsg.textContent = task.statusMsg;
      syncTurnLiveBar(task);
      renderRightSourcesPane();
      document.getElementById("followup-box").classList.remove("hidden");
      if (turnObj.markdown.trim() && task.liveProseEl && task.liveProseEl.isConnected) {
        task.liveProseEl.innerHTML = renderRichMarkdown(turnObj.markdown);
        bindCiteButtons(task.liveProseEl, task.citations, "floor-card-", "self");
        assignTurnSectionAnchors();
      }
      appendTaskRecoveryActions(task.liveTurnDiv, task.liveProseEl, task);
    }

    if (window.LocalVault && window.LocalVault.isUnlocked()) {
      window.LocalVault.appendRunLog(`检索${task.abortedByUser ? "中止" : "异常"}「${turnObj.question.slice(0, 30)}」: ${errMsg}`).catch(() => {});
    }
  } finally {
    clearInterval(elapsedTimer);
    if (window.CompanionBridge && window.CompanionBridge.setKeepAlive && !state.nrFollowupBusy) {
      window.CompanionBridge.setKeepAlive(false, "");
    }
    state.qaSearchBusy = false;
    syncTurnLiveBar(task);
    syncActiveTaskBanner();
    if (isViewingTask(task)) {
      assignTurnSectionAnchors();
      refreshTurnTocUi();
    }
    const drawer = document.getElementById("history-drawer");
    if (drawer && !drawer.classList.contains("hidden")) {
      renderHistoryDrawer();
    }
  }
}

// ---------------------------------------------------------------------------
// Lab Notes (With Interactive [n] Citation Trace-Back!)
// ---------------------------------------------------------------------------

function openQuickSaveNoteModal({ modalTitle, title, category, content, comment = "", source_name = "", source_url = "", citations = [], showContentInput = false }) {
  state.pendingNotePayload = { source_name, source_url, citations };
  document.getElementById("save-note-modal-title").textContent = modalTitle || "存入我的笔记";
  document.getElementById("sn-title").value = title || "";
  document.getElementById("sn-category").value = category || (state.noteCategories[0] || "检索总结");
  document.getElementById("sn-comment").value = comment || "";
  document.getElementById("sn-content").value = content || "";
  document.getElementById("sn-content-wrap").classList.toggle("hidden", !showContentInput);
  document.getElementById("save-note-modal").classList.remove("hidden");
  document.getElementById("sn-category").focus();
}

async function confirmSaveNoteModal() {
  const title = document.getElementById("sn-title").value.trim();
  const category = document.getElementById("sn-category").value.trim() || "未分类";
  const content = document.getElementById("sn-content").value.trim();
  const user_comment = document.getElementById("sn-comment").value.trim();
  if (!title || !content) {
    showToast("请填写笔记标题和内容", true);
    return;
  }
  const extra = state.pendingNotePayload || {};
  const allNotes = await window.LocalVault.loadNotes();
  const nextId = allNotes.reduce((m, x) => Math.max(m, Number(x.id || 0)), 0) + 1;
  const nowStr = new Date().toISOString().replace("T", " ").slice(0, 19);
  const newNote = {
    id: nextId,
    title,
    category,
    content,
    user_comment,
    source_name: extra.source_name || "",
    source_url: extra.source_url || "",
    origin: "self",
    citations: sanitizeCitationsForStorage(extra.citations || []),
    created_at: nowStr,
    updated_at: nowStr,
  };
  allNotes.unshift(newNote);
  await window.LocalVault.saveNotes(allNotes);
  await window.LocalVault.writeNoteMarkdown(newNote);
  await window.LocalVault.appendRunLog(`新增笔记《${title.slice(0, 32)}》[分类: ${category}]`);
  document.getElementById("save-note-modal").classList.add("hidden");
  showToast(`已归类存入本地「${category}」`);
  await refreshGlobalState();
  if (document.getElementById("tab-notes").classList.contains("active")) loadNotes();
}

function renderCategoryFilterPills(categories) {
  const bar = document.getElementById("note-cat-pills");
  const allCats = ["", ...(categories || [])];
  bar.innerHTML = allCats
    .map((c) => {
      const label = c === "" ? "全部" : c;
      const active = state.notesFilterCat === c ? "active" : "";
      return `<button type="button" class="pill-btn ${active}" data-cat="${escapeHtml(c)}">${escapeHtml(label)}</button>`;
    })
    .join("");

  bar.querySelectorAll(".pill-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.notesFilterCat = btn.dataset.cat;
      loadNotes();
    });
  });
}

function updateNotesBatchBarUi() {
  const bar = document.getElementById("notes-batch-bar");
  if (!bar) return;
  const visible = state.notesList || [];
  bar.classList.toggle("hidden", visible.length === 0);

  const visibleIdSet = new Set(visible.map((n) => String(n.id)));
  for (const sid of Array.from(state.selectedNoteIds)) {
    if (!visibleIdSet.has(sid)) state.selectedNoteIds.delete(sid);
  }
  const selCount = state.selectedNoteIds.size;

  const chkAll = document.getElementById("chk-notes-select-all");
  const summaryEl = document.getElementById("notes-select-summary");
  const clearBtn = document.getElementById("btn-notes-clear-sel");
  const jointBtn = document.getElementById("btn-notes-joint-followup");
  const shareBtn = document.getElementById("btn-notes-batch-share");
  const delBtn = document.getElementById("btn-notes-batch-delete");

  if (chkAll) {
    chkAll.checked = visible.length > 0 && selCount === visible.length;
    chkAll.indeterminate = selCount > 0 && selCount < visible.length;
  }
  if (summaryEl) {
    summaryEl.textContent = selCount > 0 ? `已选 ${selCount} / ${visible.length} 篇` : `全选当前（${visible.length} 篇）`;
  }
  if (clearBtn) clearBtn.classList.toggle("hidden", selCount === 0);
  if (jointBtn) {
    jointBtn.disabled = selCount === 0;
    jointBtn.textContent = selCount > 0 ? `基于选中笔记联合追问 (${selCount}) ↗` : "基于选中笔记联合追问 ↗";
  }
  if (shareBtn) shareBtn.disabled = selCount === 0;
  if (delBtn) {
    delBtn.disabled = selCount === 0;
    delBtn.textContent = selCount > 0 ? `批量删除 (${selCount})` : "批量删除";
  }
  const notesPdfBtn = document.getElementById("btn-export-all-notes-pdf");
  if (notesPdfBtn) {
    notesPdfBtn.textContent = selCount > 0 ? `导出 PDF (${selCount})` : "导出 PDF (.pdf)";
  }
  if (typeof updateStickyFilterBadges === "function") updateStickyFilterBadges();
}

const notesAiState = {
  loading: false,
  query: "",
  mode: "",
  note: "",
  matches: [], // [{ noteId, reason, confidence }]
  abortCtrl: null,
};

function clearNotesAiSearch(rerender = false) {
  if (notesAiState.abortCtrl) {
    try { notesAiState.abortCtrl.abort(); } catch (_e) {}
    notesAiState.abortCtrl = null;
  }
  notesAiState.loading = false;
  notesAiState.mode = "";
  notesAiState.note = "";
  notesAiState.matches = [];
  if (rerender) loadNotes();
}

function renderNotesAiBanner() {
  const banner = document.getElementById("notes-ai-banner");
  const aiBtn = document.getElementById("btn-notes-ai-search");
  if (aiBtn) {
    aiBtn.disabled = Boolean(notesAiState.loading);
    aiBtn.textContent = notesAiState.loading ? "定位中..." : "✨ AI 找笔记";
  }
  if (!banner) return;
  if (notesAiState.loading) {
    banner.className = "toc-ai-status loading";
    banner.innerHTML = `<span><span class="spinner-xs" style="display:inline-block;vertical-align:middle;margin-right:6px;"></span>AI 正在跨笔记语义查找最相关的内容...</span>`;
  } else if (notesAiState.matches.length > 0) {
    const lbl = notesAiState.mode === "ai" ? "AI 语义定位命中" : "本地智能匹配命中";
    banner.className = "toc-ai-status";
    banner.innerHTML = `
      <span>✨ ${lbl} ${notesAiState.matches.length} 篇笔记${notesAiState.note ? ` · ${escapeHtml(notesAiState.note)}` : ""}</span>
      <button type="button" class="text-btn btn-notes-ai-reset" style="font-size:11.5px;color:#065f46;">显示全部笔记</button>
    `;
    banner.querySelector(".btn-notes-ai-reset")?.addEventListener("click", () => {
      const inp = document.getElementById("notes-search-input");
      if (inp) inp.value = "";
      clearNotesAiSearch(true);
    });
  } else if (notesAiState.note) {
    banner.className = "toc-ai-status warn";
    banner.innerHTML = `
      <span>${escapeHtml(notesAiState.note)}</span>
      <button type="button" class="text-btn btn-notes-ai-reset" style="font-size:11.5px;color:#92400e;">清除</button>
    `;
    banner.querySelector(".btn-notes-ai-reset")?.addEventListener("click", () => clearNotesAiSearch(true));
  } else {
    banner.className = "toc-ai-status hidden";
    banner.innerHTML = "";
  }
}

async function runNotesListAiSearch(queryOverride) {
  const inp = document.getElementById("notes-search-input");
  const q = String(queryOverride !== undefined ? queryOverride : inp ? inp.value : "").trim();
  if (!q) {
    showToast("请先输入想找的笔记描述或关键词");
    return { mode: "empty", matches: [] };
  }
  const allNotes = await window.LocalVault.loadNotes();
  const scoped = allNotes.filter((n) => !state.notesFilterCat || n.category === state.notesFilterCat);
  if (!scoped.length) {
    showToast("当前分类暂无可检索的笔记");
    return { mode: "empty", matches: [] };
  }

  if (notesAiState.abortCtrl) {
    try { notesAiState.abortCtrl.abort(); } catch (_e) {}
  }
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  notesAiState.abortCtrl = ac;
  notesAiState.loading = true;
  notesAiState.query = q;
  notesAiState.matches = [];
  notesAiState.note = "";
  renderNotesAiBanner();

  const digests = scoped.slice(0, 50).map((n, idx) => {
    const body = String(n.content || "").trim();
    const excerpt = body.length <= 400 ? body : `${body.slice(0, 260)} … ${body.slice(-140)}`;
    return {
      index: idx,
      question: `${n.title || "未命名"}${n.category ? ` [${n.category}]` : ""}${n.user_comment ? ` · ${n.user_comment.slice(0, 60)}` : ""}`,
      headings: extractTurnHeadings(body),
      excerpt,
    };
  });

  try {
    const resp = await apiFetch("/api/locate-turn", {
      method: "POST",
      signal: ac ? ac.signal : undefined,
      body: JSON.stringify({
        query: q,
        turns: digests,
        scope: "note",
        user_settings: buildUserSettingsPayload(),
      }),
    });
    if (notesAiState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const valid = Array.isArray(resp && resp.matches)
      ? resp.matches
          .filter((m) => m && Number.isInteger(Number(m.index)) && scoped[Number(m.index)])
          .map((m) => ({
            noteId: String(scoped[Number(m.index)].id),
            confidence: m.confidence || "medium",
            reason: String(m.reason || "与描述语义相关"),
          }))
      : [];
    notesAiState.mode = (resp && resp.mode) || "ai";
    notesAiState.matches = valid;
    notesAiState.note =
      (resp && resp.note) ||
      (valid.length === 0 ? "AI 未找到与该描述明显相关的笔记，请换个说法试试" : "");
    return { mode: notesAiState.mode, matches: valid };
  } catch (err) {
    if (err && err.name === "AbortError") return { mode: "aborted", matches: [] };
    if (notesAiState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const fbRaw = localFuzzyScoreTurns(
      q,
      scoped.slice(0, 50).map((n) => ({ question: `${n.title || ""} ${n.user_comment || ""} ${n.category || ""}`, markdown: n.content || "" }))
    );
    const fb = fbRaw
      .filter((m) => scoped[m.index])
      .map((m) => ({ noteId: String(scoped[m.index].id), confidence: m.confidence, reason: m.reason }));
    notesAiState.mode = "local_fallback";
    notesAiState.matches = fb;
    notesAiState.note = fb.length
      ? "网络/模型暂不可用，已自动切换本地智能匹配"
      : "AI 定位暂不可用且本地未找到匹配笔记";
    return { mode: "local_fallback", matches: fb };
  } finally {
    if (notesAiState.abortCtrl === ac) {
      notesAiState.abortCtrl = null;
      notesAiState.loading = false;
      renderNotesAiBanner();
      await loadNotes();
    }
  }
}

async function loadNotes() {
  const q = (document.getElementById("notes-search-input").value || "").trim().toLowerCase();
  const box = document.getElementById("notes-list");
  const allNotes = await window.LocalVault.loadNotes();
  const catSet = new Set();
  allNotes.forEach((n) => { if (n.category) catSet.add(n.category); });
  const categories = Array.from(catSet);
  syncCategoryDatalist(categories);
  renderCategoryFilterPills(categories);
  renderNotesAiBanner();

  const aiMatchMap = new Map(notesAiState.matches.map((m, rank) => [String(m.noteId), { ...m, rank }]));
  if (notesAiState.matches.length > 0) {
    state.notesList = allNotes
      .filter((n) => (!state.notesFilterCat || n.category === state.notesFilterCat) && aiMatchMap.has(String(n.id)))
      .sort((a, b) => aiMatchMap.get(String(a.id)).rank - aiMatchMap.get(String(b.id)).rank);
  } else {
    state.notesList = allNotes.filter((n) => {
      if (state.notesFilterCat && n.category !== state.notesFilterCat) return false;
      if (q) {
        const blob = `${n.title || ""} ${n.content || ""} ${n.user_comment || ""} ${n.category || ""}`.toLowerCase();
        if (!blob.includes(q)) return false;
      }
      return true;
    });
  }

  updateNotesBatchBarUi();

  if (!state.notesList.length) {
    box.innerHTML = `<div class="clean-card" style="grid-column:1/-1;text-align:center;">
      <p class="muted">${q ? `未找到包含「${escapeHtml(q)}」的字面匹配笔记。` : "当前分类暂无笔记。"}</p>
      ${q && allNotes.length ? `<button type="button" class="btn-dark btn-xs btn-notes-empty-ai" style="margin-top:8px;">✨ 改用 AI 按模糊描述查找笔记</button>` : ""}
    </div>`;
    box.querySelector(".btn-notes-empty-ai")?.addEventListener("click", () => runNotesListAiSearch(q));
    return;
  }

  box.innerHTML = state.notesList
    .map((n, idx) => {
      const isImported = n.origin === "imported";
      const citesLen = (n.citations || []).length;
      const isSel = state.selectedNoteIds.has(String(n.id));
      const turnCnt = parseTurnsFromMarkdown(n.title || "", n.content || "", n.created_at || "").length;
      const aiHit = aiMatchMap.get(String(n.id));
      return `
        <article class="note-preview-card ${isSel ? "selected" : ""} ${aiHit ? "ai-hit" : ""}" data-idx="${idx}" data-id="${escapeHtml(String(n.id))}">
          <div class="note-card-top">
            <div style="display:flex;gap:7px;align-items:center;flex-wrap:wrap;">
              <input type="checkbox" class="note-card-chk chk-note-item" data-id="${escapeHtml(String(n.id))}" ${isSel ? "checked" : ""} aria-label="选中此笔记用于联合追问或批量管理" />
              <span class="note-tag">${escapeHtml(n.category || "未分类")}</span>
              ${turnCnt > 1 ? `<span class="note-tag subtle">共 ${turnCnt} 轮</span>` : ""}
              ${isImported ? `<span class="note-tag subtle">外部导入</span>` : ""}
              ${aiHit ? `<span class="toc-ai-pill">AI 推荐</span>` : ""}
            </div>
            <span class="muted" style="font-size:12px;">展开阅读 ↗</span>
          </div>
          <h3 class="note-preview-title">${escapeHtml(n.title)}</h3>
          ${aiHit && aiHit.reason ? `<div class="note-ai-reason">定位理由：${escapeHtml(aiHit.reason)}</div>` : ""}
          <div class="note-preview-excerpt prose prose-compact">${renderRichMarkdown(n.content.slice(0, 420), { enableCiteClicks: false })}</div>
          <div class="note-card-bottom">
            <span>${escapeHtml((n.created_at || "").slice(0, 16))}</span>
            <span>${citesLen ? `含 ${citesLen} 条原文溯源` : (n.source_url ? "含来源链接" : "")}</span>
          </div>
        </article>
      `;
    })
    .join("");

  box.querySelectorAll(".chk-note-item").forEach((chk) => {
    chk.addEventListener("click", (e) => e.stopPropagation());
    chk.addEventListener("change", () => {
      const sid = String(chk.dataset.id);
      if (chk.checked) state.selectedNoteIds.add(sid);
      else state.selectedNoteIds.delete(sid);
      const card = chk.closest(".note-preview-card");
      if (card) card.classList.toggle("selected", chk.checked);
      updateNotesBatchBarUi();
    });
  });

  box.querySelectorAll(".note-preview-card").forEach((card) => {
    card.addEventListener("click", (e) => {
      if (e.target.closest(".chk-note-item")) return;
      const note = state.notesList[Number(card.dataset.idx)];
      if (note) openNoteReader(note);
    });
  });
}

function renderNoteCitationsAiBanner() {
  const banner = document.getElementById("nr-cites-ai-banner");
  const aiBtn = document.getElementById("btn-nr-cites-ai-search");
  if (aiBtn) {
    aiBtn.disabled = Boolean(nrCitesSearchState.aiLoading);
    aiBtn.textContent = nrCitesSearchState.aiLoading ? "定位中..." : "✨ AI 找";
  }
  if (!banner) return;
  if (nrCitesSearchState.aiLoading) {
    banner.className = "toc-ai-status sources-ai-banner loading";
    banner.innerHTML = `<span><span class="spinner-xs" style="display:inline-block;vertical-align:middle;margin-right:6px;"></span>AI 正在检索关联原帖与评论...</span>`;
  } else if (nrCitesSearchState.aiMatches.length > 0) {
    const lbl = nrCitesSearchState.aiMode === "ai" ? "AI 语义命中" : "本地智能命中";
    banner.className = "toc-ai-status sources-ai-banner";
    banner.innerHTML = `
      <span>✨ ${lbl} ${nrCitesSearchState.aiMatches.length} 篇原帖${nrCitesSearchState.aiNote ? ` · ${escapeHtml(nrCitesSearchState.aiNote)}` : ""}</span>
      <button type="button" class="text-btn btn-nr-cites-ai-reset" style="font-size:11.5px;color:#065f46;">显示全部</button>
    `;
    banner.querySelector(".btn-nr-cites-ai-reset")?.addEventListener("click", () => {
      resetNoteCitationsSearchState();
      renderNoteReaderCitations(state.nrWorkingCitations || [], (state.currentOpenNote && state.currentOpenNote.origin) || "self");
    });
  } else if (nrCitesSearchState.aiNote) {
    banner.className = "toc-ai-status sources-ai-banner warn";
    banner.innerHTML = `
      <span>${escapeHtml(nrCitesSearchState.aiNote)}</span>
      <button type="button" class="text-btn btn-nr-cites-ai-reset" style="font-size:11.5px;color:#92400e;">清除</button>
    `;
    banner.querySelector(".btn-nr-cites-ai-reset")?.addEventListener("click", () => {
      resetNoteCitationsSearchState();
      renderNoteReaderCitations(state.nrWorkingCitations || [], (state.currentOpenNote && state.currentOpenNote.origin) || "self");
    });
  } else {
    banner.className = "toc-ai-status sources-ai-banner hidden";
    banner.innerHTML = "";
  }
}

function getNoteCitedIndicesSet() {
  const note = state.currentOpenNote;
  const mdList = [note && note.content, ...(state.nrFollowupTurns || []).map((t) => t && t.markdown)];
  return getCitedIndicesFromMarkdownList(mdList);
}

function getScopedNoteCitations(list, citedSet) {
  const srcKey = nrCitesSearchState.sourceFilter || "all";
  const onlyCited = Boolean(nrCitesSearchState.citedOnly);
  return (Array.isArray(list) ? list : []).filter((c) => {
    if (!c) return false;
    if (srcKey !== "all" && shortSourceLabel(c.forum_name || "未分类来源") !== srcKey) return false;
    if (onlyCited && citedSet && !citedSet.has(Number(c.index))) return false;
    return true;
  });
}

function renderNoteCitationsSourcePills(list, citedSet, origin = "self") {
  const bar = document.getElementById("nr-cites-source-pills");
  if (!bar) return;
  if (!Array.isArray(list) || list.length === 0) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  const counts = new Map();
  for (const c of list) {
    const lbl = shortSourceLabel((c && c.forum_name) || "未分类来源");
    counts.set(lbl, (counts.get(lbl) || 0) + 1);
  }
  if (nrCitesSearchState.sourceFilter !== "all" && !counts.has(nrCitesSearchState.sourceFilter)) {
    nrCitesSearchState.sourceFilter = "all";
  }
  const showCitedPill = citedSet.size > 0 && (citedSet.size < list.length || nrCitesSearchState.citedOnly);
  bar.classList.remove("hidden");
  const pillsHtml = [
    `<button type="button" class="receipt-pill ${nrCitesSearchState.sourceFilter === "all" ? "active" : ""}" data-nr-src="all">
      <span>全部</span><span class="rp-cnt">${list.length}篇</span>
    </button>`,
    ...Array.from(counts.entries()).map(
      ([lbl, cnt]) =>
        `<button type="button" class="receipt-pill ${nrCitesSearchState.sourceFilter === lbl ? "active" : ""}" data-nr-src="${escapeHtml(lbl)}" title="仅查看「${escapeHtml(lbl)}」的 ${cnt} 篇关联原帖">
          <span>${escapeHtml(lbl)}</span><span class="rp-cnt">${cnt}篇</span>
        </button>`
    ),
    ...(showCitedPill
      ? [
          `<button type="button" class="receipt-pill cited-pill ${nrCitesSearchState.citedOnly ? "active" : ""}" data-nr-cited-toggle="1" title="仅显示笔记正文中通过 [n] 实际引用的关联原帖">
            <span>仅看正文引用</span><span class="rp-cnt">${citedSet.size}篇</span>
          </button>`,
        ]
      : []),
  ];
  bar.innerHTML = pillsHtml.join("");
  bar.querySelectorAll(".receipt-pill[data-nr-src]").forEach((btn) => {
    btn.addEventListener("click", () => {
      nrCitesSearchState.sourceFilter = btn.dataset.nrSrc || "all";
      renderNoteReaderCitations(state.nrWorkingCitations || list, origin);
    });
  });
  bar.querySelector(".receipt-pill[data-nr-cited-toggle]")?.addEventListener("click", () => {
    nrCitesSearchState.citedOnly = !nrCitesSearchState.citedOnly;
    renderNoteReaderCitations(state.nrWorkingCitations || list, origin);
  });
}

async function runNoteCitationsAiSearch(queryOverride) {
  const inp = document.getElementById("nr-cites-search-input");
  const q = String(queryOverride !== undefined ? queryOverride : inp ? inp.value : nrCitesSearchState.query || "").trim();
  const cites = Array.isArray(state.nrWorkingCitations) ? state.nrWorkingCitations : [];
  if (!q) {
    showToast("请先输入想在关联原帖中查找的关键词或模糊描述");
    return { mode: "empty", matches: [] };
  }
  if (!cites.length) return { mode: "empty", matches: [] };

  const citedSet = getNoteCitedIndicesSet();
  const scopedCites = getScopedNoteCitations(cites, citedSet);
  if (!scopedCites.length) {
    showToast("当前来源/引用筛选条件下没有可检索的原帖，请先切换为「全部」");
    return { mode: "empty", matches: [] };
  }

  nrCitesSearchState.query = q;
  if (inp && inp.value !== q) inp.value = q;
  if (nrCitesSearchState.abortCtrl) {
    try { nrCitesSearchState.abortCtrl.abort(); } catch (_e) {}
  }
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  nrCitesSearchState.abortCtrl = ac;
  nrCitesSearchState.aiLoading = true;
  nrCitesSearchState.aiMatches = [];
  nrCitesSearchState.aiNote = "";
  renderNoteCitationsAiBanner();

  const candidates = scopedCites.slice(0, 50);
  const digests = candidates.map((c, idx) => {
    const cleanTitle = stripInlineHighlightTags(c.thread_title || "未命名原帖").trim();
    const cleanAuthor = stripInlineHighlightTags(c.reply_author || "").trim();
    const body = stripMarkdownNoise(c.reply_content || "");
    const excerpt = body.length <= 520 ? body : `${body.slice(0, 340)} … ${body.slice(-170)}`;
    return {
      index: idx,
      question: `[#${c.index} ${shortSourceLabel(c.forum_name || "来源")}] ${cleanTitle.slice(0, 140)}`,
      headings: [c.floor_label, cleanAuthor ? `@${cleanAuthor}` : "", c.votes].filter(Boolean),
      excerpt,
    };
  });

  try {
    const resp = await apiFetch("/api/locate-turn", {
      method: "POST",
      signal: ac ? ac.signal : undefined,
      body: JSON.stringify({
        query: q,
        turns: digests,
        scope: "sources",
        user_settings: buildUserSettingsPayload(),
      }),
    });
    if (nrCitesSearchState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const valid = Array.isArray(resp && resp.matches)
      ? resp.matches
          .filter((m) => m && Number.isInteger(Number(m.index)) && candidates[Number(m.index)])
          .map((m) => ({
            citeIndex: Number(candidates[Number(m.index)].index),
            confidence: m.confidence || "medium",
            reason: String(m.reason || "与描述语义高度相关"),
          }))
      : [];
    nrCitesSearchState.aiMode = (resp && resp.mode) || "ai";
    nrCitesSearchState.aiMatches = valid;
    nrCitesSearchState.aiNote =
      (resp && resp.note) || (valid.length === 0 ? "AI 未找到与该描述明显相关的关联原帖" : "");
    return { mode: nrCitesSearchState.aiMode, matches: valid };
  } catch (err) {
    if (err && err.name === "AbortError") return { mode: "aborted", matches: [] };
    if (nrCitesSearchState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const fbRaw = localFuzzyScoreTurns(
      q,
      scopedCites.map((c) => ({
        question: `${c.forum_name || ""} ${stripInlineHighlightTags(c.thread_title || "")} ${stripInlineHighlightTags(c.reply_author || "")}`,
        markdown: c.reply_content || "",
      }))
    );
    const fb = fbRaw
      .filter((m) => scopedCites[m.index])
      .map((m) => ({ citeIndex: Number(scopedCites[m.index].index), confidence: m.confidence, reason: m.reason }));
    nrCitesSearchState.aiMode = "local_fallback";
    nrCitesSearchState.aiMatches = fb;
    nrCitesSearchState.aiNote = fb.length
      ? "网络/模型暂不可用，已自动切换本地智能匹配"
      : "AI 定位暂不可用且本地未找到匹配原帖";
    return { mode: "local_fallback", matches: fb };
  } finally {
    if (nrCitesSearchState.abortCtrl === ac) {
      nrCitesSearchState.abortCtrl = null;
      nrCitesSearchState.aiLoading = false;
      renderNoteCitationsAiBanner();
      renderNoteReaderCitations(state.nrWorkingCitations || [], (state.currentOpenNote && state.currentOpenNote.origin) || "self");
    }
  }
}

window.__WCF_NR_CITES_AI_SEARCH__ = runNoteCitationsAiSearch;
window.__WCF_SET_NR_CITES_SOURCE__ = (src) => {
  nrCitesSearchState.sourceFilter = src || "all";
  renderNoteReaderCitations(state.nrWorkingCitations || [], (state.currentOpenNote && state.currentOpenNote.origin) || "self");
};
window.__WCF_SET_NR_CITES_CITED_ONLY__ = (val) => {
  nrCitesSearchState.citedOnly = Boolean(val);
  renderNoteReaderCitations(state.nrWorkingCitations || [], (state.currentOpenNote && state.currentOpenNote.origin) || "self");
};

function renderNoteReaderCitations(cites, origin = "self") {
  const citesSec = document.getElementById("nr-citations-sec");
  const citesList = document.getElementById("nr-citations-list");
  const toolsEl = document.getElementById("nr-cites-tools");
  const countBadge = document.getElementById("nr-cites-match-count");
  const pillsBar = document.getElementById("nr-cites-source-pills");
  if (!citesSec || !citesList) return;
  const list = Array.isArray(cites) ? cites : [];
  renderNoteCitationsAiBanner();

  if (list.length === 0) {
    citesSec.classList.add("hidden");
    if (toolsEl) toolsEl.classList.add("hidden");
    if (countBadge) countBadge.classList.add("hidden");
    if (pillsBar) {
      pillsBar.classList.add("hidden");
      pillsBar.innerHTML = "";
    }
    citesList.innerHTML = "";
    return;
  }

  citesSec.classList.remove("hidden");
  if (toolsEl) toolsEl.classList.toggle("hidden", list.length < 2);

  const citedSet = getNoteCitedIndicesSet();
  renderNoteCitationsSourcePills(list, citedSet, origin);
  const scoped = getScopedNoteCitations(list, citedSet);

  const aiMap = new Map((nrCitesSearchState.aiMatches || []).map((m) => [Number(m.citeIndex), m]));
  let displayCites = scoped;
  let highlightTokens = [];
  const hasFilter = Boolean(
    nrCitesSearchState.sourceFilter !== "all" ||
      nrCitesSearchState.citedOnly ||
      nrCitesSearchState.query.trim() ||
      nrCitesSearchState.aiMatches.length
  );

  if (nrCitesSearchState.aiMatches.length > 0) {
    const byIdx = new Map(scoped.map((c) => [Number(c.index), c]));
    displayCites = nrCitesSearchState.aiMatches.map((m) => byIdx.get(Number(m.citeIndex))).filter(Boolean);
    highlightTokens = parseCitationFilterQuery(nrCitesSearchState.query).highlightTokens;
  } else if (nrCitesSearchState.query.trim()) {
    const res = filterCitationsLocally(scoped, nrCitesSearchState.query);
    displayCites = res.items;
    highlightTokens = res.highlightTokens;
  }

  if (countBadge) {
    if (hasFilter) {
      countBadge.textContent = `命中 ${displayCites.length} / ${list.length} 篇`;
      countBadge.classList.remove("hidden");
    } else {
      countBadge.classList.add("hidden");
    }
  }

  citesList.innerHTML = "";
  if (!displayCites.length) {
    const emptyDiv = document.createElement("div");
    emptyDiv.className = "zero-receipt-card";
    emptyDiv.style.textAlign = "center";
    emptyDiv.style.padding = "14px 12px";
    const qEsc = escapeHtml(nrCitesSearchState.query.trim());
    const emptyMsg = qEsc
      ? `未在当前筛选范围内找到字面包含「${qEsc}」的关联原帖`
      : "当前来源 / 正文引用筛选条件下暂无匹配原帖";
    emptyDiv.innerHTML = `
      <div style="margin-bottom:8px;">${emptyMsg}</div>
      <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
        ${qEsc && scoped.length ? `<button type="button" class="btn-dark btn-xs btn-nr-cites-try-ai">✨ 改用 AI 语义查找</button>` : ""}
        <button type="button" class="btn-light btn-xs btn-nr-cites-reset-all">显示全部 (${list.length})</button>
      </div>
    `;
    emptyDiv.querySelector(".btn-nr-cites-try-ai")?.addEventListener("click", () => runNoteCitationsAiSearch(nrCitesSearchState.query));
    emptyDiv.querySelector(".btn-nr-cites-reset-all")?.addEventListener("click", () => {
      resetNoteCitationsSearchState();
      renderNoteReaderCitations(list, origin);
    });
    citesList.appendChild(emptyDiv);
    return;
  }

  displayCites.forEach((c) => {
    citesList.appendChild(
      buildRefCard(c, {
        origin,
        cardIdPrefix: "nr-floor-card-",
        showExcerptBtn: false,
        highlightTokens,
        aiMatch: aiMap.get(Number(c.index)) || null,
        isCitedInAnswer: citedSet.has(Number(c.index)),
        reverseTarget: "note",
      })
    );
  });
}

function resetNoteReaderFollowupState(note) {
  abortNrFollowupStream();
  state.nrFollowupTurns = [];
  state.nrFollowupAttachments = [];
  state.nrWorkingCitations = sanitizeCitationsForStorage((note && note.citations) || []);
  const turnsEl = document.getElementById("nr-followup-turns");
  const actEl = document.getElementById("nr-followup-actions");
  const stEl = document.getElementById("nr-followup-status");
  const inp = document.getElementById("nr-followup-input");
  const chkLive = document.getElementById("chk-nr-live-collect");
  const pop = document.getElementById("nr-source-popover");
  if (turnsEl) turnsEl.innerHTML = "";
  if (actEl) actEl.classList.add("hidden");
  if (stEl) stEl.classList.add("hidden");
  if (inp) inp.value = "";
  if (chkLive) chkLive.checked = false;
  if (pop) pop.classList.add("hidden");
  renderAttachmentStrip(state.nrFollowupAttachments, "nr-followup-att-chips");
}

// ==================== NOTE READER STRUCTURED DIRECTORY, SEARCH & AI LOCATOR ====================
const nrTocState = {
  open: false,
  query: "",
  savedTurns: [],
  sectionItems: [],
  expandedItems: new Set(),
  expandAll: false,
  aiLoading: false,
  aiMode: "",
  aiNote: "",
  aiMatches: [],
  abortCtrl: null,
};

function resetNoteTocState() {
  if (nrTocState.abortCtrl) {
    try { nrTocState.abortCtrl.abort(); } catch (_e) {}
    nrTocState.abortCtrl = null;
  }
  nrTocState.open = false;
  nrTocState.query = "";
  nrTocState.savedTurns = [];
  nrTocState.sectionItems = [];
  nrTocState.expandedItems.clear();
  nrTocState.expandAll = false;
  nrTocState.aiLoading = false;
  nrTocState.aiMode = "";
  nrTocState.aiNote = "";
  nrTocState.aiMatches = [];
  if (typeof resetNoteCitationsSearchState === "function") {
    resetNoteCitationsSearchState();
  }
  for (const k of Array.from(_citeJumpCursor.keys())) {
    if (k.startsWith("note:")) _citeJumpCursor.delete(k);
  }
  const modal = document.getElementById("nr-toc-modal");
  if (modal) modal.classList.add("hidden");
  const panel = document.getElementById("nr-toc-panel");
  if (panel) panel.classList.add("hidden");
  const locStrip = document.getElementById("nr-loc-strip");
  if (locStrip) locStrip.classList.add("hidden");
  const moreMenu = document.getElementById("nr-more-menu");
  if (moreMenu) moreMenu.classList.add("hidden");
  const moreBtn = document.getElementById("btn-nr-more-toggle");
  if (moreBtn && moreBtn.setAttribute) moreBtn.setAttribute("aria-expanded", "false");
}

function getNoteOutlineItems() {
  const note = state.currentOpenNote;
  const saved = Array.isArray(nrTocState.savedTurns) ? nrTocState.savedTurns : [];
  const liveFollows = Array.isArray(state.nrFollowupTurns) ? state.nrFollowupTurns : [];
  const isMultiTurn = saved.length > 1 || liveFollows.length > 0;

  if (isMultiTurn) {
    const items = saved.map((t, idx) => ({
      index: idx,
      targetId: `nr-turn-block-${idx}`,
      badge: idx === 0 ? "主" : `#${idx}`,
      isMain: idx === 0,
      isNew: false,
      isMultiTurnItem: true,
      title: String(t.question || (idx === 0 ? (note && note.title) || "主回答" : `追问 #${idx}`)),
      markdown: String(t.markdown || ""),
    }));
    const savedFollowCnt = Math.max(0, saved.length - 1);
    liveFollows.forEach((lt, j) => {
      const turnNum = savedFollowCnt + j + 1;
      items.push({
        index: items.length,
        targetId: `nr-live-turn-${j}`,
        badge: `#${turnNum}`,
        isMain: false,
        isNew: true,
        isMultiTurnItem: true,
        title: String((lt && lt.question) || `追问 #${turnNum}`),
        markdown: String((lt && lt.markdown) || ""),
      });
    });
    return items;
  }

  if (nrTocState.sectionItems.length > 0) {
    return nrTocState.sectionItems.map((sec, i) => ({
      index: i,
      targetId: sec.targetId,
      badge: `§${i + 1}`,
      isMain: i === 0,
      isNew: false,
      isMultiTurnItem: false,
      title: sec.title,
      markdown: sec.markdown,
    }));
  }

  return [
    {
      index: 0,
      targetId: "nr-turn-block-0",
      badge: "主",
      isMain: true,
      isNew: false,
      isMultiTurnItem: false,
      title: String((note && note.title) || "笔记正文"),
      markdown: String((note && note.content) || ""),
    },
  ];
}

function assignNoteSectionAnchors() {
  const items = getNoteOutlineItems();
  items.forEach((item) => {
    if (!item || !item.isMultiTurnItem) return;
    const blk = document.getElementById(item.targetId);
    const prose = blk && blk.querySelector ? blk.querySelector(".nr-turn-prose") : null;
    if (!prose || typeof prose.querySelectorAll !== "function") return;
    const hs = Array.from(prose.querySelectorAll("h2, h3"));
    hs.forEach((hEl, sIdx) => {
      hEl.id = `nr-item-${item.index}-sec-${sIdx}`;
    });
  });
}

function getNoteItemSubHeadings(item) {
  if (!item || !item.isMultiTurnItem) return [];
  const blk = document.getElementById(item.targetId);
  const prose = blk && blk.querySelector ? blk.querySelector(".nr-turn-prose") : null;
  if (prose && typeof prose.querySelectorAll === "function") {
    const domHs = Array.from(prose.querySelectorAll("h2, h3"))
      .map((el, sIdx) => ({
        sIdx,
        targetId: el.id || `nr-item-${item.index}-sec-${sIdx}`,
        title: String(el.textContent || "").replace(/\[\d+\]/g, "").trim().slice(0, 56),
      }))
      .filter((x) => x.title);
    if (domHs.length > 0) return filterBoilerplateHeadingEntries(domHs).slice(0, 20);
  }
  const mdRaw = [];
  const re = /^\s*#{2,3}\s+([^\r\n#]+)$/gm;
  let m;
  let sIdx = 0;
  while ((m = re.exec(String(item.markdown || ""))) !== null) {
    const title = String(m[1] || "").replace(/\*\*|`/g, "").replace(/\[\d+\]/g, "").trim().slice(0, 56);
    if (title) mdRaw.push({ sIdx, targetId: `nr-item-${item.index}-sec-${sIdx}`, title });
    sIdx++;
    if (mdRaw.length >= 24) break;
  }
  return filterBoilerplateHeadingEntries(mdRaw).slice(0, 20);
}

function jumpToNoteSection(itemIdx, secIdx, explicitTargetId = "") {
  const iIdx = Number(itemIdx);
  const sIdx = Number(secIdx);
  assignNoteSectionAnchors();
  const targetId = explicitTargetId || `nr-item-${iIdx}-sec-${sIdx}`;
  if (document.getElementById(targetId)) {
    return jumpToNoteTarget(targetId);
  }
  const items = getNoteOutlineItems();
  const fallback = items[iIdx] ? items[iIdx].targetId : "";
  return fallback ? jumpToNoteTarget(fallback) : false;
}

function toggleNoteTocExpandAll(forceVal) {
  const items = getNoteOutlineItems();
  const want = typeof forceVal === "boolean" ? forceVal : !nrTocState.expandAll;
  nrTocState.expandAll = want;
  nrTocState.expandedItems.clear();
  if (want) {
    items.forEach((it) => {
      if (getNoteItemSubHeadings(it).length > 0) nrTocState.expandedItems.add(it.index);
    });
  }
  refreshNoteReaderTocUi();
  return want;
}

function jumpToNoteTarget(targetId, highlightQuery = "") {
  const tocModal = document.getElementById("nr-toc-modal");
  if (tocModal) tocModal.classList.add("hidden");
  const moreMenu = document.getElementById("nr-more-menu");
  if (moreMenu) moreMenu.classList.add("hidden");
  if (window.innerWidth <= 1024 && nrTocState.open) {
    nrTocState.open = false;
    refreshNoteReaderTocUi();
  }

  const editBody = document.getElementById("nr-edit-body");
  const viewBody = document.getElementById("nr-view-body");
  if (editBody && !editBody.classList.contains("hidden")) {
    editBody.classList.add("hidden");
    if (viewBody) viewBody.classList.remove("hidden");
  }
  if (!viewBody) return false;

  if (targetId === "__TOP__") {
    if (typeof viewBody.scrollTo === "function") viewBody.scrollTo({ top: 0, behavior: "smooth" });
    else viewBody.scrollTop = 0;
    return true;
  }

  const targetEl = document.getElementById(targetId);
  if (!targetEl) return false;

  let scrollTarget = targetEl;
  const cleanQ = String(highlightQuery || "").trim().toLowerCase();
  if (cleanQ && !/^(?:#|§|第|追问\s*#?)?\s*\d+\s*(?:次|轮|节|条)?$/.test(cleanQ)) {
    if (typeof targetEl.querySelectorAll === "function") {
      const blocks = Array.from(targetEl.querySelectorAll("h2, h3, h4, p, li, tr"));
      const hitEl = blocks.find((el) => String(el.textContent || "").toLowerCase().includes(cleanQ));
      if (hitEl) scrollTarget = hitEl;
    }
  }

  requestAnimationFrame(() => {
    if (typeof viewBody.scrollTo === "function" && typeof viewBody.getBoundingClientRect === "function" && typeof scrollTarget.getBoundingClientRect === "function") {
      const vRect = viewBody.getBoundingClientRect();
      const tRect = scrollTarget.getBoundingClientRect();
      const topPos = Math.max(0, viewBody.scrollTop + (tRect.top - vRect.top) - 16);
      viewBody.scrollTo({ top: topPos, behavior: "smooth" });
    } else if (typeof scrollTarget.scrollIntoView === "function") {
      scrollTarget.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    targetEl.classList.remove("turn-jump-flash");
    void targetEl.offsetWidth;
    targetEl.classList.add("turn-jump-flash");
    setTimeout(() => targetEl.classList.remove("turn-jump-flash"), 1500);
    if (targetId === "nr-followup-sec") {
      const inp = document.getElementById("nr-followup-input");
      if (inp && typeof inp.focus === "function") setTimeout(() => inp.focus(), 180);
    }
  });
  return true;
}

function renderNoteTocListOnly(containerEl) {
  if (!containerEl) return;
  const listEl = containerEl.querySelector(".toc-list");
  const statusEl = containerEl.querySelector(".toc-ai-status");
  const aiBtn = containerEl.querySelector(".toc-ai-btn");
  const quickEl = containerEl.querySelector(".toc-quick-bar");
  if (!listEl) return;

  const items = getNoteOutlineItems();
  if (aiBtn) {
    aiBtn.disabled = Boolean(nrTocState.aiLoading || !items.length);
    aiBtn.textContent = nrTocState.aiLoading ? "定位中..." : "✨ AI 定位";
  }

  if (statusEl) {
    if (nrTocState.aiLoading) {
      statusEl.className = "toc-ai-status loading";
      statusEl.innerHTML = `<span><span class="spinner-xs" style="display:inline-block;vertical-align:middle;margin-right:6px;"></span>AI 正在根据描述语义定位笔记段落...</span>`;
    } else if (nrTocState.aiMatches.length > 0) {
      const modeLbl = nrTocState.aiMode === "ai" ? "AI 语义定位命中" : "本地智能匹配命中";
      statusEl.className = "toc-ai-status";
      statusEl.innerHTML = `
        <span>✨ ${modeLbl} ${nrTocState.aiMatches.length} 处${nrTocState.aiNote ? ` · ${escapeHtml(nrTocState.aiNote)}` : ""}</span>
        <button type="button" class="text-btn btn-nr-toc-clear-ai" style="font-size:11.5px;color:#065f46;">显示全部</button>
      `;
      statusEl.querySelector(".btn-nr-toc-clear-ai")?.addEventListener("click", () => {
        nrTocState.aiMatches = [];
        nrTocState.aiNote = "";
        nrTocState.query = "";
        const inp = containerEl.querySelector(".toc-search-input");
        if (inp) inp.value = "";
        refreshNoteReaderTocUi();
      });
    } else if (nrTocState.aiNote) {
      statusEl.className = "toc-ai-status warn";
      statusEl.innerHTML = `<span>${escapeHtml(nrTocState.aiNote)}</span>`;
    } else {
      statusEl.className = "toc-ai-status hidden";
      statusEl.innerHTML = "";
    }
  }

  const aiMap = new Map(nrTocState.aiMatches.map((m) => [Number(m.index), m]));
  let rows = [];
  if (nrTocState.aiMatches.length > 0) {
    rows = nrTocState.aiMatches
      .filter((m) => items[m.index])
      .map((m) => ({ item: items[m.index], snippetHtml: "", aiMatch: m }));
  } else {
    const fakeTurns = items.map((it) => ({ question: it.title, markdown: it.markdown }));
    rows = filterTurnsLocally(fakeTurns, nrTocState.query).map((h) => ({
      item: items[h.index],
      snippetHtml: h.snippetHtml,
      aiMatch: aiMap.get(h.index) || null,
    }));
  }

  const qLow = String(nrTocState.query || "").trim().toLowerCase();
  const qTokens = parseLibraryQueryTokens(qLow);
  const anyItemHasSubs = items.some((it) => getNoteItemSubHeadings(it).length > 0);

  if (!rows.length) {
    const qEsc = escapeHtml(nrTocState.query);
    listEl.innerHTML = `
      <div class="toc-empty">
        <span>未找到包含「${qEsc}」的字面匹配</span>
        ${nrTocState.query.trim() ? `<button type="button" class="btn-dark btn-xs btn-nr-toc-try-ai">✨ 改用 AI 按语义定位</button>` : ""}
      </div>
    `;
    listEl.querySelector(".btn-nr-toc-try-ai")?.addEventListener("click", () => runNoteAiLocate(nrTocState.query));
  } else {
    listEl.innerHTML = rows
      .map(({ item, snippetHtml, aiMatch }) => {
        const chars = item.markdown ? item.markdown.length : 0;
        const subHeadings = getNoteItemSubHeadings(item);
        const hasSubHit = Boolean(qLow && subHeadings.some((h) => h.title.toLowerCase().includes(qLow)));
        const isExpanded =
          subHeadings.length > 0 &&
          (nrTocState.expandAll || nrTocState.expandedItems.has(item.index) || hasSubHit);
        const subToggleHtml =
          subHeadings.length > 0
            ? `<span class="toc-sub-toggle" role="button" tabindex="0" data-nr-sub-toggle="${item.index}" title="展开或收起本轮内部章节小标题">${subHeadings.length} 节 ${isExpanded ? "▴" : "▾"}</span>`
            : "";
        const subListHtml = isExpanded
          ? `<div class="toc-sub-list">${subHeadings
              .map((h) => {
                const labelHtml = qTokens.length ? highlightKeywordsSafe(h.title, qTokens) : escapeHtml(h.title);
                return `<button type="button" class="toc-sub-chip" data-nr-item-idx="${item.index}" data-nr-sec-idx="${h.sIdx}" data-nr-sec-target="${escapeHtml(h.targetId)}" title="${escapeHtml(h.title)}">${labelHtml}</button>`;
              })
              .join("")}</div>`
          : "";
        return `
          <div class="toc-item-wrap">
            <button type="button" class="toc-item ${aiMatch ? "ai-hit" : ""}" data-target-id="${escapeHtml(item.targetId)}">
              <div class="toc-item-top">
                <span class="toc-idx ${item.isMain ? "main-idx" : ""}">${escapeHtml(item.badge)}</span>
                <span class="toc-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
                ${subToggleHtml}
                ${item.isNew ? `<span class="toc-live-pill">新追问</span>` : ""}
                ${aiMatch ? `<span class="toc-ai-pill">AI 推荐</span>` : ""}
                <span class="toc-jump-tag">${chars > 0 ? `${chars}字 · ` : ""}直达 ↘</span>
              </div>
              ${aiMatch && aiMatch.reason ? `<div class="toc-ai-reason">定位理由：${escapeHtml(aiMatch.reason)}</div>` : ""}
              ${snippetHtml ? `<div class="toc-snippet">${snippetHtml}</div>` : ""}
            </button>
            ${subListHtml}
          </div>
        `;
      })
      .join("");

    listEl.querySelectorAll(".toc-sub-toggle").forEach((tog) => {
      const handleToggle = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const iIdx = Number(tog.dataset.nrSubToggle);
        const currentlyExp = nrTocState.expandAll || nrTocState.expandedItems.has(iIdx);
        if (nrTocState.expandAll) {
          nrTocState.expandAll = false;
          nrTocState.expandedItems.clear();
          items.forEach((it) => {
            if (it.index !== iIdx && getNoteItemSubHeadings(it).length > 0) {
              nrTocState.expandedItems.add(it.index);
            }
          });
        } else if (currentlyExp) {
          nrTocState.expandedItems.delete(iIdx);
        } else {
          nrTocState.expandedItems.add(iIdx);
        }
        renderNoteTocListOnly(containerEl);
      };
      tog.addEventListener("click", handleToggle);
      tog.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") handleToggle(e);
      });
    });

    listEl.querySelectorAll(".toc-sub-chip").forEach((chip) => {
      chip.addEventListener("click", (e) => {
        e.stopPropagation();
        jumpToNoteSection(
          Number(chip.dataset.nrItemIdx),
          Number(chip.dataset.nrSecIdx),
          chip.dataset.nrSecTarget || ""
        );
      });
    });

    listEl.querySelectorAll(".toc-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qForHl = nrTocState.aiMatches.length ? "" : nrTocState.query;
        jumpToNoteTarget(btn.dataset.targetId, qForHl);
      });
    });
  }

  if (quickEl) {
    const citeCnt = (state.nrWorkingCitations || []).length;
    quickEl.innerHTML = `
      <button type="button" class="toc-quick-chip" data-qjump="__TOP__">⬆ 回到顶部</button>
      <button type="button" class="toc-quick-chip" data-qjump="nr-followup-sec">💬 底部继续追问</button>
      ${citeCnt > 0 ? `<button type="button" class="toc-quick-chip" data-qjump="nr-citations-sec">📎 关联原帖 (${citeCnt})</button>` : ""}
      ${anyItemHasSubs ? `<button type="button" class="toc-quick-chip toc-expand-all-btn" data-nr-expand-all="1">${nrTocState.expandAll ? "收起全部小节 ▴" : "展开全部小节 ▾"}</button>` : ""}
    `;
    quickEl.querySelectorAll(".toc-quick-chip[data-qjump]").forEach((c) => {
      c.addEventListener("click", () => jumpToNoteTarget(c.dataset.qjump));
    });
    quickEl.querySelector(".toc-expand-all-btn")?.addEventListener("click", () => {
      toggleNoteTocExpandAll();
    });
  }
}

function mountNoteTocScaffold(containerEl) {
  if (!containerEl) return;
  if (!containerEl.querySelector(".toc-search-input")) {
    containerEl.innerHTML = `
      <div class="toc-search-row">
        <input type="search" class="toc-search-input" placeholder="搜关键词、章节、序号(#2)或模糊描述..." />
        <button type="button" class="btn-dark btn-xs toc-ai-btn" title="根据模糊描述让 AI 定位具体追问或章节">✨ AI 定位</button>
      </div>
      <div class="toc-ai-status hidden"></div>
      <div class="toc-list"></div>
      <div class="toc-quick-bar"></div>
    `;
    const inp = containerEl.querySelector(".toc-search-input");
    const aiBtn = containerEl.querySelector(".toc-ai-btn");
    if (inp) {
      inp.addEventListener("input", () => {
        nrTocState.query = inp.value;
        nrTocState.aiMatches = [];
        nrTocState.aiNote = "";
        renderNoteTocListOnly(containerEl);
      });
      inp.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          const q = inp.value.trim();
          if (!q) return;
          const items = getNoteOutlineItems();
          const idxM = q.match(/^(?:#|§|第|追问\s*#?)?\s*(\d{1,3})\s*(?:次|轮|节|条)?$/);
          if (idxM && items[Number(idxM[1])]) {
            jumpToNoteTarget(items[Number(idxM[1])].targetId);
            return;
          }
          runNoteAiLocate(q);
        }
      });
    }
    if (aiBtn) {
      aiBtn.addEventListener("click", () => {
        const q = (inp ? inp.value : nrTocState.query).trim();
        runNoteAiLocate(q);
      });
    }
  }
  const inp = containerEl.querySelector(".toc-search-input");
  if (inp && inp.value !== nrTocState.query) inp.value = nrTocState.query;
  renderNoteTocListOnly(containerEl);
}

function refreshNoteReaderTocUi() {
  const items = getNoteOutlineItems();
  const saved = Array.isArray(nrTocState.savedTurns) ? nrTocState.savedTurns : [];
  const liveCnt = Array.isArray(state.nrFollowupTurns) ? state.nrFollowupTurns.length : 0;
  const isMultiTurn = saved.length > 1 || liveCnt > 0;
  const totalFollows = Math.max(0, saved.length - 1) + liveCnt;

  const inlineBtn = document.getElementById("btn-nr-inline-toc");
  const inlineLbl = document.getElementById("nr-inline-toc-label");
  const topBtn = document.getElementById("btn-nr-toc-open");
  if (inlineBtn) {
    inlineBtn.classList.toggle("has-followups", isMultiTurn || items.length > 1);
    inlineBtn.classList.toggle("open", Boolean(nrTocState.open));
    inlineBtn.setAttribute && inlineBtn.setAttribute("aria-expanded", nrTocState.open ? "true" : "false");
  }
  if (inlineLbl) {
    inlineLbl.textContent = isMultiTurn
      ? `追问目录 (${totalFollows})`
      : items.length > 1
      ? `章节目录 (${items.length})`
      : "笔记目录";
  }
  if (topBtn) {
    topBtn.textContent = isMultiTurn ? `📑 目录 (${totalFollows + 1})` : items.length > 1 ? `📑 目录 (${items.length})` : "📑 目录";
  }

  const inlinePanel = document.getElementById("nr-toc-panel");
  if (inlinePanel) {
    inlinePanel.classList.toggle("hidden", !nrTocState.open);
    if (nrTocState.open) mountNoteTocScaffold(inlinePanel);
  }

  const modal = document.getElementById("nr-toc-modal");
  const modalCount = document.getElementById("nr-toc-modal-count");
  const modalBody = document.getElementById("nr-toc-modal-body");
  if (modalCount) {
    modalCount.textContent = isMultiTurn
      ? `主回答 + ${totalFollows} 次追问`
      : items.length > 1
      ? `${items.length} 个章节`
      : "1 节";
  }
  if (modal && !modal.classList.contains("hidden") && modalBody) {
    mountNoteTocScaffold(modalBody);
  }
}

function toggleNoteInlineToc(forceOpen) {
  nrTocState.open = typeof forceOpen === "boolean" ? forceOpen : !nrTocState.open;
  refreshNoteReaderTocUi();
  if (nrTocState.open) {
    const inp = document.querySelector("#nr-toc-panel .toc-search-input");
    if (inp && typeof inp.focus === "function" && window.innerWidth > 768) inp.focus();
  }
}

function openNoteTocModal() {
  const moreMenu = document.getElementById("nr-more-menu");
  if (moreMenu) moreMenu.classList.add("hidden");
  const modal = document.getElementById("nr-toc-modal");
  const body = document.getElementById("nr-toc-modal-body");
  if (!modal || !body) {
    toggleNoteInlineToc(true);
    return;
  }
  modal.classList.remove("hidden");
  refreshNoteReaderTocUi();
  const inp = body.querySelector(".toc-search-input");
  if (inp && typeof inp.focus === "function") setTimeout(() => inp.focus(), 50);
}

async function runNoteAiLocate(queryOverride) {
  const q = String(queryOverride !== undefined ? queryOverride : nrTocState.query || "").trim();
  const items = getNoteOutlineItems();
  if (!q) {
    showToast("请先输入想找的内容描述或关键词");
    return { mode: "empty", matches: [] };
  }
  if (!items.length) return { mode: "empty", matches: [] };

  nrTocState.query = q;
  if (nrTocState.abortCtrl) {
    try { nrTocState.abortCtrl.abort(); } catch (_e) {}
  }
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  nrTocState.abortCtrl = ac;
  nrTocState.aiLoading = true;
  nrTocState.aiMatches = [];
  nrTocState.aiNote = "";
  refreshNoteReaderTocUi();

  const digests = items.map((it, idx) => {
    const md = String(it.markdown || "").trim();
    const excerpt = md.length <= 420 ? md : `${md.slice(0, 280)} … ${md.slice(-140)}`;
    return {
      index: idx,
      question: `${it.badge} ${it.title}`.slice(0, 180),
      headings: extractTurnHeadings(md),
      excerpt,
    };
  });

  try {
    const resp = await apiFetch("/api/locate-turn", {
      method: "POST",
      signal: ac ? ac.signal : undefined,
      body: JSON.stringify({
        query: q,
        turns: digests,
        scope: "note",
        user_settings: buildUserSettingsPayload(),
      }),
    });
    if (nrTocState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const valid = Array.isArray(resp && resp.matches)
      ? resp.matches.filter((m) => m && Number.isInteger(Number(m.index)) && Number(m.index) >= 0 && Number(m.index) < items.length)
      : [];
    nrTocState.aiMode = (resp && resp.mode) || "ai";
    nrTocState.aiMatches = valid;
    nrTocState.aiNote =
      (resp && resp.note) ||
      (valid.length === 0 ? "AI 未找到与该描述明显相关的段落，请换个关键词试试" : "");
    return { mode: nrTocState.aiMode, matches: valid };
  } catch (err) {
    if (err && err.name === "AbortError") return { mode: "aborted", matches: [] };
    if (nrTocState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const fb = localFuzzyScoreTurns(q, items.map((it) => ({ question: it.title, markdown: it.markdown })));
    nrTocState.aiMode = "local_fallback";
    nrTocState.aiMatches = fb;
    nrTocState.aiNote = fb.length
      ? "网络/模型暂不可用，已自动切换本地智能匹配"
      : "AI 定位暂不可用且本地未找到匹配段落";
    return { mode: "local_fallback", matches: fb };
  } finally {
    if (nrTocState.abortCtrl === ac) {
      nrTocState.abortCtrl = null;
      nrTocState.aiLoading = false;
      refreshNoteReaderTocUi();
    }
  }
}

function updateNoteReadingProgress() {
  const viewBody = document.getElementById("nr-view-body");
  const bar = document.getElementById("nr-progress-bar");
  const locStrip = document.getElementById("nr-loc-strip");
  const locText = document.getElementById("nr-loc-text");
  const locPct = document.getElementById("nr-loc-pct");
  if (!viewBody) return;
  const maxScroll = Math.max(0, (viewBody.scrollHeight || 0) - (viewBody.clientHeight || 0));
  const pct = maxScroll <= 4 ? 0 : Math.min(100, Math.max(0, Math.round((viewBody.scrollTop / maxScroll) * 100)));
  if (bar) bar.style.width = `${pct}%`;

  const note = state.currentOpenNote;
  const editBody = document.getElementById("nr-edit-body");
  const inEdit = Boolean(editBody && !editBody.classList.contains("hidden"));
  if (!locStrip) return;
  if (!note || inEdit || viewBody.classList.contains("hidden")) {
    locStrip.classList.add("hidden");
    return;
  }
  locStrip.classList.remove("hidden");
  if (locPct) locPct.textContent = `${pct}%`;
  if (!locText) return;

  const vRect = typeof viewBody.getBoundingClientRect === "function" ? viewBody.getBoundingClientRect() : { top: 0 };
  const anchorY = (vRect.top || 0) + 42;

  const citesSecEl = document.getElementById("nr-citations-sec");
  if (
    citesSecEl &&
    !citesSecEl.classList.contains("hidden") &&
    typeof citesSecEl.getBoundingClientRect === "function" &&
    citesSecEl.getBoundingClientRect().top <= anchorY + 24
  ) {
    const citeCnt = (state.nrWorkingCitations || (note && note.citations) || []).length;
    locText.textContent = `📎 关联原帖 (${citeCnt})`;
    return;
  }
  const fuSecEl = document.getElementById("nr-followup-sec");
  if (
    fuSecEl &&
    !fuSecEl.classList.contains("hidden") &&
    typeof fuSecEl.getBoundingClientRect === "function" &&
    fuSecEl.getBoundingClientRect().top <= anchorY + 24
  ) {
    locText.textContent = "💬 底部继续追问";
    return;
  }

  const items = getNoteOutlineItems();
  if (!items.length) {
    locText.textContent = note.title || "笔记正文";
    return;
  }

  let activeItem = items[0];
  let activeEl = document.getElementById(items[0].targetId);
  for (let i = 0; i < items.length; i++) {
    const el = document.getElementById(items[i].targetId);
    if (!el || typeof el.getBoundingClientRect !== "function") continue;
    if (el.getBoundingClientRect().top <= anchorY) {
      activeItem = items[i];
      activeEl = el;
    } else {
      break;
    }
  }

  let activeSecTitle = "";
  if (activeItem.isMultiTurnItem && activeEl && activeEl.querySelector) {
    const prose = activeEl.querySelector(".nr-turn-prose");
    if (prose && typeof prose.querySelectorAll === "function") {
      const hList = Array.from(prose.querySelectorAll("h2, h3"));
      for (let i = 0; i < hList.length; i++) {
        const h = hList[i];
        if (typeof h.getBoundingClientRect !== "function") continue;
        if (h.getBoundingClientRect().top <= anchorY + 12) {
          const cleanH = String(h.textContent || "").replace(/\[\d+\]/g, "").trim();
          if (cleanH && !BOILERPLATE_SECTION_RE.test(cleanH)) {
            activeSecTitle = cleanH;
          }
        } else {
          break;
        }
      }
    }
  }

  const prefix = activeItem.isMultiTurnItem
    ? activeItem.isMain
      ? "主回答"
      : `追问 ${activeItem.badge}`
    : activeItem.badge;
  if (activeSecTitle) {
    locText.textContent = `${prefix} · ${activeSecTitle}`;
  } else {
    locText.textContent = `${prefix} · ${String(activeItem.title || "").trim()}`;
  }
}

window.__WCF_JUMP_NOTE_TARGET__ = jumpToNoteTarget;
window.__WCF_JUMP_NOTE_SECTION__ = jumpToNoteSection;
window.__WCF_TOGGLE_NOTE_TOC_EXPAND_ALL__ = toggleNoteTocExpandAll;
window.__WCF_UPDATE_NOTE_PROGRESS__ = updateNoteReadingProgress;
window.__WCF_UPDATE_NOTE_LOC__ = updateNoteReadingProgress;
window.__WCF_NOTE_AI_LOCATE__ = runNoteAiLocate;
window.__WCF_NOTES_AI_FIND__ = runNotesListAiSearch;
window.__WCF_GET_NOTE_OUTLINE__ = getNoteOutlineItems;

function openNoteReader(note) {
  state.currentOpenNote = note;
  hideCiteQuickPop();
  resetNoteTocState();
  const modal = document.getElementById("note-reader-modal");
  const viewBody = document.getElementById("nr-view-body");
  viewBody.classList.remove("hidden");
  document.getElementById("nr-edit-body").classList.add("hidden");

  document.getElementById("nr-cat-badge").textContent = note.category || "未分类";
  document.getElementById("nr-origin-badge").classList.toggle("hidden", note.origin !== "imported");
  const rawTime = String(note.updated_at || note.created_at || "");
  document.getElementById("nr-time").textContent = rawTime.length >= 16 ? rawTime.slice(5, 16) : rawTime;
  document.getElementById("nr-title").textContent = note.title;

  const commentBox = document.getElementById("nr-comment-box");
  if (note.user_comment) {
    commentBox.textContent = `个人批注：${note.user_comment}`;
    commentBox.classList.remove("hidden");
  } else {
    commentBox.classList.add("hidden");
  }

  const srcBar = document.getElementById("nr-source-bar");
  if (note.source_url) {
    srcBar.classList.remove("hidden");
    srcBar.innerHTML = `来源：${escapeHtml(note.source_name || "原帖")} · <button type="button" class="ref-link-btn" id="nr-open-main-url">直达原帖 ↗</button>`;
    document.getElementById("nr-open-main-url").onclick = () => openSourceUrl(note.source_url, note.origin);
  } else {
    srcBar.classList.add("hidden");
  }

  resetNoteReaderFollowupState(note);
  const parsedTurns = parseTurnsFromMarkdown(note.title || "未命名笔记", note.content || "", note.created_at || "");
  nrTocState.savedTurns = parsedTurns;
  nrTocState.sectionItems = [];

  const mdContainer = document.getElementById("nr-rendered-md");
  if (parsedTurns.length > 1) {
    const followCnt = parsedTurns.length - 1;
    mdContainer.innerHTML = parsedTurns
      .map((t, idx) =>
        idx === 0
          ? `
        <div class="nr-turn-block" id="nr-turn-block-0" data-nr-turn="0">
          <div class="turn-head-row sub-turn-head">
            <div class="turn-q-row">
              <span class="turn-q-badge main-badge">主回答</span>
            </div>
            <button type="button" class="toc-mini-btn btn-nr-open-toc" title="打开笔记目录快速跳转">📑 目录 (${followCnt})</button>
          </div>
          <div class="prose reader-prose nr-turn-prose">${renderRichMarkdown(t.markdown || "", { enableCiteClicks: true })}</div>
        </div>`
          : `
        <div class="nr-turn-block" id="nr-turn-block-${idx}" data-nr-turn="${idx}">
          <div class="turn-head-row sub-turn-head">
            <div class="turn-q-row">
              <span class="turn-q-badge">追问 #${idx}</span>
            </div>
            <button type="button" class="toc-mini-btn btn-nr-open-toc" title="打开笔记目录快速跳转">📑 目录 (${followCnt})</button>
          </div>
          <h2 class="nr-turn-heading">${escapeHtml(t.question || `追问 #${idx}`)}</h2>
          <div class="prose reader-prose nr-turn-prose">${renderRichMarkdown(t.markdown || "", { enableCiteClicks: true })}</div>
        </div>`
      )
      .join("");
  } else {
    mdContainer.innerHTML = `
      <div class="nr-turn-block" id="nr-turn-block-0" data-nr-turn="0">
        <div class="prose reader-prose nr-turn-prose">${renderRichMarkdown(note.content || "", { enableCiteClicks: true })}</div>
      </div>
    `;
    // Extract Markdown section headings (## / ###) for single-turn note outline & AI section locating
    if (typeof mdContainer.querySelectorAll === "function") {
      const hEls = Array.from(mdContainer.querySelectorAll("h2, h3"));
      const rawContent = String(note.content || "");
      const secRe = /^\s*#{2,3}\s+([^\r\n]+)$/gm;
      const mdSlices = [];
      let sm;
      while ((sm = secRe.exec(rawContent)) !== null) {
        mdSlices.push({ title: sm[1].replace(/\*\*|`/g, "").trim(), start: sm.index + sm[0].length });
      }
      nrTocState.sectionItems = hEls.slice(0, 30).map((el, i) => {
        const sid = `nr-sec-${i}`;
        el.id = sid;
        const sliceStart = mdSlices[i] ? mdSlices[i].start : 0;
        const sliceEnd = mdSlices[i + 1] ? mdSlices[i + 1].start : rawContent.length;
        const secMd = mdSlices[i] ? rawContent.slice(sliceStart, sliceEnd).trim() : String(el.textContent || "");
        return {
          targetId: sid,
          title: String(el.textContent || "").trim().slice(0, 80) || `第 ${i + 1} 节`,
          markdown: secMd,
        };
      });
    }
  }

  if (typeof mdContainer.querySelectorAll === "function") {
    mdContainer.querySelectorAll(".btn-nr-open-toc").forEach((b) => {
      b.addEventListener("click", openNoteTocModal);
    });
  }

  renderNoteReaderCitations(state.nrWorkingCitations, note.origin);
  bindCiteButtons(mdContainer, state.nrWorkingCitations, "nr-floor-card-", note.origin);
  assignNoteSectionAnchors();
  annotateOverflowTables(mdContainer);
  renderSourcePopover();
  refreshNoteReaderTocUi();

  viewBody.scrollTop = 0;
  updateNoteReadingProgress();
  modal.classList.remove("hidden");
}

// Mode B: Load single note into main two-column workbench for deep follow-up
function loadNoteIntoWorkbench(note, carryTurns = [], carryCitations = null) {
  if (!note) return;
  detachViewFromActiveTask();
  resetTurnTocState();
  abortNrFollowupStream();
  document.getElementById("note-reader-modal").classList.add("hidden");
  switchTab("qa");

  const cites = sanitizeCitationsForStorage(carryCitations && carryCitations.length ? carryCitations : (note.citations || []));
  const contentWithComment = note.user_comment
    ? `> **个人批注**：${note.user_comment}\n\n${note.content || ""}`
    : note.content || "";

  const validCarry = (carryTurns || []).filter((t) => t && String(t.markdown || "").trim());
  const parsedNoteTurns = parseTurnsFromMarkdown(note.title || "已存笔记", contentWithComment, note.created_at || "");

  state.currentQaId = null;
  state.turns = [
    ...parsedNoteTurns,
    ...validCarry.map((t) => ({ question: t.question, markdown: t.markdown, created_at: t.created_at || "", attachments: t.attachments || [] })),
  ];
  state.activeCitations = cites;
  state.sourceFilterKey = "all";
  state.activeLinkedNoteId = note.id;
  state.activeLinkedNoteTitle = note.title || "未命名笔记";
  state.linkedNoteSyncedTurnCount = parsedNoteTurns.length;
  state.activeJointNoteTitles = [];

  const grouped = new Map();
  cites.forEach((c) => {
    const fn = c.forum_name || "笔记关联来源";
    grouped.set(fn, (grouped.get(fn) || 0) + 1);
  });
  state.sourceReceipts = Array.from(grouped.entries()).map(([fn, cnt]) => ({
    forum_id: null,
    forum_name: fn,
    count: cnt,
    target: cnt,
    note: "",
    pending: false,
  }));

  const stage = document.getElementById("qa-stage");
  stage.classList.remove("centered");
  stage.classList.add("compact");
  document.getElementById("studio-hero").classList.add("hidden");
  document.getElementById("stream-status-bar").classList.add("hidden");
  document.getElementById("qa-result-grid").classList.remove("hidden");
  document.getElementById("followup-box").classList.remove("hidden");

  const turnsContainer = document.getElementById("turns-container");
  turnsContainer.innerHTML = state.turns
    .map(
      (t, i) => `
      <div class="turn-block" id="turn-block-${i}" data-turn-idx="${i}">
        ${buildTurnHeaderHtml(t, i, { totalTurns: state.turns.length, mainBadgeLabel: "已载入笔记" })}
        <div class="prose turn-prose">${renderRichMarkdown(t.markdown)}</div>
      </div>`
    )
    .join("");
  bindCiteButtons(turnsContainer, state.activeCitations, "floor-card-", note.origin || "self");
  assignTurnSectionAnchors(turnsContainer);
  bindTurnTocTriggers(turnsContainer);
  refreshTurnTocUi();
  renderRightSourcesPane();
  updateLinkedNoteContextBarUi();

  const fInp = document.getElementById("followup-input");
  if (fInp) {
    fInp.focus();
    fInp.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  showToast(
    validCarry.length > 0
      ? `已将笔记《${note.title}》及 ${validCarry.length} 轮原地追问带入双栏工作台`
      : `已将笔记《${note.title}》带入双栏工作台，可直接追问或联网重搜`
  );
}

// Mode C: Load multiple selected notes into main two-column workbench for joint cross-note follow-up
function loadMultipleNotesIntoWorkbench(notesArr) {
  if (!notesArr || !notesArr.length) return;
  if (notesArr.length === 1) {
    loadNoteIntoWorkbench(notesArr[0]);
    return;
  }
  detachViewFromActiveTask();
  resetTurnTocState();
  const picked = notesArr.slice(0, 6);
  switchTab("qa");

  // Re-index & deduplicate citations across all picked notes, remapping [n] markers inside each note's text!
  const unifiedCites = [];
  const urlToNewIdx = new Map();
  const sections = [];

  picked.forEach((n, ni) => {
    const oldToNew = new Map();
    const noteCites = n.citations || [];
    for (let ci = 0; ci < noteCites.length; ci++) {
      const c = noteCites[ci];
      const oldIdx = Number(c.index || ci + 1);
      const key = (c.direct_url || c.thread_url || `${c.forum_name}:${c.thread_title}`).trim();
      let newIdx = urlToNewIdx.get(key);
      if (!newIdx) {
        newIdx = unifiedCites.length + 1;
        urlToNewIdx.set(key, newIdx);
        const cleanCopy = { ...c, index: newIdx };
        delete cleanCopy._isNewInTurn;
        unifiedCites.push(cleanCopy);
      }
      if (oldIdx > 0) oldToNew.set(oldIdx, newIdx);
    }
    let body = n.content || "";
    if (oldToNew.size > 0) {
      body = body.replace(/\[(\d+)\](?!\()/g, (m, d) => {
        const mapped = oldToNew.get(Number(d));
        return mapped ? `[${mapped}]` : m;
      });
    }
    sections.push(
      `## 笔记 ${ni + 1}：${n.title || "未命名"}${n.category ? `（${n.category}）` : ""}\n` +
        `${n.user_comment ? `> **个人批注**：${n.user_comment}\n\n` : ""}` +
        `${body.slice(0, 28000)}`
    );
  });

  const combinedTitle = `联合追问（${picked.length} 篇笔记）：${picked.map((x) => x.title).slice(0, 2).join(" / ")}${picked.length > 2 ? " 等" : ""}`;
  const combinedMd = sections.join("\n\n---\n\n");

  state.currentQaId = null;
  state.turns = [{ question: combinedTitle, markdown: combinedMd, attachments: [] }];
  state.activeCitations = unifiedCites;
  state.sourceFilterKey = "all";
  state.activeLinkedNoteId = null;
  state.activeLinkedNoteTitle = "";
  state.activeJointNoteTitles = picked.map((x) => x.title || "未命名");

  const grouped = new Map();
  unifiedCites.forEach((c) => {
    const fn = c.forum_name || "笔记关联来源";
    grouped.set(fn, (grouped.get(fn) || 0) + 1);
  });
  state.sourceReceipts = Array.from(grouped.entries()).map(([fn, cnt]) => ({
    forum_id: null,
    forum_name: fn,
    count: cnt,
    target: cnt,
    note: "",
    pending: false,
  }));

  const stage = document.getElementById("qa-stage");
  stage.classList.remove("centered");
  stage.classList.add("compact");
  document.getElementById("studio-hero").classList.add("hidden");
  document.getElementById("stream-status-bar").classList.add("hidden");
  document.getElementById("qa-result-grid").classList.remove("hidden");
  document.getElementById("followup-box").classList.remove("hidden");

  const turnsContainer = document.getElementById("turns-container");
  turnsContainer.innerHTML = `
    <div class="turn-block" id="turn-block-0" data-turn-idx="0">
      ${buildTurnHeaderHtml(state.turns[0], 0, { totalTurns: 1, mainBadgeLabel: `联合载入 ${picked.length} 篇笔记` })}
      <div class="prose turn-prose">${renderRichMarkdown(combinedMd)}</div>
    </div>
  `;
  bindCiteButtons(turnsContainer, state.activeCitations, "floor-card-", "self");
  assignTurnSectionAnchors(turnsContainer);
  bindTurnTocTriggers(turnsContainer);
  refreshTurnTocUi();
  renderRightSourcesPane();
  updateLinkedNoteContextBarUi();

  const fInp = document.getElementById("followup-input");
  if (fInp) {
    fInp.focus();
    fInp.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  showToast(`已联合载入 ${picked.length} 篇笔记（共 ${unifiedCites.length} 条溯源），请输入你的跨笔记追问`);
}

// Mode B Sync Back: Write only UNSYNCED workbench follow-up turns & new citations back into the linked original note!
async function syncWorkbenchBackToLinkedNote() {
  if (!state.activeLinkedNoteId) return;
  if (state.qaSearchBusy) {
    showToast("正在生成追问，请等待本轮完成后再同步");
    return;
  }
  const allNotes = await window.LocalVault.loadNotes();
  const idx = allNotes.findIndex((n) => String(n.id) === String(state.activeLinkedNoteId));
  if (idx < 0) {
    showToast("原笔记不存在或已被删除，可点击「存入我的笔记」另存", true);
    return;
  }
  const orig = allNotes[idx];
  const startIdx = Math.max(1, Number(state.linkedNoteSyncedTurnCount || 1));
  const unsyncedTurns = state.turns.slice(startIdx).filter((t) => t && String(t.markdown || "").trim());
  if (!unsyncedTurns.length) {
    showToast(
      state.turns.length <= 1 ? "尚未产生新的追问内容，无需同步" : "当前全部追问均已同步回原笔记，暂无新增内容"
    );
    return;
  }
  const appendMd = unsyncedTurns
    .map((t) => `### 追问：${t.question}\n\n${t.markdown}`)
    .join("\n\n---\n\n");
  const cleanCites = sanitizeCitationsForStorage(state.activeCitations);
  const nowStr = new Date().toISOString().replace("T", " ").slice(0, 19);
  const updated = {
    ...orig,
    content: `${(orig.content || "").trim()}\n\n---\n\n${appendMd}`,
    citations: cleanCites,
    updated_at: nowStr,
  };
  allNotes[idx] = updated;
  await window.LocalVault.saveNotes(allNotes);
  await window.LocalVault.writeNoteMarkdown(updated);
  state.linkedNoteSyncedTurnCount = state.turns.length;
  updateLinkedNoteContextBarUi();
  await window.LocalVault.appendRunLog(`同步工作台追问回原笔记《${updated.title}》（+${unsyncedTurns.length} 轮新增追问，共 ${cleanCites.length} 条溯源）`);
  showToast(`✓ 已将新增的 ${unsyncedTurns.length} 轮追问与 ${cleanCites.length} 条溯源同步更新回《${updated.title}》`);
  refreshGlobalState();
}

// Mode A: In-Note Embedded Follow-Up & Extra Live Search Engine
async function runNoteReaderFollowup({ question, liveCollect, attachments = [] }) {
  const note = state.currentOpenNote;
  if (!note) return;
  if (state.nrFollowupBusy) {
    showToast("当前正在生成追问，请等待本轮完成后再继续提问");
    return;
  }

  const selectedIdsCheck = Array.from(state.selectedForumIds);
  const enabledSelectedCheck = state.forums.filter((f) => f.enabled && selectedIdsCheck.includes(Number(f.id)));
  if (liveCollect && enabledSelectedCheck.length === 0) {
    liveCollect = false;
    showToast("当前未勾选任何外部数据源，本次将直接基于本篇笔记与已有引用解答");
  }

  const nrPop = document.getElementById("nr-source-popover");
  if (nrPop) nrPop.classList.add("hidden");

  state.nrFollowupBusy = true;
  const ac = new AbortController();
  state.nrFollowupAbortController = ac;
  const mySessionToken = state.nrFollowupSessionToken;
  const isStaleSession = () => mySessionToken !== state.nrFollowupSessionToken || !state.currentOpenNote || String(state.currentOpenNote.id) !== String(note.id);

  const turnsEl = document.getElementById("nr-followup-turns");
  const stBar = document.getElementById("nr-followup-status");
  const stSpinner = document.getElementById("nr-followup-spinner");
  const stMsg = document.getElementById("nr-followup-msg");
  const stKw = document.getElementById("nr-followup-kw");
  const stStop = document.getElementById("btn-nr-followup-stop");
  const actBar = document.getElementById("nr-followup-actions");
  const sendBtn = document.getElementById("btn-nr-followup-send");
  let nrAbortedByUser = false;
  const nrStartedAt = Date.now();
  let nrStageBase = liveCollect ? "正在结合笔记背景联网补充检索..." : "正在基于本篇笔记深度解答...";
  const updateNrStatusText = (baseMsg) => {
    if (typeof baseMsg === "string") nrStageBase = baseMsg;
    const sec = Math.max(0, Math.round((Date.now() - nrStartedAt) / 1000));
    const chars = turnObj && turnObj.markdown ? turnObj.markdown.length : 0;
    const suffix = chars > 0 ? `（已输出 ${chars} 字 · ${sec}s）` : `（${sec}s）`;
    stMsg.textContent = `${nrStageBase}${suffix}`;
  };
  if (window.CompanionBridge && window.CompanionBridge.setKeepAlive) {
    window.CompanionBridge.setKeepAlive(true, `笔记追问：${String(question || "").slice(0, 28)}`);
  }

  // Build compact rewrite context + FULL native multi-turn history (full note + all prior in-note follow-up turns)
  const noteHeader = `【笔记标题】${note.title}\n${note.user_comment ? `【个人批注】${note.user_comment}\n` : ""}【笔记正文】\n${(note.content || "").slice(0, 3200)}`;
  const prevNrTurns = state.nrFollowupTurns
    .slice(-2)
    .map((t, i) => `【本篇追问#${i + 1}】${t.question}\n${(t.markdown || "").slice(0, 1200)}`)
    .join("\n\n");
  const prevCtx = prevNrTurns ? `${noteHeader}\n\n${prevNrTurns}` : noteHeader;

  const nrBaseTurn = {
    question: `请以以下我已保存的研究笔记作为本次连续追问的知识基底：\n标题：《${note.title || "未命名"}》${note.user_comment ? `\n个人批注：${note.user_comment}` : ""}`,
    markdown: (note.content || "（空白笔记）").slice(0, 80000),
  };
  const nrConvHistory = getStructuredConversationHistory([nrBaseTurn, ...state.nrFollowupTurns], 160000);

  state.nrWorkingCitations.forEach((c) => { delete c._isNewInTurn; });
  const reuseSnapshot = [...state.nrWorkingCitations];

  const turnObj = { question: question || "多模态附件分析", markdown: "", attachments };
  state.nrFollowupTurns.push(turnObj);

  const savedFollowCnt = Math.max(0, (nrTocState.savedTurns.length || 1) - 1);
  const liveIdx = state.nrFollowupTurns.length - 1;
  const nrTurnNum = savedFollowCnt + state.nrFollowupTurns.length;
  const cardDiv = document.createElement("div");
  cardDiv.className = "nr-followup-card";
  cardDiv.id = `nr-live-turn-${liveIdx}`;
  cardDiv.innerHTML = `
    <div class="turn-head-row sub-turn-head" style="margin-bottom:6px;">
      <div class="turn-q-row">
        <span class="turn-q-badge">追问 #${nrTurnNum}</span>
      </div>
      <button type="button" class="toc-mini-btn btn-nr-live-open-toc" title="打开笔记目录">📑 目录</button>
    </div>
    <div class="nr-followup-q">${escapeHtml(turnObj.question)}</div>
    <div class="prose prose-compact nr-turn-prose"><p class="muted">正在分析笔记并生成解答...</p></div>
  `;
  turnsEl.appendChild(cardDiv);
  cardDiv.querySelector(".btn-nr-live-open-toc")?.addEventListener("click", openNoteTocModal);
  refreshNoteReaderTocUi();
  const proseEl = cardDiv.querySelector(".nr-turn-prose");
  cardDiv.scrollIntoView({ behavior: "smooth", block: "nearest" });

  stBar.classList.remove("hidden");
  stSpinner.classList.remove("hidden");
  updateNrStatusText(liveCollect ? "正在结合笔记背景联网补充检索..." : "正在基于本篇笔记深度解答...");
  stKw.textContent = "";
  sendBtn.disabled = true;
  if (stStop) {
    stStop.classList.remove("hidden");
    stStop.onclick = () => {
      nrAbortedByUser = true;
      try { ac.abort(); } catch (_e) {}
    };
  }
  const nrElapsedTimer = setInterval(() => {
    if (isStaleSession() || !state.nrFollowupBusy) return;
    updateNrStatusText();
  }, 1000);

  let rafPending = false;
  const scheduleRender = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      proseEl.innerHTML = renderRichMarkdown(turnObj.markdown);
      bindCiteButtons(proseEl, state.nrWorkingCitations, "nr-floor-card-", note.origin || "self");
    });
  };

  try {
    const userSettingsPayload = buildUserSettingsPayload();
    const userCookiesPayload = buildUserCookiesPayload();
    const selectedIds = Array.from(state.selectedForumIds);
    const activeForums = state.forums.filter((f) => f.enabled && selectedIds.includes(Number(f.id)));
    const xhsForum = activeForums.find((f) => detectPlatformKey(f) === "xiaohongshu");
    const zhihuForum = activeForums.find((f) => detectPlatformKey(f) === "zhihu");
    const isCompanionV2 = state.companionInstalled && Number(String(state.companionVersion || "0").split(".")[0] || 0) >= 2;
    const pureCloudKeys = new Set(["muchong", "reddit", "notebooklm", "xiaohongshu", "zhihu"]);
    const pureOpenHosts = /(?:^|\.)(?:wikipedia\.org|stackoverflow\.com|stackexchange\.com|arxiv\.org|news\.ycombinator\.com|github\.com)$/i;
    const genericCompanionForums = isCompanionV2
      ? activeForums.filter((f) => {
          const pk = detectPlatformKey(f);
          if (pureCloudKeys.has(pk)) return false;
          let h = "";
          try { h = new URL(f.base_url).hostname.toLowerCase(); } catch { h = ""; }
          const hasSavedAuth = Boolean(state.authSessions && state.authSessions[pk] && state.authSessions[pk].cookieHeader);
          const isVideoOrDynamic =
            ["bilibili", "youtube", "douyin", "weibo", "twitter"].includes(pk) ||
            /(?:^|\.)(?:juejin\.cn|csdn\.net|v2ex\.com|cnblogs\.com|douban\.com|segmentfault\.com|oschina\.net)$/i.test(h);
          const hasTpl = Boolean(f.search_url_template && f.search_url_template.includes("{query}"));
          if (isVideoOrDynamic) return true;
          if (pureOpenHosts.test(h) && !hasSavedAuth) return false;
          return hasSavedAuth || hasTpl;
        })
      : [];

    let precomputedPlan = null;
    const clientCollectedThreads = [];
    const companionNotes = {};

    if (liveCollect && (xhsForum || zhihuForum || genericCompanionForums.length > 0) && state.companionInstalled && window.CompanionBridge) {
      try {
        const rwRes = await apiFetch("/api/query-rewrite", {
          method: "POST",
          signal: ac.signal,
          body: JSON.stringify({
            question: turnObj.question,
            user_settings: userSettingsPayload,
            previous_context: prevCtx,
            is_followup: true,
            stateless: true,
          }),
        });
        if (isStaleSession()) return;
        if (rwRes && rwRes.plan) {
          precomputedPlan = rwRes.plan;
          const xhsQueries = precomputedPlan.xhs_queries || precomputedPlan.zh_queries || [turnObj.question];
          const zhQueries = precomputedPlan.zh_queries || [turnObj.question];
          const enQueries = precomputedPlan.en_queries || [precomputedPlan.en_query || turnObj.question];
          stKw.textContent = `重写检索式：${zhQueries.join(" / ")}`;
          updateNrStatusText("正在通过浏览器伴侣补充抓取外部来源...");

          const jobs = [];
          if (xhsForum) {
            const fMax = Math.max(1, Number(xhsForum.max_results || 5));
            jobs.push(
              window.CompanionBridge.searchXiaohongshu(xhsQueries, Math.min(55, Math.max(Math.ceil(fMax * 2.0) + 8, 18)), xhsForum)
                .then((out) => {
                  if (out && Array.isArray(out.threads) && out.threads.length) clientCollectedThreads.push(...out.threads);
                  else if (out && out.note) companionNotes.xiaohongshu = out.note;
                })
                .catch(() => {})
            );
          }
          if (zhihuForum) {
            const fMax = Math.max(1, Number(zhihuForum.max_results || 5));
            jobs.push(
              window.CompanionBridge.searchZhihu(zhQueries, Math.min(60, Math.max(Math.ceil(fMax * 1.6) + 6, 16)), zhihuForum)
                .then((out) => {
                  if (out && Array.isArray(out.threads) && out.threads.length) clientCollectedThreads.push(...out.threads);
                  else if (out && out.note) companionNotes.zhihu = out.note;
                })
                .catch(() => {})
            );
          }
          for (const gf of genericCompanionForums) {
            const fMax = Math.max(1, Number(gf.max_results || 5));
            const gQs = (gf.lang || "").toLowerCase() === "en" ? enQueries : zhQueries;
            jobs.push(
              window.CompanionBridge.searchGenericSource(gQs, Math.min(55, Math.max(Math.ceil(fMax * 2.4) + 8, 22)), gf)
                .then((out) => {
                  if (out && Array.isArray(out.threads) && out.threads.length) clientCollectedThreads.push(...out.threads);
                  else if (out && out.note) companionNotes[String(gf.id)] = out.note;
                })
                .catch(() => {})
            );
          }
          await Promise.all(jobs);
        }
      } catch (_e) {
        // continue with cloud pipeline
      }
    }

    if (isStaleSession()) return;
    const res = await fetch("/api/ask/stream", {
      method: "POST",
      signal: ac.signal,
      headers: {
        "Content-Type": "application/json",
        ...(state.authToken ? { Authorization: `Bearer ${state.authToken}` } : {}),
      },
      body: JSON.stringify({
        question: turnObj.question,
        live_collect: liveCollect,
        forum_ids: selectedIds,
        previous_context: prevCtx,
        conversation_history: nrConvHistory,
        reuse_citations: reuseSnapshot,
        attachments,
        is_followup: true,
        stateless: true,
        user_settings: userSettingsPayload,
        user_forums: state.forums,
        user_cookies: userCookiesPayload,
        client_collected_threads: clientCollectedThreads,
        precomputed_plan: precomputedPlan,
        companion_meta: {
          installed: Boolean(state.companionInstalled),
          version: state.companionVersion || "",
          notes: companionNotes,
        },
      }),
    });
    if (!res.ok || !res.body) throw new Error(`请求失败 (${res.status})`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let newCiteCount = 0;
    let receivedNrDone = false;
    let nrStalled = false;
    let nrStallTimer = null;
    const resetNrStall = () => {
      if (nrStallTimer) clearTimeout(nrStallTimer);
      nrStallTimer = setTimeout(() => {
        nrStalled = true;
        try { ac.abort(); } catch (_e) {}
      }, 75000);
    };
    resetNrStall();

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done || isStaleSession()) break;
        resetNrStall();
        buf += decoder.decode(value, { stream: true });
        const chunks = buf.split("\n\n");
        buf = chunks.pop() || "";
        for (const blk of chunks) {
          if (isStaleSession()) break;
          const line = blk.trim();
          if (!line.startsWith("data:")) continue;
          let ev;
          try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
          if (ev.type === "keywords") {
            stKw.textContent = `重写检索式：${ev.keywords_zh}`;
          } else if (ev.type === "status") {
            updateNrStatusText(ev.message);
          } else if (ev.type === "citation") {
            if (
              newCiteCount === 0 &&
              (nrCitesSearchState.sourceFilter !== "all" ||
                nrCitesSearchState.citedOnly ||
                nrCitesSearchState.query.trim() ||
                nrCitesSearchState.aiMatches.length)
            ) {
              resetNoteCitationsSearchState();
            }
            const newCardData = { ...ev.citation, _isNewInTurn: true };
            state.nrWorkingCitations.push(newCardData);
            newCiteCount++;
            renderNoteReaderCitations(state.nrWorkingCitations, note.origin || "self");
          } else if (ev.type === "delta") {
            turnObj.markdown += ev.text;
            scheduleRender();
          } else if (ev.type === "done") {
            receivedNrDone = true;
            const nrTrunc = Boolean(ev.truncated) || looksLikeTruncatedTail(turnObj.markdown);
            stSpinner.classList.add("hidden");
            if (stStop) stStop.classList.add("hidden");
            if (nrTrunc) {
              stMsg.textContent = `输出在末尾发生截断（已保留 ${turnObj.markdown.length} 字，可一键无缝续写）`;
              const recBar = document.createElement("div");
              recBar.className = "turn-err-actions";
              recBar.style.marginTop = "10px";
              recBar.innerHTML = `<button type="button" class="btn-dark btn-xs btn-nr-continue">无缝续写剩余内容</button>`;
              cardDiv.appendChild(recBar);
              recBar.querySelector(".btn-nr-continue").addEventListener("click", () => {
                recBar.remove();
                runNoteReaderFollowup({
                  question: "请从刚才中断的位置无缝继续写完剩余解答与表格，切勿重复已输出内容，保留真实 [n] 引用角标。",
                  liveCollect: false,
                  attachments: [],
                });
              });
            } else {
              stMsg.textContent = newCiteCount > 0
                ? `追问完成 · 新补充收录 ${newCiteCount} 篇原帖（共 ${turnObj.markdown.length} 字，可一键追加写入本篇笔记）`
                : `追问完成 · 共 ${turnObj.markdown.length} 字（可一键追加写入本篇笔记或另存为新笔记）`;
            }
            if (Array.isArray(ev.collected_threads) && ev.collected_threads.length > 0) {
              window.LocalVault.upsertThreads(ev.collected_threads).catch(() => {});
            }
            actBar.classList.remove("hidden");
          }
        }
      }
    } finally {
      if (nrStallTimer) clearTimeout(nrStallTimer);
    }
    if (isStaleSession()) return;
    proseEl.innerHTML = renderRichMarkdown(turnObj.markdown);
    bindCiteButtons(proseEl, state.nrWorkingCitations, "nr-floor-card-", note.origin || "self");
    const mdContainer = document.getElementById("nr-rendered-md");
    if (mdContainer) bindCiteButtons(mdContainer, state.nrWorkingCitations, "nr-floor-card-", note.origin || "self");
    assignNoteSectionAnchors();
    annotateOverflowTables(proseEl);
    refreshNoteReaderTocUi();
    updateNoteReadingProgress();

    if (!receivedNrDone) {
      stSpinner.classList.add("hidden");
      if (!turnObj.markdown.trim()) {
        throw new Error(nrStalled ? "上游模型超时无响应，请点击重试" : "连接提前中断，请点击重试");
      }
      stMsg.textContent = "连接中途断开（已保留已生成内容，可一键无缝续写或写入笔记）";
      actBar.classList.remove("hidden");
      const recBar = document.createElement("div");
      recBar.className = "turn-err-actions";
      recBar.style.marginTop = "10px";
      recBar.innerHTML = `<button type="button" class="btn-dark btn-xs btn-nr-continue">无缝续写剩余内容</button>`;
      cardDiv.appendChild(recBar);
      recBar.querySelector(".btn-nr-continue").addEventListener("click", () => {
        recBar.remove();
        runNoteReaderFollowup({
          question: "请从刚才中断的位置无缝继续写完剩余解答，切勿重复已输出内容，保留真实 [n] 引用角标。",
          liveCollect: false,
          attachments: [],
        });
      });
    }
  } catch (err) {
    if (isStaleSession()) return;
    if (err && err.name === "AbortError" && !turnObj.markdown.trim()) {
      // User closed modal or reset; only show message if aborted by stall watchdog
      if (state.nrFollowupAbortController !== ac) return;
    }
    stSpinner.classList.add("hidden");
    if (stStop) stStop.classList.add("hidden");
    const nrErrMsg = nrAbortedByUser
      ? "已手动停止笔记追问"
      : err && err.name === "AbortError"
      ? "上游模型长时间无响应，已自动断开"
      : (err && err.message) || "追问异常";
    stMsg.textContent = nrAbortedByUser ? "已手动停止追问" : "追问中断";
    showToast(nrErrMsg, !nrAbortedByUser);
    if (!turnObj.markdown.trim()) {
      const idx = state.nrFollowupTurns.indexOf(turnObj);
      if (idx >= 0) state.nrFollowupTurns.splice(idx, 1);
      proseEl.innerHTML = `
        <p class="muted" style="color:#e11d48;">追问失败：${escapeHtml(nrErrMsg)}</p>
        <div class="turn-err-actions">
          <button type="button" class="btn-dark btn-xs btn-nr-retry-turn">重试本轮</button>
          <button type="button" class="text-btn btn-nr-remove-turn" style="font-size:12px;">移除此轮</button>
        </div>
      `;
      proseEl.querySelector(".btn-nr-retry-turn").addEventListener("click", () => {
        cardDiv.remove();
        runNoteReaderFollowup({ question, liveCollect, attachments });
      });
      proseEl.querySelector(".btn-nr-remove-turn").addEventListener("click", () => {
        cardDiv.remove();
      });
    } else {
      actBar.classList.remove("hidden");
      const recBar = document.createElement("div");
      recBar.className = "turn-err-actions";
      recBar.style.marginTop = "10px";
      recBar.innerHTML = `<button type="button" class="btn-dark btn-xs btn-nr-continue">无缝续写剩余内容</button>`;
      cardDiv.appendChild(recBar);
      recBar.querySelector(".btn-nr-continue").addEventListener("click", () => {
        recBar.remove();
        runNoteReaderFollowup({
          question: "请从刚才中断的位置无缝继续写完剩余解答，切勿重复已输出内容，保留真实 [n] 引用角标。",
          liveCollect: false,
          attachments: [],
        });
      });
    }
  } finally {
    clearInterval(nrElapsedTimer);
    if (stStop) stStop.classList.add("hidden");
    if (window.CompanionBridge && window.CompanionBridge.setKeepAlive && !(state.activeTask && state.activeTask.status === "running")) {
      window.CompanionBridge.setKeepAlive(false, "");
    }
    if (state.nrFollowupAbortController === ac) {
      state.nrFollowupAbortController = null;
      state.nrFollowupBusy = false;
      sendBtn.disabled = false;
    }
    refreshNoteReaderTocUi();
  }
}

function shareNotesAsJsonPackage(notesArray, defaultName) {
  if (!notesArray || !notesArray.length) {
    showToast("没有可导出的笔记", true);
    return;
  }
  const payload = {
    format: "electrochem-battery-note-v1",
    exported_at: new Date().toISOString(),
    notes: notesArray.map((n) => ({
      title: n.title,
      category: n.category,
      content: n.content,
      user_comment: n.user_comment || "",
      source_name: n.source_name || "",
      source_url: n.source_url || "",
      citations: n.citations || [],
    })),
  };
  downloadFile(`${defaultName}.ebnote.json`, JSON.stringify(payload, null, 2), "application/json;charset=utf-8");
  showToast("已导出 .ebnote.json 笔记分享包");
}

// ---------------------------------------------------------------------------
// Saved Threads & Unified Data Sources
// ---------------------------------------------------------------------------

const libraryBatchState = {
  selectedIds: new Set(),
  sourceFilter: "",
  visibleThreads: [],
  sortBy: "newest",
  pageSize: 30,
  shownCount: 30,
};

const libraryAiState = {
  loading: false,
  query: "",
  mode: "",
  note: "",
  matches: [],
  abortCtrl: null,
};

const threadReaderState = {
  thread: null,
  query: "",
  openSeq: 0,
  starBusy: false,
};

function closeTrMoreMenu() {
  const menu = document.getElementById("tr-more-menu");
  const btn = document.getElementById("btn-tr-more-toggle");
  if (menu) menu.classList.add("hidden");
  if (btn && btn.setAttribute) btn.setAttribute("aria-expanded", "false");
}

function findVaultThreadMatch(threadsList, target) {
  if (!Array.isArray(threadsList) || !target) return null;
  const vaultId = target._vaultId !== undefined ? String(target._vaultId) : "";
  if (vaultId) {
    const byVid = threadsList.find((x) => String(x && x.id) === vaultId);
    if (byVid) return byVid;
  }
  const rawId = String(target.id ?? "");
  if (rawId && !rawId.startsWith("cite_")) {
    const byId = threadsList.find((x) => String(x && x.id) === rawId);
    if (byId) return byId;
  }
  const tUrlKey = normalizeThreadUrlKey(target.url);
  if (tUrlKey) {
    const byUrl = threadsList.find((x) => x && normalizeThreadUrlKey(x.url) === tUrlKey);
    if (byUrl) return byUrl;
  }
  const tTitle = String(target.title || "").trim().toLowerCase().replace(/\s+/g, " ");
  const tSrc = shortSourceLabel(target.forum_name || "");
  if (tTitle) {
    const byTitle = threadsList.find(
      (x) =>
        x &&
        shortSourceLabel(x.forum_name || "") === tSrc &&
        String(x.title || "").trim().toLowerCase().replace(/\s+/g, " ") === tTitle
    );
    if (byTitle) return byTitle;
  }
  return null;
}

async function toggleThreadReaderStar() {
  const th = threadReaderState.thread;
  if (!th || threadReaderState.starBusy) return null;
  const starBtn = document.getElementById("btn-tr-star");
  threadReaderState.starBusy = true;
  if (starBtn) starBtn.disabled = true;
  try {
    const cur = await window.LocalVault.loadThreads();
    const existing = findVaultThreadMatch(cur, th);
    if (existing) {
      existing.is_starred = existing.is_starred ? 0 : 1;
      th.is_starred = existing.is_starred;
      th._vaultId = existing.id;
      await window.LocalVault.saveThreads(cur);
      showToast(th.is_starred ? "★ 已收藏该原帖" : "☆ 已取消收藏");
    } else {
      const nextId = cur.reduce((m, x) => Math.max(m, Number((x && x.id) || 0)), 0) + 1;
      const newEntry = {
        id: nextId,
        forum_id: th.forum_id ?? null,
        forum_name: th.forum_name || "检索原帖",
        title: th.title || "未命名原帖",
        url: th.url || "",
        author: th.author || "",
        question_content: th.question_content || "",
        replies: Array.isArray(th.replies) ? th.replies : [],
        tags: th.tags || "",
        is_starred: 1,
        collected_at: th.collected_at || `${nowShortStamp()}:00`,
      };
      cur.unshift(newEntry);
      await window.LocalVault.saveThreads(cur);
      th.is_starred = 1;
      th._vaultId = nextId;
      showToast("★ 已自动入库并收藏至「已存原帖」");
      await refreshGlobalState();
    }
    if (starBtn) starBtn.textContent = th.is_starred ? "★ 已收藏" : "☆ 收藏";
    if (document.getElementById("tab-library")?.classList.contains("active")) {
      await loadLibrary({ keepPage: true });
    }
    return { is_starred: th.is_starred, vaultId: th._vaultId };
  } finally {
    threadReaderState.starBusy = false;
    if (starBtn) starBtn.disabled = false;
  }
}

function clearLibraryAiSearch(rerender = false) {
  if (libraryAiState.abortCtrl) {
    try { libraryAiState.abortCtrl.abort(); } catch (_e) {}
    libraryAiState.abortCtrl = null;
  }
  libraryAiState.loading = false;
  libraryAiState.query = "";
  libraryAiState.mode = "";
  libraryAiState.note = "";
  libraryAiState.matches = [];
  renderLibraryAiBanner();
  if (rerender) loadLibrary();
}

function renderLibraryAiBanner() {
  const banner = document.getElementById("lib-ai-banner");
  const aiBtn = document.getElementById("btn-lib-ai-search");
  if (aiBtn) {
    aiBtn.disabled = Boolean(libraryAiState.loading);
    aiBtn.textContent = libraryAiState.loading ? "定位中..." : "✨ AI 找原帖";
  }
  if (!banner) return;
  if (libraryAiState.loading) {
    banner.className = "toc-ai-status loading";
    banner.innerHTML = `<span><span class="spinner-xs" style="display:inline-block;vertical-align:middle;margin-right:6px;"></span>AI 正在从已存原帖中语义查找最相关的记录...</span>`;
  } else if (libraryAiState.matches.length > 0) {
    const lbl = libraryAiState.mode === "ai" ? "AI 语义定位命中" : "本地智能匹配命中";
    banner.className = "toc-ai-status";
    banner.innerHTML = `
      <span>✨ ${lbl} ${libraryAiState.matches.length} 篇原帖${libraryAiState.note ? ` · ${escapeHtml(libraryAiState.note)}` : ""}</span>
      <button type="button" class="text-btn btn-lib-ai-reset" style="font-size:11.5px;color:#065f46;">显示全部原帖</button>
    `;
    banner.querySelector(".btn-lib-ai-reset")?.addEventListener("click", () => {
      const inp = document.getElementById("library-search-input");
      if (inp) inp.value = "";
      clearLibraryAiSearch(true);
    });
  } else if (libraryAiState.note) {
    banner.className = "toc-ai-status warn";
    banner.innerHTML = `
      <span>${escapeHtml(libraryAiState.note)}</span>
      <button type="button" class="text-btn btn-lib-ai-reset" style="font-size:11.5px;color:#92400e;">清除</button>
    `;
    banner.querySelector(".btn-lib-ai-reset")?.addEventListener("click", () => clearLibraryAiSearch(true));
  } else {
    banner.className = "toc-ai-status hidden";
    banner.innerHTML = "";
  }
}

function parseLibraryQueryTokens(rawQ) {
  return Array.from(
    new Set(
      String(rawQ || "")
        .trim()
        .toLowerCase()
        .split(/[\s,，;；]+/)
        .map((x) => x.trim())
        .filter(Boolean)
    )
  );
}

function stripMarkdownNoise(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#*`>|_~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchLibraryThread(t, tokens) {
  const titleStr = String((t && t.title) || "");
  const forumStr = String((t && t.forum_name) || "");
  const urlStr = String((t && t.url) || "");
  const authorStr = String((t && t.author) || "");
  const qStr = stripMarkdownNoise((t && t.question_content) || "");
  const repArr = Array.isArray(t && t.replies) ? t.replies : [];
  const repAuthors = repArr.map((r) => String((r && r.author) || "")).join(" ");
  const repPlainList = repArr.map((r) => stripMarkdownNoise((r && r.content) || "")).filter(Boolean);
  const fullBody = [qStr, ...repPlainList].filter(Boolean).join(" · ");

  if (!tokens.length) {
    const rawExcerpt = fullBody.slice(0, 150);
    return {
      matched: true,
      excerptHtml: rawExcerpt ? escapeHtml(rawExcerpt + (fullBody.length > 150 ? "…" : "")) : "",
    };
  }

  const metaBlob = `${titleStr} ${forumStr} ${urlStr} ${authorStr} ${repAuthors}`.toLowerCase();
  const bodyLow = fullBody.toLowerCase();
  const authorBlob = `${authorStr} ${repAuthors}`.toLowerCase();
  const highlightTokens = [];

  for (const tk of tokens) {
    if (tk.startsWith("@") && tk.length > 1) {
      const aName = tk.slice(1);
      if (!authorBlob.includes(aName) && !bodyLow.includes(aName)) return { matched: false, excerptHtml: "" };
      highlightTokens.push(aName);
    } else {
      if (!metaBlob.includes(tk) && !bodyLow.includes(tk)) return { matched: false, excerptHtml: "" };
      highlightTokens.push(tk);
    }
  }

  let firstPos = -1;
  for (const tk of highlightTokens) {
    const p = bodyLow.indexOf(tk);
    if (p >= 0 && (firstPos < 0 || p < firstPos)) firstPos = p;
  }
  let rawSnip = "";
  if (firstPos >= 0 && fullBody) {
    const start = Math.max(0, firstPos - 28);
    const end = Math.min(fullBody.length, firstPos + 110);
    rawSnip = `${start > 0 ? "…" : ""}${fullBody.slice(start, end)}${end < fullBody.length ? "…" : ""}`;
  } else if (fullBody) {
    rawSnip = fullBody.slice(0, 140) + (fullBody.length > 140 ? "…" : "");
  }
  return {
    matched: true,
    excerptHtml: rawSnip ? highlightKeywordsSafe(rawSnip, highlightTokens) : "",
  };
}

function sortLibraryThreads(list, sortBy) {
  const arr = [...(list || [])];
  const cmpTimeDesc = (a, b) => {
    const ta = String((a && a.collected_at) || "");
    const tb = String((b && b.collected_at) || "");
    if (ta !== tb) return tb.localeCompare(ta);
    return Number((b && b.id) || 0) - Number((a && a.id) || 0);
  };
  if (sortBy === "oldest") {
    arr.sort((a, b) => -cmpTimeDesc(a, b));
  } else if (sortBy === "starred") {
    arr.sort((a, b) => Number(Boolean(b && b.is_starred)) - Number(Boolean(a && a.is_starred)) || cmpTimeDesc(a, b));
  } else if (sortBy === "replies") {
    arr.sort((a, b) => ((b && b.replies && b.replies.length) || 0) - ((a && a.replies && a.replies.length) || 0) || cmpTimeDesc(a, b));
  } else {
    arr.sort(cmpTimeDesc);
  }
  return arr;
}

function normalizeThreadUrlKey(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    const dropRe = /^(utm_|spm$|vd_source$|share_|xsec_|from$|ref$|source$|fbclid$|gclid$)/i;
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (!dropRe.test(k)) kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const qs = kept.length ? `?${kept.map(([k, v]) => `${k}=${v}`).join("&")}` : "";
    const path = (u.pathname || "/").replace(/\/+$/, "") || "/";
    return `${u.hostname.toLowerCase()}${path}${qs}`;
  } catch (_e) {
    return s.toLowerCase().replace(/#.*$/, "").replace(/\/+$/, "");
  }
}

async function dedupSavedThreads() {
  const cur = await window.LocalVault.loadThreads();
  if (!cur.length) {
    showToast("当前暂无已存原帖");
    return { removed: 0, total: 0 };
  }

  const groups = new Map();
  const titleKeyToGroupKey = new Map();
  for (const t of cur) {
    const uKey = normalizeThreadUrlKey(t.url);
    const tNorm = String(t.title || "").trim().toLowerCase().replace(/\s+/g, " ");
    const srcLbl = shortSourceLabel(t.forum_name || "");
    const titleKey = tNorm ? `t::${srcLbl}::${tNorm}` : "";
    let gKey = "";
    if (uKey && groups.has(`u::${uKey}`)) {
      gKey = `u::${uKey}`;
    } else if (titleKey && titleKeyToGroupKey.has(titleKey)) {
      gKey = titleKeyToGroupKey.get(titleKey);
    } else {
      gKey = uKey ? `u::${uKey}` : titleKey || `id::${t.id}`;
    }
    if (!groups.has(gKey)) groups.set(gKey, []);
    groups.get(gKey).push(t);
    if (titleKey && !titleKeyToGroupKey.has(titleKey)) {
      titleKeyToGroupKey.set(titleKey, gKey);
    }
  }

  const dupGroups = Array.from(groups.values()).filter((g) => g.length > 1);
  const removedCount = dupGroups.reduce((acc, g) => acc + (g.length - 1), 0);
  if (removedCount === 0) {
    showToast("当前已存原帖非常整洁，未发现重复记录");
    return { removed: 0, total: cur.length };
  }

  const ok = confirm(
    `检测到 ${removedCount} 篇重复原帖（分布在 ${dupGroups.length} 组中），确认合并去重吗？\n系统将自动保留所有 ★ 星标与最完整的楼层评论。`
  );
  if (!ok) return { removed: 0, cancelled: true, total: cur.length };

  const deduped = [];
  for (const g of groups.values()) {
    if (g.length === 1) {
      deduped.push(g[0]);
      continue;
    }
    const sorted = [...g].sort((a, b) => {
      const sa = (a.is_starred ? 10000 : 0) + ((a.replies && a.replies.length) || 0) * 10;
      const sb = (b.is_starred ? 10000 : 0) + ((b.replies && b.replies.length) || 0) * 10;
      if (sb !== sa) return sb - sa;
      return String(b.collected_at || "").localeCompare(String(a.collected_at || ""));
    });
    const winner = { ...sorted[0] };
    winner.is_starred = g.some((x) => Boolean(x.is_starred)) ? 1 : 0;
    const seenRep = new Set();
    const mergedReps = [];
    for (const item of sorted) {
      for (const r of item.replies || []) {
        const sig = String((r && r.content) || "").trim().slice(0, 120);
        if (!sig || seenRep.has(sig)) continue;
        seenRep.add(sig);
        mergedReps.push(r);
      }
    }
    winner.replies = mergedReps;
    deduped.push(winner);
  }

  libraryBatchState.selectedIds.clear();
  await window.LocalVault.saveThreads(deduped);
  await window.LocalVault.appendRunLog(`已存原帖一键去重：合并移除 ${removedCount} 篇重复记录，剩余 ${deduped.length} 篇`);
  showToast(`✓ 已合并移除 ${removedCount} 篇重复原帖，剩余 ${deduped.length} 篇`);
  await loadLibrary();
  await refreshGlobalState();
  return { removed: removedCount, total: deduped.length };
}

async function runLibraryAiSearch(queryOverride) {
  const inp = document.getElementById("library-search-input");
  const q = String(queryOverride !== undefined ? queryOverride : inp ? inp.value : "").trim();
  if (!q) {
    showToast("请先输入想找的原帖描述或关键词");
    return { mode: "empty", matches: [] };
  }
  const starred = Boolean(document.getElementById("chk-starred-only")?.checked);
  const allThreads = await window.LocalVault.loadThreads();
  const scoped = allThreads.filter((t) => {
    if (starred && !t.is_starred) return false;
    if (libraryBatchState.sourceFilter && shortSourceLabel(t.forum_name || "未分类来源") !== libraryBatchState.sourceFilter) {
      return false;
    }
    return true;
  });
  if (!scoped.length) {
    showToast("当前筛选范围暂无可检索的原帖");
    return { mode: "empty", matches: [] };
  }

  if (libraryAiState.abortCtrl) {
    try { libraryAiState.abortCtrl.abort(); } catch (_e) {}
  }
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  libraryAiState.abortCtrl = ac;
  libraryAiState.loading = true;
  libraryAiState.query = q;
  libraryAiState.matches = [];
  libraryAiState.note = "";
  renderLibraryAiBanner();

  const threadAsTurn = (t) => ({
    question: `[${shortSourceLabel(t.forum_name || "来源")}] ${t.title || "未命名"}`,
    markdown: `${t.question_content || ""}\n${(t.replies || []).slice(0, 6).map((r) => `${r.author ? "@" + r.author + ": " : ""}${r.content || ""}`).join("\n")}`,
  });

  // Pre-filter up to 45 best candidates if library is large (> 45)
  let candidates = scoped;
  if (scoped.length > 45) {
    const scored = localFuzzyScoreTurns(q, scoped.map(threadAsTurn));
    const pickedIdx = new Set(scored.map((s) => s.index));
    const ordered = [];
    for (const s of scored) {
      if (scoped[s.index]) ordered.push(scoped[s.index]);
    }
    const recentSorted = sortLibraryThreads(scoped, "starred");
    for (const t of recentSorted) {
      if (ordered.length >= 45) break;
      const idx = scoped.indexOf(t);
      if (!pickedIdx.has(idx)) {
        pickedIdx.add(idx);
        ordered.push(t);
      }
    }
    candidates = ordered.slice(0, 45);
  }

  const digests = candidates.map((t, idx) => {
    const repPlain = (t.replies || [])
      .slice(0, 5)
      .map((r) => stripMarkdownNoise(r.content || ""))
      .filter(Boolean)
      .join(" | ");
    const body = stripMarkdownNoise(`${t.question_content || ""} ${repPlain}`);
    const excerpt = body.length <= 360 ? body : `${body.slice(0, 240)} … ${body.slice(-110)}`;
    return {
      index: idx,
      question: `[${shortSourceLabel(t.forum_name || "来源")}] ${String(t.title || "未命名").slice(0, 140)}`,
      headings: [],
      excerpt,
    };
  });

  try {
    const resp = await apiFetch("/api/locate-turn", {
      method: "POST",
      signal: ac ? ac.signal : undefined,
      body: JSON.stringify({
        query: q,
        turns: digests,
        scope: "threads",
        user_settings: buildUserSettingsPayload(),
      }),
    });
    if (libraryAiState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const valid = Array.isArray(resp && resp.matches)
      ? resp.matches
          .filter((m) => m && Number.isInteger(Number(m.index)) && candidates[Number(m.index)])
          .map((m) => ({
            threadId: String(candidates[Number(m.index)].id),
            confidence: m.confidence || "medium",
            reason: String(m.reason || "与描述语义相关"),
          }))
      : [];
    libraryAiState.mode = (resp && resp.mode) || "ai";
    libraryAiState.matches = valid;
    libraryAiState.note =
      (resp && resp.note) ||
      (valid.length === 0 ? "AI 未找到与该描述明显相关的原帖，请换个关键词试试" : "");
    return { mode: libraryAiState.mode, matches: valid };
  } catch (err) {
    if (err && err.name === "AbortError") return { mode: "aborted", matches: [] };
    if (libraryAiState.abortCtrl !== ac) return { mode: "stale", matches: [] };
    const fbRaw = localFuzzyScoreTurns(q, scoped.map(threadAsTurn));
    const fb = fbRaw
      .filter((m) => scoped[m.index])
      .map((m) => ({ threadId: String(scoped[m.index].id), confidence: m.confidence, reason: m.reason }));
    libraryAiState.mode = "local_fallback";
    libraryAiState.matches = fb;
    libraryAiState.note = fb.length
      ? "网络/模型暂不可用，已自动切换本地智能匹配"
      : "AI 定位暂不可用且本地未找到匹配原帖";
    return { mode: "local_fallback", matches: fb };
  } finally {
    if (libraryAiState.abortCtrl === ac) {
      libraryAiState.abortCtrl = null;
      libraryAiState.loading = false;
      renderLibraryAiBanner();
      await loadLibrary();
    }
  }
}

function loadThreadsIntoWorkbench(threadsArr) {
  const picked = (Array.isArray(threadsArr) ? threadsArr : []).filter(Boolean).slice(0, 15);
  if (!picked.length) return false;

  const nrModal = document.getElementById("note-reader-modal");
  const nrOpen = Boolean(nrModal && !nrModal.classList.contains("hidden"));
  if (nrOpen) {
    const hasUnsavedNr = (state.nrFollowupTurns || []).some((t) => t && String(t.markdown || "").trim());
    if (state.nrFollowupBusy || hasUnsavedNr) {
      const ok = confirm(
        state.nrFollowupBusy
          ? "笔记内正在生成追问，带入原帖到工作台将中止并关闭笔记窗口，确定继续吗？"
          : "当前笔记窗口有未保存的临时追问，带入原帖到工作台将关闭笔记并放弃未保存追问，确定继续吗？"
      );
      if (!ok) return false;
    }
    abortNrFollowupStream();
    resetNoteTocState();
    nrModal.classList.add("hidden");
  }

  detachViewFromActiveTask();
  resetTurnTocState();
  clearLinkedNoteContext();
  closeTrMoreMenu();
  const trModal = document.getElementById("thread-reader-modal");
  if (trModal) trModal.classList.add("hidden");
  if (typeof window.__WCF_SET_MOBILE_SHEET__ === "function") {
    window.__WCF_SET_MOBILE_SHEET__("closed");
  }
  switchTab("qa");

  const citations = picked.map((t, idx) => {
    const reps = Array.isArray(t.replies) ? t.replies : [];
    const firstRep = reps[0] || {};
    const combinedReply = reps
      .slice(0, 6)
      .map((r) => `${r.floor_label || "楼层"}${r.author ? " @" + r.author : ""}：${r.content || ""}`)
      .join("\n\n");
    return {
      index: idx + 1,
      forum_name: t.forum_name || "已存原帖",
      thread_title: t.title || "未命名原帖",
      thread_url: t.url || "",
      direct_url: t.url || "",
      floor_label: firstRep.floor_label || `共 ${reps.length} 条记录`,
      reply_author: t.author || firstRep.author || "",
      reply_content: (combinedReply || t.question_content || t.title || "").slice(0, 2600),
    };
  });

  const grouped = new Map();
  citations.forEach((c) => {
    const fn = c.forum_name || "已存原帖";
    grouped.set(fn, (grouped.get(fn) || 0) + 1);
  });
  const receipts = Array.from(grouped.entries()).map(([fn, cnt]) => ({
    forum_id: null,
    forum_name: fn,
    count: cnt,
    target: cnt,
    note: "",
    pending: false,
  }));

  const combinedTitle =
    picked.length === 1
      ? `基于已存原帖追问：${picked[0].title || "未命名原帖"}`
      : `基于 ${picked.length} 篇已存原帖联合分析：${picked
          .slice(0, 2)
          .map((t) => String(t.title || "").slice(0, 22))
          .join(" / ")}${picked.length > 2 ? " 等" : ""}`;

  const sections = picked.map((t, i) => {
    const reps = (t.replies || []).slice(0, 4);
    const repMd = reps
      .map(
        (r) =>
          `> **${r.floor_label || "正文"}**${r.author ? ` @${r.author}` : ""}：${String(r.content || "").slice(0, 650)}`
      )
      .join("\n>\n");
    return `## ${i + 1}. ${t.title || "未命名原帖"} [${i + 1}]\n\n- 来源：${t.forum_name || "已存原帖"}${t.collected_at ? ` · 收录于 ${t.collected_at}` : ""} · 共 ${(t.replies || []).length} 条记录\n\n${repMd || t.question_content || "（无正文摘录）"}`;
  });
  const combinedMd = `> 已从「已存原帖」载入 **${picked.length}** 篇本地原帖与评论作为溯源依据，您可直接在底部输入问题让 AI 深度总结、横向对比或联网补搜。\n\n${sections.join("\n\n---\n\n")}`;

  state.currentQaId = null;
  state.turns = [{ question: combinedTitle, markdown: combinedMd, created_at: nowShortStamp(), attachments: [] }];
  state.activeCitations = citations;
  state.sourceReceipts = receipts;
  state.sourceFilterKey = "all";

  const stage = document.getElementById("qa-stage");
  stage.classList.remove("centered");
  stage.classList.add("compact");
  document.getElementById("studio-hero").classList.add("hidden");
  document.getElementById("stream-status-bar").classList.add("hidden");
  document.getElementById("qa-result-grid").classList.remove("hidden");
  document.getElementById("followup-box").classList.remove("hidden");

  const turnsContainer = document.getElementById("turns-container");
  turnsContainer.innerHTML = `
    <div class="turn-block" id="turn-block-0" data-turn-idx="0">
      ${buildTurnHeaderHtml(state.turns[0], 0, { totalTurns: 1, mainBadgeLabel: `已载入 ${picked.length} 篇原帖` })}
      <div class="prose turn-prose">${renderRichMarkdown(combinedMd)}</div>
    </div>
  `;
  bindCiteButtons(turnsContainer, state.activeCitations, "floor-card-", "self");
  assignTurnSectionAnchors(turnsContainer);
  bindTurnTocTriggers(turnsContainer);
  refreshTurnTocUi();
  renderRightSourcesPane();
  updateLinkedNoteContextBarUi();

  const fInp = document.getElementById("followup-input");
  if (fInp) {
    if (typeof fInp.focus === "function") fInp.focus();
    if (typeof fInp.scrollIntoView === "function") fInp.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  showToast(`已将 ${picked.length} 篇原帖带入问答工作台，请直接输入追问或对比分析需求`);
  return true;
}

function renderThreadReaderFloors() {
  const th = threadReaderState.thread;
  const bodyEl = document.getElementById("tr-floors-body");
  const countEl = document.getElementById("tr-floor-count");
  if (!th || !bodyEl) return;

  const baseFloors = [];
  if (th.question_content && String(th.question_content).trim()) {
    const qClean = String(th.question_content).trim();
    const dupInReps = (th.replies || []).some((r) => String((r && r.content) || "").trim().startsWith(qClean.slice(0, 60)));
    if (!dupInReps) {
      baseFloors.push({ floor_label: "主帖正文", author: th.author || "", content: qClean });
    }
  }
  for (const r of th.replies || []) {
    baseFloors.push(r);
  }

  const tokens = parseLibraryQueryTokens(threadReaderState.query);
  const filtered = tokens.length
    ? baseFloors.filter((r) => {
        const blob = `${r.floor_label || ""} ${r.author || ""} ${r.content || ""}`.toLowerCase();
        const aLow = String(r.author || "").toLowerCase();
        return tokens.every((tk) => (tk.startsWith("@") && tk.length > 1 ? aLow.includes(tk.slice(1)) : blob.includes(tk)));
      })
    : baseFloors;

  if (countEl) {
    countEl.textContent = tokens.length
      ? `命中 ${filtered.length} / ${baseFloors.length} 条记录`
      : `共 ${baseFloors.length} 条记录`;
  }

  if (!filtered.length) {
    bodyEl.innerHTML = `<div class="clean-card"><p class="muted">当前原帖中未找到匹配的楼层或评论</p></div>`;
    return;
  }

  bodyEl.innerHTML = filtered
    .map(
      (r, idx) => `
      <div class="tr-floor-card">
        <div class="tr-floor-head">
          <span>${escapeHtml(r.floor_label || `楼层 #${idx + 1}`)}${r.author ? ` @${escapeHtml(r.author)}` : ""}${r.votes ? ` · 👍 ${escapeHtml(String(r.votes))}` : ""}</span>
          <button type="button" class="text-btn btn-tr-clip-floor" data-fidx="${idx}" style="font-size:12px;">摘录存笔记</button>
        </div>
        <div class="prose prose-compact">${renderRichMarkdown(r.content || "", { enableCiteClicks: false })}</div>
      </div>
    `
    )
    .join("");

  annotateOverflowTables(bodyEl);
  bodyEl.querySelectorAll(".btn-tr-clip-floor").forEach((btn) => {
    btn.addEventListener("click", () => {
      const f = filtered[Number(btn.dataset.fidx)];
      if (!f) return;
      openQuickSaveNoteModal({
        modalTitle: "摘录单条楼层存入笔记",
        title: `${th.title || "原帖摘录"}（${f.floor_label || "楼层"}）`,
        category: state.noteCategories[0] || shortSourceLabel(th.forum_name || "原文摘录"),
        content: `### ${f.floor_label || "摘录"}${f.author ? " @" + f.author : ""}\n\n${f.content || ""}`,
        comment: `摘录自原帖《${th.title || ""}》`,
        source_name: th.forum_name || "",
        source_url: th.url || "",
        citations: [
          {
            index: 1,
            forum_name: th.forum_name || "",
            thread_title: th.title || "",
            thread_url: th.url || "",
            direct_url: th.url || "",
            floor_label: f.floor_label || "摘录",
            reply_author: f.author || th.author || "",
            reply_content: String(f.content || "").slice(0, 1200),
          },
        ],
        showContentInput: true,
      });
    });
  });
}

function openThreadReader(thread) {
  if (!thread) return false;
  const modal = document.getElementById("thread-reader-modal");
  if (!modal) return false;
  closeTrMoreMenu();
  const seq = ++threadReaderState.openSeq;
  threadReaderState.thread = thread;
  threadReaderState.query = "";
  const badge = document.getElementById("tr-source-badge");
  const timeEl = document.getElementById("tr-time");
  const titleEl = document.getElementById("tr-title");
  const starBtn = document.getElementById("btn-tr-star");
  const searchInp = document.getElementById("tr-floor-search");
  const scrollBody = document.getElementById("tr-scroll-body");

  if (badge) badge.textContent = shortSourceLabel(thread.forum_name || "已存原帖");
  if (timeEl) timeEl.textContent = thread.collected_at || "";
  if (titleEl) titleEl.textContent = thread.title || "未命名原帖";
  if (starBtn) {
    starBtn.disabled = false;
    starBtn.textContent = thread.is_starred ? "★ 已收藏" : "☆ 收藏";
  }
  if (searchInp) searchInp.value = "";
  renderThreadReaderFloors();
  if (scrollBody) scrollBody.scrollTop = 0;
  modal.classList.remove("hidden");

  // Sync real starred status from LocalVault when opened from a transient citation card (e.g. id: "cite_N")
  if (window.LocalVault && typeof window.LocalVault.loadThreads === "function" && window.LocalVault.isUnlocked?.()) {
    window.LocalVault.loadThreads()
      .then((list) => {
        if (threadReaderState.openSeq !== seq || threadReaderState.thread !== thread) return;
        const matched = findVaultThreadMatch(list, thread);
        if (matched) {
          thread._vaultId = matched.id;
          thread.is_starred = matched.is_starred ? 1 : 0;
          if (!thread.collected_at && matched.collected_at && timeEl) {
            timeEl.textContent = matched.collected_at;
          }
          if (starBtn) starBtn.textContent = thread.is_starred ? "★ 已收藏" : "☆ 收藏";
        }
      })
      .catch(() => {});
  }
  return true;
}

window.__WCF_TOGGLE_TR_STAR__ = toggleThreadReaderStar;

function updateLibraryBatchBarUi() {
  const bar = document.getElementById("library-batch-bar");
  if (!bar) return;
  const visible = libraryBatchState.visibleThreads || [];
  bar.classList.toggle("hidden", visible.length === 0);

  const visibleIdSet = new Set(visible.map((t) => String(t.id)));
  const selectedInView = visible.filter((t) => libraryBatchState.selectedIds.has(String(t.id)));
  const selCount = selectedInView.length;

  const chkAll = document.getElementById("chk-lib-select-all");
  const summaryEl = document.getElementById("lib-select-summary");
  const clearSelBtn = document.getElementById("btn-lib-clear-sel");
  const btnToQa = document.getElementById("btn-lib-batch-to-qa");
  const btnStar = document.getElementById("btn-lib-batch-star");
  const btnUnstar = document.getElementById("btn-lib-batch-unstar");
  const btnToNote = document.getElementById("btn-lib-batch-to-note");
  const btnExport = document.getElementById("btn-lib-batch-export");
  const btnDel = document.getElementById("btn-lib-batch-delete");

  if (chkAll) {
    chkAll.checked = visible.length > 0 && selCount === visible.length;
    chkAll.indeterminate = selCount > 0 && selCount < visible.length;
  }
  if (summaryEl) {
    summaryEl.textContent =
      selCount > 0 ? `已选 ${selCount} / ${visible.length} 篇` : `全选当前（${visible.length} 篇）`;
  }
  if (clearSelBtn) clearSelBtn.classList.toggle("hidden", selCount === 0);
  if (btnToQa) {
    btnToQa.disabled = selCount === 0;
    btnToQa.textContent = selCount > 0 ? `带入工作台追问 (${selCount}) ↗` : "带入工作台追问 ↗";
  }
  if (btnStar) btnStar.disabled = selCount === 0;
  if (btnUnstar) btnUnstar.disabled = selCount === 0;
  if (btnToNote) btnToNote.disabled = selCount === 0;
  if (btnDel) {
    btnDel.disabled = selCount === 0;
    btnDel.textContent = selCount > 0 ? `批量删除 (${selCount})` : "批量删除";
  }
  if (btnExport) {
    btnExport.textContent = selCount > 0 ? `导出选中 (${selCount})` : `导出当前 (.md)`;
  }
  const btnExportPdf = document.getElementById("btn-lib-batch-export-pdf");
  if (btnExportPdf) {
    btnExportPdf.textContent = selCount > 0 ? `导出 PDF (${selCount})` : "导出 PDF";
  }
  if (typeof updateStickyFilterBadges === "function") updateStickyFilterBadges();

  for (const sid of Array.from(libraryBatchState.selectedIds)) {
    if (!visibleIdSet.has(sid)) {
      libraryBatchState.selectedIds.delete(sid);
    }
  }
}

function renderLibrarySourcePills(allThreads) {
  const pillsEl = document.getElementById("library-source-pills");
  if (!pillsEl) return;
  const counts = new Map();
  for (const t of allThreads || []) {
    const label = shortSourceLabel(t.forum_name || "未分类来源");
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  if (counts.size <= 1) {
    pillsEl.innerHTML = "";
    libraryBatchState.sourceFilter = "";
    return;
  }
  if (libraryBatchState.sourceFilter && !counts.has(libraryBatchState.sourceFilter)) {
    libraryBatchState.sourceFilter = "";
  }
  const items = [["", `全部 (${allThreads.length})`], ...Array.from(counts.entries()).map(([k, v]) => [k, `${k} (${v})`])];
  pillsEl.innerHTML = items
    .map(
      ([val, text]) =>
        `<button type="button" class="pill-btn ${libraryBatchState.sourceFilter === val ? "active" : ""}" data-src="${escapeHtml(val)}">${escapeHtml(text)}</button>`
    )
    .join("");
  pillsEl.querySelectorAll(".pill-btn").forEach((b) => {
    b.addEventListener("click", () => {
      libraryBatchState.sourceFilter = b.dataset.src || "";
      libraryBatchState.selectedIds.clear();
      clearLibraryAiSearch(false);
      loadLibrary();
    });
  });
}

async function loadLibrary(opts = {}) {
  const searchEl = document.getElementById("library-search-input");
  const rawQ = (searchEl ? searchEl.value : "").trim();
  const tokens = parseLibraryQueryTokens(rawQ);
  const starred = Boolean(document.getElementById("chk-starred-only")?.checked);
  const sortSel = document.getElementById("lib-sort-select");
  if (sortSel && sortSel.value) libraryBatchState.sortBy = sortSel.value;
  if (!opts.keepPage) {
    libraryBatchState.shownCount = libraryBatchState.pageSize;
  }

  const box = document.getElementById("library-list");
  const loadMoreWrap = document.getElementById("lib-load-more-wrap");
  const loadMoreBtn = document.getElementById("btn-lib-load-more");
  const statsEl = document.getElementById("lib-stats-summary");
  if (!box) return;

  const allThreads = await window.LocalVault.loadThreads();
  renderLibrarySourcePills(allThreads);
  renderLibraryAiBanner();

  const starredTotal = allThreads.filter((t) => Boolean(t.is_starred)).length;
  const aiMap = new Map((libraryAiState.matches || []).map((m) => [String(m.threadId), m]));
  const excerptById = new Map();
  let threads = [];

  if (libraryAiState.matches.length > 0) {
    const byId = new Map(allThreads.map((t) => [String(t.id), t]));
    threads = libraryAiState.matches
      .map((m) => byId.get(String(m.threadId)))
      .filter((t) => {
        if (!t) return false;
        if (starred && !t.is_starred) return false;
        if (libraryBatchState.sourceFilter && shortSourceLabel(t.forum_name || "未分类来源") !== libraryBatchState.sourceFilter) {
          return false;
        }
        return true;
      });
    threads.forEach((t) => {
      const mInfo = matchLibraryThread(t, []);
      excerptById.set(String(t.id), mInfo.excerptHtml);
    });
  } else {
    const filtered = [];
    for (const t of allThreads) {
      if (starred && !t.is_starred) continue;
      if (libraryBatchState.sourceFilter && shortSourceLabel(t.forum_name || "未分类来源") !== libraryBatchState.sourceFilter) {
        continue;
      }
      const mInfo = matchLibraryThread(t, tokens);
      if (!mInfo.matched) continue;
      excerptById.set(String(t.id), mInfo.excerptHtml);
      filtered.push(t);
    }
    threads = sortLibraryThreads(filtered, libraryBatchState.sortBy);
  }

  if (statsEl) {
    statsEl.textContent =
      threads.length !== allThreads.length
        ? `共 ${allThreads.length} 篇 · ★ 收藏 ${starredTotal} 篇 · 命中 ${threads.length} 篇`
        : `共 ${allThreads.length} 篇 · ★ 收藏 ${starredTotal} 篇`;
  }

  libraryBatchState.visibleThreads = threads;
  const visIds = new Set(threads.map((t) => String(t.id)));
  for (const sid of Array.from(libraryBatchState.selectedIds)) {
    if (!visIds.has(sid)) libraryBatchState.selectedIds.delete(sid);
  }
  updateLibraryBatchBarUi();

  if (!threads.length) {
    if (loadMoreWrap) loadMoreWrap.classList.add("hidden");
    box.innerHTML = `
      <div class="clean-card" style="text-align:center;padding:24px 16px;">
        <p class="muted" style="margin-bottom:${rawQ ? "10px" : "0"};">${rawQ ? `未找到字面包含「${escapeHtml(rawQ)}」的原帖` : "暂无匹配的已收录原帖"}</p>
        ${rawQ ? `<button type="button" class="btn-dark btn-xs btn-lib-try-ai">✨ 改用 AI 语义找原帖</button>` : ""}
      </div>
    `;
    box.querySelector(".btn-lib-try-ai")?.addEventListener("click", () => runLibraryAiSearch(rawQ));
    return;
  }

  const displayThreads = threads.slice(0, libraryBatchState.shownCount);
  const remaining = Math.max(0, threads.length - displayThreads.length);
  if (loadMoreWrap && loadMoreBtn) {
    loadMoreWrap.classList.toggle("hidden", remaining === 0);
    if (remaining > 0) {
      loadMoreBtn.textContent = `加载更多原帖（已显示 ${displayThreads.length} / ${threads.length} 篇，剩余 ${remaining} 篇）`;
    }
  }

  box.innerHTML = displayThreads
    .map((t, idx) => {
      const sid = String(t.id);
      const isSel = libraryBatchState.selectedIds.has(sid);
      const aiHit = aiMap.get(sid) || null;
      const excerptHtml = excerptById.get(sid) || "";
      const repCount = (t.replies || []).length;
      return `
      <div class="clean-card lib-card ${isSel ? "selected" : ""} ${aiHit ? "ai-hit" : ""}" data-id="${escapeHtml(sid)}">
        <div class="lib-card-head">
          <div class="lib-card-left">
            <input type="checkbox" class="lib-card-chk chk-lib-item" data-id="${escapeHtml(sid)}" ${isSel ? "checked" : ""} aria-label="选择原帖" />
            <div style="min-width:0;flex:1;">
              <div class="muted" style="font-size:12px;margin-bottom:3px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <span>${escapeHtml(t.forum_name)} · ${repCount} 条记录 · ${escapeHtml(t.collected_at || "")}</span>
                ${aiHit ? `<span class="toc-ai-pill">AI 推荐</span>` : ""}
              </div>
              <button type="button" class="lib-card-title-btn btn-read-t" data-idx="${idx}" title="点击展开阅读全部楼层与楼层内搜索">${escapeHtml(t.title)}</button>
            </div>
          </div>
          <div class="lib-card-actions" style="display:flex;gap:10px;align-items:center;flex-shrink:0;">
            <button type="button" class="text-btn btn-read-t" data-idx="${idx}">阅读</button>
            <button type="button" class="text-btn btn-star" data-id="${escapeHtml(sid)}">${t.is_starred ? "★ 已收藏" : "☆ 收藏"}</button>
            <button type="button" class="text-btn btn-lib-note" data-idx="${idx}">存入笔记</button>
            <button type="button" class="ref-link-btn btn-open-t" data-idx="${idx}">原文 ↗</button>
            <button type="button" class="text-btn btn-del-t" data-id="${escapeHtml(sid)}" style="color:#e11d48;">删除</button>
          </div>
        </div>
        ${aiHit && aiHit.reason ? `<div class="toc-ai-reason" style="padding-left:0;margin-top:6px;">定位理由：${escapeHtml(aiHit.reason)}</div>` : ""}
        ${excerptHtml ? `<div class="lib-card-excerpt">${excerptHtml}</div>` : ""}
        <details class="lib-lazy-details" data-idx="${idx}" style="margin-top:8px;">
          <summary style="cursor:pointer;font-size:12.5px;color:#71717a;">展开查看全部 ${repCount} 条楼层与评论</summary>
          <div class="lib-lazy-body" style="margin-top:8px;display:grid;gap:8px;"></div>
        </details>
      </div>
    `;
    })
    .join("");

  box.querySelectorAll(".lib-lazy-details").forEach((det) => {
    det.addEventListener("toggle", () => {
      if (!det.open || det.dataset.rendered === "1") return;
      const th = displayThreads[Number(det.dataset.idx)];
      const bodyEl = det.querySelector(".lib-lazy-body");
      if (!th || !bodyEl) return;
      const reps = Array.isArray(th.replies) ? th.replies : [];
      bodyEl.innerHTML = reps.length
        ? reps
            .map(
              (r) => `<div class="prose prose-compact" style="padding:10px 12px;background:#fafafa;border-radius:8px;">
                <div style="font-weight:600;margin-bottom:4px;">${escapeHtml(r.floor_label || "楼层")} ${r.author ? "@" + escapeHtml(r.author) : ""}</div>
                ${renderRichMarkdown(r.content, { enableCiteClicks: false })}
              </div>`
            )
            .join("")
        : `<div class="muted" style="font-size:12.5px;padding:6px 0;">暂无评论楼层记录</div>`;
      det.dataset.rendered = "1";
      annotateOverflowTables(bodyEl);
    });
  });

  box.querySelectorAll(".chk-lib-item").forEach((chk) => {
    chk.addEventListener("change", () => {
      const sid = String(chk.dataset.id);
      if (chk.checked) libraryBatchState.selectedIds.add(sid);
      else libraryBatchState.selectedIds.delete(sid);
      const card = chk.closest(".lib-card");
      if (card) card.classList.toggle("selected", chk.checked);
      updateLibraryBatchBarUi();
    });
  });

  box.querySelectorAll(".btn-read-t").forEach((b) => {
    b.addEventListener("click", () => {
      const th = displayThreads[Number(b.dataset.idx)];
      if (th) openThreadReader(th);
    });
  });

  box.querySelectorAll(".btn-open-t").forEach((b) => {
    b.addEventListener("click", () => {
      const th = displayThreads[Number(b.dataset.idx)];
      if (th) openSourceUrl(th.url);
    });
  });

  box.querySelectorAll(".btn-lib-note").forEach((b) => {
    b.addEventListener("click", () => {
      const th = displayThreads[Number(b.dataset.idx)];
      if (!th) return;
      const bodyMd = (th.replies || [])
        .map((r) => `### ${r.floor_label || "正文"}${r.author ? " @" + r.author : ""}\n\n${r.content || ""}`)
        .join("\n\n");
      openQuickSaveNoteModal({
        modalTitle: "原帖存入我的笔记",
        title: th.title || "已存原帖摘录",
        category: state.noteCategories[0] || shortSourceLabel(th.forum_name || "原文摘录"),
        content: bodyMd || th.question_content || th.title,
        comment: `来源：${th.forum_name || "已存原帖"}`,
        source_name: th.forum_name || "",
        source_url: th.url || "",
        citations: [
          {
            index: 1,
            forum_name: th.forum_name || "",
            thread_title: th.title || "",
            thread_url: th.url || "",
            direct_url: th.url || "",
            floor_label: `共 ${(th.replies || []).length} 条记录`,
            reply_author: th.author || "",
            reply_content: bodyMd.slice(0, 1200),
          },
        ],
        showContentInput: true,
      });
    });
  });

  box.querySelectorAll(".btn-star").forEach((b) => {
    b.addEventListener("click", async () => {
      const cur = await window.LocalVault.loadThreads();
      const target = cur.find((x) => String(x.id) === String(b.dataset.id));
      if (target) {
        target.is_starred = target.is_starred ? 0 : 1;
        await window.LocalVault.saveThreads(cur);
      }
      loadLibrary({ keepPage: true });
    });
  });

  box.querySelectorAll(".btn-del-t").forEach((b) => {
    b.addEventListener("click", async () => {
      const sid = String(b.dataset.id);
      const cur = await window.LocalVault.loadThreads();
      const target = cur.find((x) => String(x.id) === sid);
      const tTitle = String((target && target.title) || "该条原帖").slice(0, 42);
      if (!confirm(`确定要删除已存原帖「${tTitle}」吗？\n删除后将无法恢复。`)) return;
      const next = cur.filter((x) => String(x.id) !== sid);
      libraryBatchState.selectedIds.delete(sid);
      await window.LocalVault.saveThreads(next);
      loadLibrary({ keepPage: true });
      refreshGlobalState();
    });
  });
}

window.__WCF_LIB_AI_FIND__ = runLibraryAiSearch;
window.__WCF_LIB_DEDUP__ = dedupSavedThreads;
window.__WCF_THREADS_TO_QA__ = loadThreadsIntoWorkbench;
window.__WCF_OPEN_THREAD_READER__ = openThreadReader;

function openCookiePasteModal(platformKey, label) {
  const existing = (state.authSessions && state.authSessions[platformKey]) || null;
  document.getElementById("cp-modal-title").textContent = `导入「${label}」个人 Cookie`;
  document.getElementById("cp-platform-key").value = platformKey;
  document.getElementById("cp-cookie-input").value = existing ? existing.cookieHeader || "" : "";
  document.getElementById("cookie-paste-modal").classList.remove("hidden");
}

async function confirmAndSavePlatformLogin(forumId, pKey, forumName) {
  // Always re-detect companion once in case user just loaded it in chrome://extensions
  if (!state.companionInstalled && window.CompanionBridge) {
    const det = await window.CompanionBridge.detect(700);
    state.companionInstalled = det.installed;
    state.companionVersion = det.version;
    updateCompanionBannerUi();
  }

  if (!state.companionInstalled) {
    showToast("尚未安装浏览器伴侣扩展：无法自动读取原站登录态，请先下载安装上方伴侣扩展，或手动粘贴 Cookie");
    openCookiePasteModal(pKey, forumName || pKey);
    return;
  }

  const forum = state.forums.find((x) => String(x.id) === String(forumId)) || null;
  const targetDomains = extractForumDomains(forum);
  const targetBaseUrl = (forum && forum.base_url) || "";

  try {
    const res = await window.CompanionBridge.syncPlatformCookies(pKey, targetDomains, targetBaseUrl);
    if (res && res.loggedInVerified === false) {
      showToast(
        res.authHint ||
          `检测到「${shortSourceLabel(forumName || pKey)}」尚未完成账号登录（仅发现 ${res.cookiesCount || 0} 条访客 Cookie），请先在新标签页登录成功后再点「已经登录 · 保存」`,
        true
      );
      return;
    }
    state.authSessions = await window.LocalVault.setPlatformCookie(pKey, {
      cookieHeader: res.cookieHeader,
      cookiesList: res.cookiesList || [],
      cookiesCount: res.cookiesCount,
      loggedInVerified: true,
      domains: res.domains,
      syncedAt: res.syncedAt,
      method: "companion",
    });
    state.pendingLoginSource = null;
    const waitBar = document.getElementById("source-login-wait-bar");
    if (waitBar) waitBar.classList.add("hidden");
    showToast(`✓ 已验证真实登录态！并将「${shortSourceLabel(forumName || pKey)}」完整凭证加密存入本地文件夹 (${res.cookiesCount} 条凭证)`);
    loadForums();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function logoutPlatformSource(forumId, pKey, forumName) {
  const shortName = shortSourceLabel(forumName || pKey);
  const canClearBrowser = state.companionInstalled && pKey !== "notebooklm" && window.CompanionBridge;
  const confirmMsg = canClearBrowser
    ? `确认退出「${shortName}」吗？\n\n将清除本地文件夹中保存的加密凭证，并同时清理浏览器中该网站的旧 Cookie，方便您彻底重新登录抓取完整凭证。`
    : `确认清除本地保存的「${shortName}」登录凭证吗？${pKey === "notebooklm" ? "\n（仅清除本地存档中的凭证，不会影响您浏览器中的其他 Google 服务登录状态）" : ""}`;

  if (!confirm(confirmMsg)) return;

  state.authSessions = await window.LocalVault.clearPlatformCookie(pKey);
  if (state.pendingLoginSource && String(state.pendingLoginSource.id) === String(forumId)) {
    state.pendingLoginSource = null;
    const waitBar = document.getElementById("source-login-wait-bar");
    if (waitBar) waitBar.classList.add("hidden");
  }

  let browserClearedMsg = "";
  if (canClearBrowser) {
    try {
      const forum = state.forums.find((x) => String(x.id) === String(forumId)) || null;
      const clr = await window.CompanionBridge.clearPlatformCookies(pKey, extractForumDomains(forum), (forum && forum.base_url) || "");
      if (clr && clr.removedCount > 0) {
        browserClearedMsg = `，并已清理浏览器旧 Cookie (${clr.removedCount} 条)`;
      }
    } catch (_err) {
      // Older companion extension (<1.2.1) without CLEAR_COOKIES: local vault is still cleanly cleared!
      browserClearedMsg = "（如需彻底重登，建议在原站手动退出或升级伴侣至 v1.2.1）";
    }
  }

  showToast(`已退出「${shortName}」并清空本地凭证${browserClearedMsg}`);
  loadForums();
}

async function loadForums() {
  const grid = document.getElementById("forums-grid");
  updateCompanionBannerUi();

  grid.innerHTML = state.forums
    .map((f) => {
      const pKey = detectPlatformKey(f);
      const isPublic = pKey === "reddit" || !f.requires_login;
      const sess = (state.authSessions && state.authSessions[pKey]) || null;
      const hasCookie = Boolean(sess && sess.cookieHeader);
      const cookieLow = String((sess && sess.cookieHeader) || "").toLowerCase();
      const missingAuthToken =
        (pKey === "zhihu" && hasCookie && !cookieLow.includes("z_c0=")) ||
        (pKey === "xiaohongshu" && hasCookie && !cookieLow.includes("web_session=") && !cookieLow.includes("id_token="));
      const missingCompanionToken =
        !missingAuthToken &&
        ((pKey === "zhihu" && hasCookie && !cookieLow.includes("d_c0=")) ||
          (pKey === "xiaohongshu" && hasCookie && !cookieLow.includes("a1=")));
      const isWaiting = Boolean(state.pendingLoginSource && String(state.pendingLoginSource.id) === String(f.id));

      let pillCls = "idle";
      let statusText = "未登录";
      if (IS_CLOUD_HOST && pKey === "notebooklm") {
        pillCls = "idle";
        statusText = "仅本地 Python 版可用";
      } else if (isPublic) {
        pillCls = hasCookie ? "ok" : "public";
        statusText = hasCookie
          ? `已打通登录态 · ${sess.cookiesCount || "已存"} 条凭证`
          : isWaiting
          ? "等待登录完成 → 点下方保存"
          : "公开可用 · 可选登录打通";
      } else if (missingAuthToken) {
        pillCls = "warn";
        statusText = `缺核心登录令牌 (${sess.cookiesCount || 1} 条) · 请退出重登`;
      } else if (missingCompanionToken) {
        pillCls = "wait";
        statusText = `已登录 (${sess.cookiesCount || 1} 条) · 点重新同步补全辅助凭证`;
      } else if (hasCookie) {
        pillCls = "ok";
        statusText = `已完整登录 · ${sess.cookiesCount || "已存"} 条凭证`;
      } else if (isWaiting) {
        pillCls = "wait";
        statusText = "等待登录完成 → 点下方保存";
      }

      const maxVal = f.max_results || 5;

      return `
        <div class="source-card ${f.enabled ? "" : "off"}">
          <div class="src-card-body">
            <div class="src-card-head">
              <strong class="src-card-title">${escapeHtml(f.name)}</strong>
              <label class="inline-chk src-enable-chk">
                <input type="checkbox" class="chk-src-enable" data-id="${f.id}" ${f.enabled ? "checked" : ""} />
                <span>启用</span>
              </label>
            </div>

            <div class="src-meta-line">
              <span class="src-status-pill ${pillCls}">${escapeHtml(statusText)}</span>
              <span class="src-url-text" title="${escapeHtml(f.base_url)}">${escapeHtml(f.base_url.replace(/^https?:\/\//, ""))}</span>
            </div>

            <div class="src-quota-line">
              <span>单次采帖</span>
              <input type="number" class="src-count-input inp-card-max" data-id="${f.id}" min="1" value="${maxVal}" />
              <span class="muted">篇（无上限）</span>
            </div>

            ${f.notes ? `<p class="src-note-text">${escapeHtml(f.notes)}</p>` : ""}
          </div>

          <div class="src-card-footer">
            ${
              f.source_type !== "mcp_stdio"
                ? `<div class="src-auth-row">
                     ${
                       hasCookie
                         ? `<button type="button" class="btn-dark btn-xs src-btn btn-sync-cookie ${isWaiting ? "btn-confirm-logged" : ""}" data-id="${f.id}" data-pkey="${escapeHtml(pKey)}">重新同步</button>
                            <button type="button" class="btn-light btn-xs src-btn btn-open-login-site" data-id="${f.id}" data-pkey="${escapeHtml(pKey)}" data-url="${escapeHtml(f.base_url)}">去原站 ↗</button>
                            <button type="button" class="btn-danger-soft btn-xs src-btn btn-logout-source" data-id="${f.id}" data-pkey="${escapeHtml(pKey)}">退出登录</button>`
                         : `<button type="button" class="btn-light btn-xs src-btn btn-open-login-site" data-id="${f.id}" data-pkey="${escapeHtml(pKey)}" data-url="${escapeHtml(f.base_url)}">① 去原站登录 ↗</button>
                            <button type="button" class="btn-dark btn-xs src-btn btn-sync-cookie ${isWaiting ? "btn-confirm-logged" : ""}" data-id="${f.id}" data-pkey="${escapeHtml(pKey)}">② 我已登录 · 保存</button>`
                     }
                   </div>
                   <div class="src-util-row">
                     <button type="button" class="text-btn src-util-link btn-paste-cookie" data-id="${f.id}" data-pkey="${escapeHtml(pKey)}">手动粘贴 Cookie</button>
                     <div class="src-util-right">
                       <button type="button" class="text-btn src-util-link btn-src-edit" data-id="${f.id}">编辑</button>
                       <span class="src-dot-sep">·</span>
                       <button type="button" class="text-btn src-util-link btn-src-del" data-id="${f.id}">移除</button>
                     </div>
                   </div>`
                : `<div class="src-util-row src-util-solo">
                     <button type="button" class="text-btn src-util-link btn-open-site" data-url="${escapeHtml(f.base_url)}">访问站点 ↗</button>
                     <div class="src-util-right">
                       <button type="button" class="text-btn src-util-link btn-src-edit" data-id="${f.id}">编辑</button>
                       <span class="src-dot-sep">·</span>
                       <button type="button" class="text-btn src-util-link btn-src-del" data-id="${f.id}">移除</button>
                     </div>
                   </div>`
            }
          </div>
        </div>
      `;
    })
    .join("");

  grid.querySelectorAll(".inp-card-max").forEach((inp) => {
    inp.addEventListener("change", async () => {
      const id = Number(inp.dataset.id);
      const val = Math.max(1, parseInt(inp.value || "5", 10) || 5);
      inp.value = String(val);
      const target = state.forums.find((x) => Number(x.id) === id);
      if (target) target.max_results = val;
      await persistAccountConfig();
      showToast(`已更新单次采帖数量为 ${val} 篇`);
      renderSourcePopover();
    });
  });

  grid.querySelectorAll(".chk-src-enable").forEach((chk) => {
    chk.addEventListener("change", async () => {
      const id = Number(chk.dataset.id);
      const target = state.forums.find((x) => Number(x.id) === id);
      if (target) target.enabled = chk.checked ? 1 : 0;
      if (chk.checked) state.selectedForumIds.add(id);
      else state.selectedForumIds.delete(id);
      await persistAccountConfig();
      loadForums();
      renderSourcePopover();
    });
  });

  grid.querySelectorAll(".btn-open-site").forEach((btn) => {
    btn.addEventListener("click", () => openSourceUrl(btn.dataset.url));
  });

  grid.querySelectorAll(".btn-open-login-site").forEach((btn) => {
    btn.addEventListener("click", () => {
      const fid = Number(btn.dataset.id);
      const pKey = btn.dataset.pkey;
      const forum = state.forums.find((x) => Number(x.id) === fid);
      const fname = forum ? forum.name : pKey;
      state.pendingLoginSource = { id: fid, pKey, name: fname };
      const waitBar = document.getElementById("source-login-wait-bar");
      const waitMsg = document.getElementById("slw-msg");
      if (waitBar && waitMsg) {
        waitMsg.textContent = `已打开【${shortSourceLabel(fname)}】登录页 — 请在新标签页完成登录后，返回点击「我已登录 · 立即检测并保存」`;
        waitBar.classList.remove("hidden");
      }
      if (window.CompanionBridge && window.CompanionBridge.openLoginSheet && window.CompanionBridge.openLoginSheet(btn.dataset.url, pKey, fname)) {
        loadForums();
        return;
      }
      openSourceUrl(btn.dataset.url);
      loadForums();
    });
  });

  grid.querySelectorAll(".btn-sync-cookie").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const fid = Number(btn.dataset.id);
      const pKey = btn.dataset.pkey;
      const forum = state.forums.find((x) => Number(x.id) === fid);
      btn.disabled = true;
      try {
        await confirmAndSavePlatformLogin(fid, pKey, forum ? forum.name : pKey);
      } finally {
        btn.disabled = false;
      }
    });
  });

  grid.querySelectorAll(".btn-logout-source").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const fid = Number(btn.dataset.id);
      const pKey = btn.dataset.pkey;
      const forum = state.forums.find((x) => Number(x.id) === fid);
      btn.disabled = true;
      try {
        await logoutPlatformSource(fid, pKey, forum ? forum.name : pKey);
      } finally {
        btn.disabled = false;
      }
    });
  });

  grid.querySelectorAll(".btn-paste-cookie").forEach((btn) => {
    btn.addEventListener("click", () => {
      const forum = state.forums.find((x) => String(x.id) === String(btn.dataset.id));
      openCookiePasteModal(btn.dataset.pkey, forum ? forum.name : btn.dataset.pkey);
    });
  });

  grid.querySelectorAll(".btn-src-edit").forEach((btn) => btn.addEventListener("click", () => openForumForm(Number(btn.dataset.id))));
  grid.querySelectorAll(".btn-src-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("确认移除此数据源？")) return;
      const id = Number(btn.dataset.id);
      state.forums = state.forums.filter((x) => Number(x.id) !== id);
      state.selectedForumIds.delete(id);
      await persistAccountConfig();
      loadForums();
      refreshGlobalState();
    });
  });
}

function syncForumFormType() {
  const t = document.getElementById("f-source-type").value;
  document.getElementById("f-search-tpl-group").classList.toggle("hidden", t !== "web_forum");
  document.getElementById("f-lang-group").classList.toggle("hidden", t !== "web_forum");
  document.getElementById("f-mcp-config-group").classList.toggle("hidden", t !== "mcp_stdio");
  const nlmOpt = document.getElementById("f-nlm-opt-group");
  if (nlmOpt) nlmOpt.classList.toggle("hidden", IS_CLOUD_HOST || t !== "notebooklm");
}

function openForumForm(editId = null) {
  const card = document.getElementById("forum-form-card");
  card.classList.remove("hidden");
  const nlmChk = document.getElementById("f-nlm-allow-local");
  if (editId) {
    const f = state.forums.find((x) => x.id === editId);
    if (!f) return;
    document.getElementById("forum-form-title").textContent = "编辑数据源";
    document.getElementById("forum-edit-id").value = String(f.id);
    document.getElementById("f-source-type").value = f.source_type || "web_forum";
    document.getElementById("f-name").value = f.name;
    document.getElementById("f-base-url").value = f.base_url;
    document.getElementById("f-lang").value = f.lang || "zh";
    document.getElementById("f-max-results").value = String(f.max_results || 5);
    document.getElementById("f-search-tpl").value = f.search_url_template || "";
    document.getElementById("f-config-json").value = f.config_json || "{}";
    document.getElementById("f-notes").value = f.notes || "";
    if (nlmChk) {
      let allowLoc = false;
      try {
        allowLoc = Boolean(JSON.parse(f.config_json || "{}").allow_local_mcp);
      } catch (_e) { /* ignore */ }
      nlmChk.checked = allowLoc;
    }
  } else {
    document.getElementById("forum-form-title").textContent = "添加数据源";
    document.getElementById("forum-edit-id").value = "";
    document.getElementById("f-source-type").value = "web_forum";
    document.getElementById("f-name").value = "";
    document.getElementById("f-base-url").value = "";
    document.getElementById("f-lang").value = "zh";
    document.getElementById("f-max-results").value = "5";
    document.getElementById("f-search-tpl").value = "";
    document.getElementById("f-config-json").value = "{}";
    document.getElementById("f-notes").value = "";
    if (nlmChk) nlmChk.checked = false;
  }
  syncForumFormType();
}

// ---------------------------------------------------------------------------
// Multi-Model Registry & Collaborative Settings Modal
// ---------------------------------------------------------------------------

const MODEL_PRESETS = {
  deepseek: { name: "DeepSeek 文本主力", provider: "openai_compatible", base_url: "https://api.deepseek.com/v1", model: "deepseek-chat", role_text: true, role_vision: false },
  gemini: { name: "Gemini 多模态识图", provider: "gemini", base_url: "", model: "gemini-2.5-flash", role_text: true, role_vision: true },
  qwen_vl: { name: "Qwen2.5-VL 视觉模型", provider: "openai_compatible", base_url: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen2.5-VL-72B-Instruct", role_text: false, role_vision: true },
  openai: { name: "GPT-4o 全能", provider: "openai_compatible", base_url: "https://api.openai.com/v1", model: "gpt-4o", role_text: true, role_vision: true },
  ollama: { name: "Ollama 本地模型", provider: "ollama", base_url: "http://127.0.0.1:11434/v1", model: "qwen2.5:14b", role_text: true, role_vision: false },
};

let upstreamPickerState = {
  models: [],
  selected: new Set(),
  collapsed: false,
  filter: "",
};
let registryListCollapsed = false;

function resetUpstreamPicker() {
  upstreamPickerState = { models: [], selected: new Set(), collapsed: false, filter: "" };
  const panel = document.getElementById("me-upstream-panel");
  const search = document.getElementById("me-upstream-search");
  const saveBtn = document.getElementById("btn-me-save");
  if (panel) panel.classList.add("hidden");
  if (search) search.value = "";
  if (saveBtn) saveBtn.textContent = "加入模型列表";
}

function renderUpstreamPicker() {
  const panel = document.getElementById("me-upstream-panel");
  const body = document.getElementById("me-upstream-body");
  const listEl = document.getElementById("me-upstream-list");
  const summaryEl = document.getElementById("me-upstream-summary");
  const badgeEl = document.getElementById("me-upstream-selected-badge");
  const toggleBtn = document.getElementById("btn-me-toggle-upstream");
  const resetBtn = document.getElementById("btn-me-reset-single");
  const saveBtn = document.getElementById("btn-me-save");
  if (!panel || !listEl) return;

  const total = upstreamPickerState.models.length;
  if (total === 0) {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");

  const selArr = Array.from(upstreamPickerState.selected);
  const selCount = selArr.length;
  summaryEl.textContent = `上游可用模型（共 ${total} 个）`;
  badgeEl.textContent =
    selCount === 0
      ? "未勾选"
      : selCount === 1
      ? "已选 1 个（单模型）"
      : `已选 ${selCount} 个（多模型协同）`;
  toggleBtn.textContent = upstreamPickerState.collapsed ? "展开选择 ▾" : "收起 ▴";
  body.classList.toggle("hidden", upstreamPickerState.collapsed);
  if (resetBtn) resetBtn.classList.toggle("hidden", selCount <= 1);
  if (saveBtn) {
    saveBtn.textContent = selCount > 1 ? `批量加入选中模型 (${selCount})` : "加入模型列表";
  }

  const kw = upstreamPickerState.filter.trim().toLowerCase();
  const visible = kw
    ? upstreamPickerState.models.filter((m) => m.id.toLowerCase().includes(kw))
    : upstreamPickerState.models;

  if (!visible.length) {
    listEl.innerHTML = `<div class="muted" style="grid-column:1/-1;padding:10px 4px;font-size:12px;">没有匹配「${escapeHtml(upstreamPickerState.filter)}」的模型</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((m) => {
      const checked = upstreamPickerState.selected.has(m.id);
      return `
        <label class="upstream-model-item ${checked ? "selected" : ""}" title="${escapeHtml(m.id)}">
          <input type="checkbox" class="chk-upstream-model" value="${escapeHtml(m.id)}" ${checked ? "checked" : ""} />
          <span>${escapeHtml(m.id)}</span>
        </label>
      `;
    })
    .join("");

  listEl.querySelectorAll(".chk-upstream-model").forEach((chk) => {
    chk.addEventListener("change", () => {
      const mid = chk.value;
      if (chk.checked) upstreamPickerState.selected.add(mid);
      else upstreamPickerState.selected.delete(mid);

      const nextArr = Array.from(upstreamPickerState.selected);
      if (nextArr.length >= 1) {
        document.getElementById("me-model").value = nextArr[0];
      }
      renderUpstreamPicker();
    });
  });
}

function renderModelsRegistryList() {
  const box = document.getElementById("models-registry-list");
  const titleEl = document.getElementById("models-sec-title");
  const toggleBtn = document.getElementById("btn-toggle-registry-list");
  const total = state.modelProfiles.length;
  const activeCollabCount = state.modelProfiles.filter((m) => m.is_primary || m.collab_enabled !== false).length;

  if (titleEl) {
    titleEl.textContent =
      total > 0
        ? `已接入的模型列表（${total} 个 · 已勾选 ${activeCollabCount} 个参与工作）`
        : "已接入的模型列表";
  }
  if (toggleBtn) {
    toggleBtn.classList.toggle("hidden", total <= 1);
    toggleBtn.textContent = registryListCollapsed ? `展开 (${total}) ▾` : "收起 ▴";
  }
  box.classList.toggle("hidden", total > 1 && registryListCollapsed);

  if (!total) {
    box.innerHTML = `<p class="muted" style="padding:8px;">尚未添加模型，请点击右上角「+ 添加新模型接口」</p>`;
    return;
  }

  box.innerHTML = state.modelProfiles
    .map((m, idx) => {
      const tags = [];
      if (m.is_primary) tags.push("主模型");
      if (m.role_text) tags.push("文本推理");
      if (m.role_vision) tags.push("视觉/视频识别");
      if (Number(m.context_window) >= 8000) {
        const cw = Number(m.context_window);
        tags.push(cw >= 1000000 ? `${Math.round(cw / 100000) / 10}M 上下文` : `${Math.round(cw / 1000)}K 上下文`);
      }
      const collabChecked = m.is_primary || m.collab_enabled !== false;
      return `
        <div class="model-row">
          <div style="display:flex;align-items:flex-start;gap:9px;min-width:0;flex:1;">
            <label class="inline-chk" style="margin-top:2px;" title="${m.is_primary ? "主模型默认参与工作" : "勾选后启用协同模式时将并发参与评审"}">
              <input type="checkbox" class="chk-m-collab" data-idx="${idx}" ${collabChecked ? "checked" : ""} ${m.is_primary ? "disabled" : ""} />
            </label>
            <div style="min-width:0;">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <strong style="font-size:13.5px;">${escapeHtml(m.name || m.model)}</strong>
                ${tags.map((t) => `<span class="note-tag">${escapeHtml(t)}</span>`).join("")}
              </div>
              <div class="muted" style="font-size:12px;margin-top:2px;word-break:break-all;">${escapeHtml(m.provider)} · ${escapeHtml(m.model)}</div>
            </div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            ${!m.is_primary ? `<button type="button" class="text-btn btn-m-prim" data-idx="${idx}">设为主模型</button>` : ""}
            <button type="button" class="text-btn btn-m-edit" data-idx="${idx}">编辑</button>
            <button type="button" class="text-btn btn-m-del" data-idx="${idx}" style="color:#e11d48;">移除</button>
          </div>
        </div>
      `;
    })
    .join("");

  box.querySelectorAll(".chk-m-collab").forEach((chk) => {
    chk.addEventListener("change", () => {
      const idx = Number(chk.dataset.idx);
      const prof = state.modelProfiles[idx];
      if (!prof || prof.is_primary) return;
      prof.collab_enabled = chk.checked;
      const enabledCnt = state.modelProfiles.filter((m) => m.is_primary || m.collab_enabled !== false).length;
      const collabBox = document.getElementById("s-collab-mode");
      if (chk.checked && enabledCnt >= 2 && collabBox && !collabBox.checked) {
        collabBox.checked = true;
        showToast("已自动开启多模型协同工作模式");
      }
      renderModelsRegistryList();
    });
  });

  box.querySelectorAll(".btn-m-prim").forEach((b) => {
    b.addEventListener("click", () => {
      const targetIdx = Number(b.dataset.idx);
      state.modelProfiles.forEach((p, i) => {
        p.is_primary = i === targetIdx;
        if (i === targetIdx) p.collab_enabled = true;
      });
      renderModelsRegistryList();
    });
  });

  box.querySelectorAll(".btn-m-edit").forEach((b) => {
    b.addEventListener("click", () => openModelEditor(Number(b.dataset.idx)));
  });

  box.querySelectorAll(".btn-m-del").forEach((b) => {
    b.addEventListener("click", () => {
      state.modelProfiles.splice(Number(b.dataset.idx), 1);
      if (state.modelProfiles.length && !state.modelProfiles.some((x) => x.is_primary)) {
        state.modelProfiles[0].is_primary = true;
      }
      renderModelsRegistryList();
    });
  });
}

function syncMeProviderVisibility() {
  const p = document.getElementById("me-provider").value;
  document.getElementById("me-baseurl-group").classList.toggle("hidden", p === "gemini");
  document.getElementById("me-apikey-group").classList.toggle("hidden", p === "ollama");
}

function openModelEditor(editIdx = null) {
  const editor = document.getElementById("model-editor-box");
  document.getElementById("me-test-msg").classList.add("hidden");
  resetUpstreamPicker();
  editor.classList.remove("hidden");

  if (editIdx !== null && state.modelProfiles[editIdx]) {
    const m = state.modelProfiles[editIdx];
    document.getElementById("model-editor-title").textContent = "编辑模型接口";
    document.getElementById("me-id").value = String(editIdx);
    document.getElementById("me-name").value = m.name || "";
    document.getElementById("me-provider").value = m.provider || "openai_compatible";
    document.getElementById("me-base-url").value = m.base_url || "";
    document.getElementById("me-api-key").value = m.api_key || "";
    document.getElementById("me-model").value = m.model || "";
    document.getElementById("me-role-text").checked = m.role_text !== false;
    document.getElementById("me-role-vision").checked = Boolean(m.role_vision);
    const cwEl = document.getElementById("me-context-window");
    if (cwEl) cwEl.value = Number(m.context_window) >= 8000 ? String(m.context_window) : "";
  } else {
    document.getElementById("model-editor-title").textContent = "添加新模型接口";
    document.getElementById("me-id").value = "";
    document.getElementById("me-name").value = "";
    document.getElementById("me-provider").value = "openai_compatible";
    document.getElementById("me-base-url").value = "https://api.deepseek.com/v1";
    document.getElementById("me-api-key").value = "";
    document.getElementById("me-model").value = "deepseek-chat";
    document.getElementById("me-role-text").checked = true;
    document.getElementById("me-role-vision").checked = false;
    const cwEl = document.getElementById("me-context-window");
    if (cwEl) cwEl.value = "";
  }
  syncMeProviderVisibility();
}

// ---------------------------------------------------------------------------
// Initialization & Event Bindings
// ---------------------------------------------------------------------------

document.addEventListener("DOMContentLoaded", () => {
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#cite-quick-pop") && !e.target.closest(".cite-ref")) {
      hideCiteQuickPop();
    }
    document.getElementById("source-popover").classList.add("hidden");
  });

  document.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  document.getElementById("btn-brand-home").addEventListener("click", () => {
    switchTab("qa");
    resetHome();
  });

  // Global Background Active Task Banner & Inline Stop Controls
  document.getElementById("btn-atb-return")?.addEventListener("click", () => attachViewToActiveTask());
  document.getElementById("btn-atb-stop")?.addEventListener("click", () => stopActiveTask());
  document.getElementById("btn-atb-dismiss")?.addEventListener("click", () => {
    if (state.activeTask) {
      state.activeTask.dismissedBanner = true;
      syncActiveTaskBanner();
    }
  });
  document.getElementById("btn-stream-stop")?.addEventListener("click", () => stopActiveTask());

  // Topbar Collaborative Mode Quick Switch
  document.getElementById("chk-top-collab").addEventListener("change", async (e) => {
    state.collabMode = Boolean(e.target.checked);
    await persistAccountConfig();
    showToast(state.collabMode ? "已开启多模型协同工作模式" : "已切换为单主模型模式");
    refreshGlobalState();
  });

  // Source popover
  const popBtn = document.getElementById("btn-source-popover");
  const popMenu = document.getElementById("source-popover");
  popBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    popMenu.classList.toggle("hidden");
  });
  popMenu.addEventListener("click", (e) => e.stopPropagation());
  document.getElementById("chk-live-collect").addEventListener("change", renderSourcePopover);

  // Unlimited Multimodal File Upload, Drag-Drop & Clipboard Paste
  const mainFileInp = document.getElementById("chat-file-input");
  document.getElementById("btn-attach-files").addEventListener("click", () => mainFileInp.click());
  mainFileInp.addEventListener("change", async () => {
    await uploadFilesToTarget(mainFileInp.files, state.mainAttachments, "attachment-chips", "btn-attach-label");
    mainFileInp.value = "";
  });

  const searchBox = document.getElementById("main-search-box");
  searchBox.addEventListener("dragover", (e) => {
    e.preventDefault();
    searchBox.classList.add("drag-over");
  });
  searchBox.addEventListener("dragleave", () => searchBox.classList.remove("drag-over"));
  searchBox.addEventListener("drop", async (e) => {
    e.preventDefault();
    searchBox.classList.remove("drag-over");
    if (e.dataTransfer.files && e.dataTransfer.files.length) {
      await uploadFilesToTarget(e.dataTransfer.files, state.mainAttachments, "attachment-chips", "btn-attach-label");
    }
  });

  document.getElementById("question-input").addEventListener("paste", async (e) => {
    const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
    const fileObjs = items.filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter(Boolean);
    if (fileObjs.length) {
      await uploadFilesToTarget(fileObjs, state.mainAttachments, "attachment-chips", "btn-attach-label");
    }
  });

  // Follow-up file upload & paste
  const followFileInp = document.getElementById("followup-file-input");
  document.getElementById("btn-followup-attach").addEventListener("click", () => followFileInp.click());
  followFileInp.addEventListener("change", async () => {
    await uploadFilesToTarget(followFileInp.files, state.followupAttachments, "followup-att-chips");
    followFileInp.value = "";
  });
  document.getElementById("followup-input").addEventListener("paste", async (e) => {
    const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
    const fileObjs = items.filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter(Boolean);
    if (fileObjs.length) {
      await uploadFilesToTarget(fileObjs, state.followupAttachments, "followup-att-chips");
    }
  });

  // History drawer & full search / star / dedup / batch management
  document.getElementById("btn-toggle-history").addEventListener("click", () => {
    document.getElementById("history-drawer").classList.remove("hidden");
    renderHistoryDrawer();
    const sInp = document.getElementById("hist-search-input");
    if (sInp) setTimeout(() => sInp.focus(), 60);
  });
  document.getElementById("btn-close-history").addEventListener("click", () => {
    document.getElementById("history-drawer").classList.add("hidden");
  });
  document.getElementById("history-drawer").addEventListener("click", (e) => {
    if (e.target.id === "history-drawer") e.target.classList.add("hidden");
  });
  document.getElementById("hist-search-input").addEventListener("input", (e) => {
    historyUiState.query = e.target.value || "";
    renderHistoryDrawer();
  });
  document.getElementById("btn-hist-filter-all").addEventListener("click", () => {
    historyUiState.starredOnly = false;
    renderHistoryDrawer();
  });
  document.getElementById("btn-hist-filter-starred").addEventListener("click", () => {
    historyUiState.starredOnly = true;
    renderHistoryDrawer();
  });
  document.getElementById("chk-hist-select-all").addEventListener("change", (e) => {
    const checked = Boolean(e.target.checked);
    for (const it of historyUiState.visibleItems || []) {
      const sid = String(it.id);
      if (checked) historyUiState.selectedIds.add(sid);
      else historyUiState.selectedIds.delete(sid);
    }
    renderHistoryDrawer();
  });
  document.getElementById("btn-hist-dedup").addEventListener("click", async () => {
    const all = await window.LocalVault.listHistory();
    if (all.length <= 1) {
      showToast("当前历史记录无需去重");
      return;
    }
    // Group by normalized question: keep ALL starred items + the richest/latest entry per unique question
    const ordered = [...all].sort((a, b) => {
      const sa = a.is_starred ? 1 : 0;
      const sb = b.is_starred ? 1 : 0;
      if (sa !== sb) return sb - sa;
      const ca = Array.isArray(a.citations) ? a.citations.length : 0;
      const cb = Array.isArray(b.citations) ? b.citations.length : 0;
      if (ca !== cb) return cb - ca;
      return String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || ""));
    });
    const seen = new Set();
    const kept = [];
    for (const it of ordered) {
      const normQ = String(it.question || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (it.is_starred) {
        seen.add(normQ);
        kept.push(it);
        continue;
      }
      if (!seen.has(normQ)) {
        seen.add(normQ);
        kept.push(it);
      }
    }
    const removed = all.length - kept.length;
    if (removed === 0) {
      showToast("未发现重复的历史记录");
      return;
    }
    if (!confirm(`检测到 ${removed} 条同问题重复历史（将保留每组最新记录及所有 ★ 收藏项），确认清理吗？`)) return;
    historyUiState.selectedIds.clear();
    const next = await window.LocalVault.saveHistoryList(kept);
    await window.LocalVault.appendRunLog(`检索历史一键去重：清理 ${removed} 条重复记录，保留 ${next.length} 条`);
    showToast(`✓ 已去重清理 ${removed} 条重复历史，保留 ${next.length} 条`);
    renderHistoryDrawer(next);
  });
  document.getElementById("btn-hist-clear-unstarred").addEventListener("click", async () => {
    const all = await window.LocalVault.listHistory();
    const unstarredCnt = all.filter((x) => !x.is_starred).length;
    if (unstarredCnt === 0) {
      showToast("当前没有未收藏的历史记录可清理");
      return;
    }
    if (!confirm(`确认清理全部 ${unstarredCnt} 条未收藏的历史记录吗？（已标 ★ 收藏的 ${all.length - unstarredCnt} 条将完整保留）`)) return;
    const kept = all.filter((x) => Boolean(x.is_starred));
    historyUiState.selectedIds.clear();
    const next = await window.LocalVault.saveHistoryList(kept);
    await window.LocalVault.appendRunLog(`清理未收藏历史记录：移除 ${unstarredCnt} 条，保留收藏 ${next.length} 条`);
    showToast(`✓ 已清理 ${unstarredCnt} 条未收藏历史，保留 ${next.length} 条收藏`);
    renderHistoryDrawer(next);
  });
  document.getElementById("btn-hist-batch-delete").addEventListener("click", async () => {
    const sel = historyUiState.selectedIds;
    if (!sel.size) return;
    if (!confirm(`确认永久删除选中的 ${sel.size} 条历史记录吗？`)) return;
    const all = await window.LocalVault.listHistory();
    const nextList = all.filter((x) => !sel.has(String(x.id)));
    const removed = all.length - nextList.length;
    historyUiState.selectedIds.clear();
    const saved = await window.LocalVault.saveHistoryList(nextList);
    await window.LocalVault.appendRunLog(`批量删除历史记录：共移除 ${removed} 条`);
    showToast(`已删除 ${removed} 条历史记录`);
    renderHistoryDrawer(saved);
  });
  document.getElementById("btn-hist-batch-export").addEventListener("click", () => {
    const vis = historyUiState.visibleItems || [];
    const sel = historyUiState.selectedIds;
    const picked = sel.size > 0 ? vis.filter((x) => sel.has(String(x.id))) : vis;
    if (!picked.length) return;
    const md = picked
      .map((it, i) => {
        const refs = (it.citations || [])
          .map((c, j) => `- [${c.index || j + 1}] ${c.forum_name || ""} · ${c.thread_title || ""}: ${c.direct_url || c.thread_url || ""}`)
          .join("\n");
        return `## ${i + 1}. ${it.question}\n\n- 检索时间：${it.created_at || ""}\n- 溯源数：${(it.citations || []).length} 篇\n\n${it.ai_answer || ""}\n${refs ? `\n### 溯源链接\n${refs}\n` : ""}`;
      })
      .join("\n\n---\n\n");
    downloadFile(`we-can-find检索历史汇编_${picked.length}条_${Date.now()}.md`, `# 检索历史汇编（共 ${picked.length} 条）\n\n${md}\n`);
    showToast(`已导出 ${picked.length} 条历史记录为 Markdown`);
  });
  document.getElementById("btn-hist-batch-export-pdf")?.addEventListener("click", () => {
    const vis = historyUiState.visibleItems || [];
    const sel = historyUiState.selectedIds;
    const picked = sel.size > 0 ? vis.filter((x) => sel.has(String(x.id))) : vis;
    if (!picked.length) {
      showToast("当前没有可导出的检索历史");
      return;
    }
    if (picked.length > 30 && !confirm(`当前将把 ${picked.length} 条检索历史排版为图片化 PDF（单份最多 100 页），生成可能耗时较长。确定继续吗？`)) {
      return;
    }
    const sections = picked.map((it, i) => {
      const cites = Array.isArray(it.citations) ? it.citations : [];
      const refsMd = cites.length
        ? `\n\n### 溯源链接（${cites.length} 篇）\n` +
          cites
            .map((c, j) => `- [${c.index || j + 1}] ${shortSourceLabel(c.forum_name || "来源")} · ${stripInlineHighlightTags(c.thread_title || "")} ${c.direct_url || c.thread_url || ""}`)
            .join("\n")
        : "";
      return {
        isMain: i === 0,
        badge: `记录 #${i + 1}`,
        time: it.created_at ? String(it.created_at).slice(0, 16) : "",
        heading: it.question || "未命名检索",
        meta: `关联溯源 ${cites.length} 篇`,
        markdown: `${it.ai_answer || ""}${refsMd}`,
      };
    });
    runPdfExport(`we-can-find检索历史汇编_${picked.length}条_${buildPdfDateTag()}.pdf`, {
      title: `检索历史汇编（共 ${picked.length} 条）`,
      subtitle: sel.size > 0 ? "已勾选记录排版归档" : "当前筛选视图全部记录归档",
      badges: [`${picked.length} 条历史`, formatPdfTimestamp()],
      sections,
    });
  });

  // Main Search Submit
  const submitAsk = () => {
    const q = document.getElementById("question-input").value.trim();
    if (!q && !state.mainAttachments.length) return;
    const atts = [...state.mainAttachments];
    state.mainAttachments = [];
    renderAttachmentStrip(state.mainAttachments, "attachment-chips", "btn-attach-label");
    executeSearch({
      question: q,
      liveCollect: document.getElementById("chk-live-collect").checked,
      isFollowup: false,
      attachments: atts,
    });
  };
  document.getElementById("btn-ask").addEventListener("click", submitAsk);
  document.getElementById("question-input").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submitAsk();
  });

  // Non-Overwriting Follow-up Submit
  const submitFollow = () => {
    if (state.qaSearchBusy) return;
    const inp = document.getElementById("followup-input");
    const fq = inp.value.trim();
    if (!fq && !state.followupAttachments.length) return;
    const atts = [...state.followupAttachments];
    state.followupAttachments = [];
    renderAttachmentStrip(state.followupAttachments, "followup-att-chips");
    inp.value = "";
    executeSearch({
      question: fq,
      liveCollect: document.getElementById("chk-followup-recollect").checked,
      isFollowup: true,
      attachments: atts,
    });
  };
  document.getElementById("btn-followup-send").addEventListener("click", submitFollow);
  document.getElementById("followup-input").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      submitFollow();
    }
  });

  // Quick source picker popovers in main follow-up & in-note follow-up
  document.getElementById("btn-followup-source-pop").addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("followup-source-popover").classList.toggle("hidden");
  });
  document.getElementById("btn-nr-source-pop").addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("nr-source-popover").classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#followup-source-popover") && !e.target.closest("#btn-followup-source-pop")) {
      const p = document.getElementById("followup-source-popover");
      if (p) p.classList.add("hidden");
    }
    if (!e.target.closest("#nr-source-popover") && !e.target.closest("#btn-nr-source-pop")) {
      const p = document.getElementById("nr-source-popover");
      if (p) p.classList.add("hidden");
    }
  });

  // Linked Note Workbench Context Bar & Sync-Back Actions (Mode B)
  document.getElementById("btn-ctx-update-note").addEventListener("click", syncWorkbenchBackToLinkedNote);
  document.getElementById("btn-update-linked-note").addEventListener("click", syncWorkbenchBackToLinkedNote);
  document.getElementById("btn-ctx-unlink-note").addEventListener("click", () => {
    clearLinkedNoteContext();
    showToast("已退出笔记关联（当前对话仍保留，可另存为新笔记）");
  });

  // Mode B: Bring opened note (along with any already-generated Mode A turns) into main workbench
  document.getElementById("btn-nr-to-workbench").addEventListener("click", () => {
    if (state.currentOpenNote) {
      const carriedTurns = state.nrFollowupTurns.filter((t) => t && String(t.markdown || "").trim());
      const carriedCites = state.nrWorkingCitations.length ? [...state.nrWorkingCitations] : null;
      loadNoteIntoWorkbench(state.currentOpenNote, carriedTurns, carriedCites);
    }
  });

  // Mode A: In-Note Embedded Follow-Up controls
  const nrFileInp = document.getElementById("nr-followup-file-input");
  document.getElementById("btn-nr-followup-attach").addEventListener("click", () => nrFileInp.click());
  nrFileInp.addEventListener("change", async () => {
    await uploadFilesToTarget(nrFileInp.files, state.nrFollowupAttachments, "nr-followup-att-chips");
    nrFileInp.value = "";
  });
  document.getElementById("nr-followup-input").addEventListener("paste", async (e) => {
    const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
    const fileObjs = items.filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter(Boolean);
    if (fileObjs.length) {
      await uploadFilesToTarget(fileObjs, state.nrFollowupAttachments, "nr-followup-att-chips");
    }
  });
  const submitNrFollowup = () => {
    if (state.nrFollowupBusy) return;
    const inp = document.getElementById("nr-followup-input");
    const q = inp.value.trim();
    if (!q && !state.nrFollowupAttachments.length) return;
    const atts = [...state.nrFollowupAttachments];
    state.nrFollowupAttachments = [];
    renderAttachmentStrip(state.nrFollowupAttachments, "nr-followup-att-chips");
    inp.value = "";
    runNoteReaderFollowup({
      question: q,
      liveCollect: document.getElementById("chk-nr-live-collect").checked,
      attachments: atts,
    });
  };
  document.getElementById("btn-nr-followup-send").addEventListener("click", submitNrFollowup);
  document.getElementById("nr-followup-input").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      submitNrFollowup();
    }
  });

  document.getElementById("btn-nr-append-note").addEventListener("click", async () => {
    const orig = state.currentOpenNote;
    if (!orig) return;
    if (state.nrFollowupBusy) {
      showToast("正在生成追问，请等待本轮完成后再写入");
      return;
    }
    const validTurns = state.nrFollowupTurns.filter((t) => t && String(t.markdown || "").trim());
    if (!validTurns.length) return;
    const appendMd = validTurns
      .map((t) => `### 追问：${t.question}\n\n${t.markdown}`)
      .join("\n\n---\n\n");
    const cleanCites = sanitizeCitationsForStorage(state.nrWorkingCitations);
    const allNotes = await window.LocalVault.loadNotes();
    const idx = allNotes.findIndex((x) => String(x.id) === String(orig.id));
    if (idx < 0) return;
    const nowStr = new Date().toISOString().replace("T", " ").slice(0, 19);
    const updated = {
      ...allNotes[idx],
      content: `${(allNotes[idx].content || "").trim()}\n\n---\n\n${appendMd}`,
      citations: cleanCites,
      updated_at: nowStr,
    };
    allNotes[idx] = updated;
    await window.LocalVault.saveNotes(allNotes);
    await window.LocalVault.writeNoteMarkdown(updated);
    await window.LocalVault.appendRunLog(`笔记内追问追加写入《${updated.title}》（+${validTurns.length} 轮）`);
    showToast(`✓ 已将 ${validTurns.length} 轮追问追加写入本篇笔记`);
    openNoteReader(updated);
    loadNotes();
    refreshGlobalState();
  });

  document.getElementById("btn-nr-save-as-new").addEventListener("click", () => {
    const orig = state.currentOpenNote;
    if (!orig) return;
    if (state.nrFollowupBusy) {
      showToast("正在生成追问，请等待本轮完成后再保存");
      return;
    }
    const validTurns = state.nrFollowupTurns.filter((t) => t && String(t.markdown || "").trim());
    if (!validTurns.length) return;
    const bodyMd = validTurns
      .map((t) => `### 追问：${t.question}\n\n${t.markdown}`)
      .join("\n\n---\n\n");
    const cleanCites = sanitizeCitationsForStorage(state.nrWorkingCitations);
    openQuickSaveNoteModal({
      modalTitle: "将笔记追问另存为新笔记",
      title: `${orig.title.slice(0, 40)} · 追问延展`,
      category: orig.category || state.noteCategories[0] || "检索总结",
      content: bodyMd,
      comment: `延展自笔记《${orig.title}》`,
      citations: cleanCites,
      showContentInput: true,
    });
  });

  document.getElementById("btn-nr-clear-followup").addEventListener("click", () => {
    if (!state.currentOpenNote) return;
    resetNoteReaderFollowupState(state.currentOpenNote);
    renderNoteReaderCitations(state.nrWorkingCitations, state.currentOpenNote.origin || "self");
    const mdContainer = document.getElementById("nr-rendered-md");
    if (mdContainer) bindCiteButtons(mdContainer, state.nrWorkingCitations, "nr-floor-card-", state.currentOpenNote.origin || "self");
    refreshNoteReaderTocUi();
    showToast("已清空本次临时追问");
  });

  // Mode C: Multi-Note Selection & Joint Follow-Up Batch Bar Events
  document.getElementById("chk-notes-select-all").addEventListener("change", (e) => {
    const checked = Boolean(e.target.checked);
    for (const n of state.notesList || []) {
      const sid = String(n.id);
      if (checked) state.selectedNoteIds.add(sid);
      else state.selectedNoteIds.delete(sid);
    }
    loadNotes();
  });
  document.getElementById("btn-notes-clear-sel").addEventListener("click", () => {
    state.selectedNoteIds.clear();
    loadNotes();
  });
  document.getElementById("btn-notes-joint-followup").addEventListener("click", () => {
    const picked = (state.notesList || []).filter((n) => state.selectedNoteIds.has(String(n.id)));
    if (!picked.length) return;
    if (picked.length > 6) {
      showToast("联合追问最多同时选取 6 篇笔记，将为您载入前 6 篇");
    }
    loadMultipleNotesIntoWorkbench(picked);
  });
  document.getElementById("btn-notes-batch-share").addEventListener("click", () => {
    const picked = (state.notesList || []).filter((n) => state.selectedNoteIds.has(String(n.id)));
    if (!picked.length) return;
    shareNotesAsJsonPackage(picked, `we-can-find笔记分享_${picked.length}篇`);
  });
  document.getElementById("btn-notes-batch-delete").addEventListener("click", async () => {
    const sel = state.selectedNoteIds;
    if (!sel.size) return;
    if (!confirm(`确认永久删除选中的 ${sel.size} 篇笔记吗？`)) return;
    if (state.activeLinkedNoteId && sel.has(String(state.activeLinkedNoteId))) {
      clearLinkedNoteContext();
    }
    const allNotes = await window.LocalVault.loadNotes();
    const next = allNotes.filter((n) => !sel.has(String(n.id)));
    const removed = allNotes.length - next.length;
    state.selectedNoteIds.clear();
    await window.LocalVault.saveNotes(next);
    showToast(`已批量删除 ${removed} 篇笔记`);
    loadNotes();
    refreshGlobalState();
  });

  // Export & Save Entire Multi-Turn Thread to Note
  document.getElementById("btn-export-md").addEventListener("click", () => {
    const fullMd = getCombinedConversationMarkdown();
    if (!fullMd) return;
    const firstQ = (state.turns[0] && state.turns[0].question) || "检索对话";
    const refs = state.activeCitations.map((c) => `- [${c.index}] ${c.forum_name} · ${c.floor_label}《${c.thread_title}》: ${c.direct_url || c.thread_url}`);
    downloadFile(`we-can-find检索报告_${Date.now()}.md`, `# ${firstQ}\n\n${fullMd}\n\n---\n${refs.join("\n")}\n`);
  });

  document.getElementById("btn-export-pdf")?.addEventListener("click", () => {
    const turns = (state.turns || []).filter((t) => t && (t.markdown || t.question));
    if (!turns.length) {
      showToast("当前暂无可导出的综合解答内容");
      return;
    }
    const firstQ = String(turns[0].question || "检索对话").trim();
    const cites = Array.isArray(state.activeCitations) ? state.activeCitations : [];
    const sections = turns.map((t, i) => ({
      isMain: i === 0,
      badge: i === 0 ? "主回答" : `追问 #${i}`,
      time: t.time || "",
      heading: i === 0 ? "" : String(t.question || `追问 #${i}`).trim(),
      markdown: String(t.markdown || "").trim(),
    }));
    runPdfExport(`${firstQ.slice(0, 36)}_${buildPdfDateTag()}.pdf`, {
      title: firstQ,
      subtitle: turns.length > 1 ? `综合解答与 ${turns.length - 1} 轮追问完整归档` : "多源检索综合解答报告",
      badges: [`共 ${turns.length} 轮问答`, `溯源 ${cites.length} 篇`, formatPdfTimestamp()],
      sections,
      citations: cites,
    });
  });

  document.getElementById("btn-save-report-note").addEventListener("click", () => {
    const fullMd = getCombinedConversationMarkdown();
    if (!fullMd) return;
    const firstQ = (state.turns[0] && state.turns[0].question) || "检索总结";
    openQuickSaveNoteModal({
      modalTitle: "存入我的笔记",
      title: firstQ.slice(0, 80),
      category: state.noteCategories[0] || "检索总结",
      content: fullMd,
      comment: `共 ${state.turns.length} 轮问答 · 关联 ${state.activeCitations.length} 条原文记录`,
      citations: state.activeCitations,
      showContentInput: false,
    });
  });

  // Save Note Modal
  document.getElementById("btn-close-save-note").addEventListener("click", () => {
    document.getElementById("save-note-modal").classList.add("hidden");
  });
  document.getElementById("btn-cancel-save-note").addEventListener("click", () => {
    document.getElementById("save-note-modal").classList.add("hidden");
  });
  document.getElementById("btn-confirm-save-note").addEventListener("click", confirmSaveNoteModal);

  // Notes Toolbar
  document.getElementById("btn-show-new-note").addEventListener("click", () => {
    openQuickSaveNoteModal({
      modalTitle: "新建笔记",
      title: "",
      category: state.notesFilterCat || state.noteCategories[0] || "检索总结",
      content: "",
      showContentInput: true,
    });
  });

  const importInput = document.getElementById("note-import-file");
  document.getElementById("btn-import-notes").addEventListener("click", () => importInput.click());
  importInput.addEventListener("change", async () => {
    const files = Array.from(importInput.files || []);
    if (!files.length) return;
    const allNotes = await window.LocalVault.loadNotes();
    let nextId = allNotes.reduce((m, x) => Math.max(m, Number(x.id || 0)), 0) + 1;
    const nowStr = new Date().toISOString().replace("T", " ").slice(0, 19);
    let total = 0;
    for (const f of files) {
      try {
        const raw = (await f.text()).trim();
        if (!raw) continue;
        if (raw.startsWith("{") || raw.startsWith("[")) {
          const parsed = JSON.parse(raw);
          const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.notes) ? parsed.notes : [parsed];
          for (const it of arr) {
            if (!it || !it.title || !it.content) continue;
            const n = {
              id: nextId++,
              title: String(it.title).trim(),
              category: String(it.category || "导入分享"),
              content: String(it.content).trim(),
              user_comment: String(it.user_comment || ""),
              source_name: String(it.source_name || "外部导入"),
              source_url: String(it.source_url || ""),
              origin: "imported",
              citations: Array.isArray(it.citations) ? it.citations : [],
              created_at: nowStr,
              updated_at: nowStr,
            };
            allNotes.unshift(n);
            await window.LocalVault.writeNoteMarkdown(n);
            total++;
          }
        } else {
          const lines = raw.split(/\r?\n/);
          let title = f.name.replace(/\.(ebnote\.json|md|txt)$/i, "") || "导入笔记";
          let body = raw;
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].trim().startsWith("#")) {
              title = lines[i].trim().replace(/^#+\s*/, "") || title;
              body = lines.slice(i + 1).join("\n").trim() || raw;
              break;
            }
          }
          const n = {
            id: nextId++,
            title: title.slice(0, 100),
            category: "外部导入笔记",
            content: body,
            user_comment: `自文件 ${f.name} 导入`,
            source_name: "外部导入",
            source_url: "",
            origin: "imported",
            citations: [],
            created_at: nowStr,
            updated_at: nowStr,
          };
          allNotes.unshift(n);
          await window.LocalVault.writeNoteMarkdown(n);
          total++;
        }
      } catch (err) {
        showToast(`导入失败: ${err.message}`, true);
      }
    }
    importInput.value = "";
    if (total > 0) {
      await window.LocalVault.saveNotes(allNotes);
      showToast(`已导入 ${total} 篇分享笔记至本地文件夹`);
      loadNotes();
      refreshGlobalState();
    }
  });

  document.getElementById("btn-share-current-notes").addEventListener("click", () => {
    const label = state.notesFilterCat ? `we-can-find笔记分享_${state.notesFilterCat}` : `we-can-find笔记合集`;
    shareNotesAsJsonPackage(state.notesList, label);
  });

  document.getElementById("btn-export-all-notes").addEventListener("click", () => {
    if (!state.notesList.length) return;
    const md = state.notesList
      .map((n, i) => `## ${i + 1}. [${n.category}] ${n.title}\n\n${n.user_comment ? `> 批注：${n.user_comment}\n\n` : ""}${n.content}\n`)
      .join("\n---\n\n");
    downloadFile(`we-can-find笔记汇编_${Date.now()}.md`, `# 笔记汇编\n\n${md}`);
  });

  document.getElementById("btn-export-all-notes-pdf")?.addEventListener("click", () => {
    const visible = state.notesList || [];
    const sel = state.selectedNoteIds;
    const picked = sel && sel.size > 0 ? visible.filter((n) => sel.has(String(n.id))) : visible;
    if (!picked.length) {
      showToast("当前没有可导出的笔记");
      return;
    }
    if (picked.length > 30 && !confirm(`当前将把 ${picked.length} 篇笔记排版为图片化 PDF（单份最多 100 页），生成可能耗时较长。确定继续吗？`)) {
      return;
    }
    const sections = picked.map((n, i) => {
      const noteCites = Array.isArray(n.citations) ? n.citations : [];
      const commentMd = n.user_comment ? `> **个人批注**：${n.user_comment}\n\n` : "";
      const refsMd = noteCites.length
        ? `\n\n### 关联原帖（${noteCites.length} 篇）\n` +
          noteCites
            .map((c, j) => `- [${c.index || j + 1}] ${shortSourceLabel(c.forum_name || "来源")} · ${stripInlineHighlightTags(c.thread_title || "")} ${c.direct_url || c.thread_url || ""}`)
            .join("\n")
        : "";
      return {
        isMain: i === 0,
        badge: n.category || `笔记 #${i + 1}`,
        time: n.created_at ? String(n.created_at).slice(0, 16) : "",
        heading: `${i + 1}. ${n.title || "未命名笔记"}`,
        meta: noteCites.length ? `关联原帖 ${noteCites.length} 篇` : "",
        markdown: `${commentMd}${n.content || ""}${refsMd}`,
      };
    });
    runPdfExport(`we-can-find笔记汇编_${picked.length}篇_${buildPdfDateTag()}.pdf`, {
      title: `我的笔记汇编（共 ${picked.length} 篇）`,
      subtitle: sel && sel.size > 0 ? "已勾选笔记合集归档" : state.notesFilterCat ? `分类：${state.notesFilterCat}` : "当前列表全部笔记归档",
      badges: [`${picked.length} 篇笔记`, formatPdfTimestamp()],
      sections,
    });
  });

  const notesSearchInp = document.getElementById("notes-search-input");
  notesSearchInp.addEventListener("input", () => {
    clearNotesAiSearch(false);
    clearTimeout(window._tNote);
    window._tNote = setTimeout(loadNotes, 220);
  });
  notesSearchInp.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && notesSearchInp.value.trim()) {
      e.preventDefault();
      runNotesListAiSearch(notesSearchInp.value.trim());
    }
  });
  const btnNotesAi = document.getElementById("btn-notes-ai-search");
  if (btnNotesAi) {
    btnNotesAi.addEventListener("click", () => runNotesListAiSearch());
  }

  // Note Reader Modal Controls (with unsaved Mode A follow-up guard, TOC & compact More menu)
  const readerModal = document.getElementById("note-reader-modal");
  const readerDialog = document.getElementById("note-reader-dialog");
  const fullBtn = document.getElementById("btn-nr-fullscreen");
  const moreBtn = document.getElementById("btn-nr-more-toggle");
  const moreMenu = document.getElementById("nr-more-menu");
  const closeNrMoreMenu = () => {
    if (moreMenu) moreMenu.classList.add("hidden");
    if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
  };

  if (moreBtn && moreMenu) {
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = moreMenu.classList.contains("hidden");
      moreMenu.classList.toggle("hidden", !willOpen);
      moreBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#nr-more-menu") && !e.target.closest("#btn-nr-more-toggle")) {
        closeNrMoreMenu();
      }
    });
  }

  const btnNrInlineToc = document.getElementById("btn-nr-inline-toc");
  if (btnNrInlineToc) btnNrInlineToc.addEventListener("click", () => toggleNoteInlineToc());
  const btnNrTocOpen = document.getElementById("btn-nr-toc-open");
  if (btnNrTocOpen) btnNrTocOpen.addEventListener("click", openNoteTocModal);
  const btnCloseNrToc = document.getElementById("btn-close-nr-toc");
  if (btnCloseNrToc) {
    btnCloseNrToc.addEventListener("click", () => {
      const m = document.getElementById("nr-toc-modal");
      if (m) m.classList.add("hidden");
    });
  }
  const nrTocModalMask = document.getElementById("nr-toc-modal");
  if (nrTocModalMask) {
    nrTocModalMask.addEventListener("click", (e) => {
      if (e.target === nrTocModalMask) nrTocModalMask.classList.add("hidden");
    });
  }
  document.getElementById("btn-nr-loc-open")?.addEventListener("click", openNoteTocModal);
  const nrViewBodyEl = document.getElementById("nr-view-body");
  if (nrViewBodyEl) {
    let nrProgRaf = false;
    nrViewBodyEl.addEventListener(
      "scroll",
      () => {
        if (nrProgRaf) return;
        nrProgRaf = true;
        requestAnimationFrame(() => {
          nrProgRaf = false;
          updateNoteReadingProgress();
        });
      },
      { passive: true }
    );
  }

  const tryCloseNoteReader = () => {
    closeNrMoreMenu();
    const hasUnsaved = state.nrFollowupTurns.some((t) => t && String(t.markdown || "").trim());
    if (state.nrFollowupBusy || hasUnsaved) {
      const ok = confirm(
        state.nrFollowupBusy
          ? "当前正在生成追问，确定中止并关闭笔记窗口吗？"
          : "当前还有未写入笔记的临时追问，确定关闭并放弃吗？（可先点「追加写入本篇笔记」或「带入工作台追问」）"
      );
      if (!ok) return;
    }
    abortNrFollowupStream();
    resetNoteTocState();
    hideCiteQuickPop();
    readerModal.classList.add("hidden");
    readerDialog.classList.remove("fullscreen");
    fullBtn.textContent = "⛶ 全屏展开";
  };
  window.__WCF_TRY_CLOSE_NOTE_READER__ = tryCloseNoteReader;

  document.getElementById("btn-nr-close").addEventListener("click", tryCloseNoteReader);
  readerModal.addEventListener("click", (e) => {
    if (e.target === readerModal) tryCloseNoteReader();
  });
  fullBtn.addEventListener("click", () => {
    closeNrMoreMenu();
    const isFull = readerDialog.classList.toggle("fullscreen");
    fullBtn.textContent = isFull ? "⛶ 还原窗口" : "⛶ 全屏展开";
  });

  document.getElementById("btn-nr-edit-toggle").addEventListener("click", () => {
    closeNrMoreMenu();
    const n = state.currentOpenNote;
    if (!n) return;
    const editBody = document.getElementById("nr-edit-body");
    const viewBody = document.getElementById("nr-view-body");
    if (editBody.classList.contains("hidden")) {
      document.getElementById("nr-edit-title").value = n.title || "";
      document.getElementById("nr-edit-category").value = n.category || "";
      document.getElementById("nr-edit-comment").value = n.user_comment || "";
      document.getElementById("nr-edit-url").value = n.source_url || "";
      document.getElementById("nr-edit-content").value = n.content || "";
      viewBody.classList.add("hidden");
      editBody.classList.remove("hidden");
      updateNoteReadingProgress();
    } else {
      editBody.classList.add("hidden");
      viewBody.classList.remove("hidden");
      updateNoteReadingProgress();
    }
  });

  document.getElementById("btn-nr-cancel-edit").addEventListener("click", () => {
    document.getElementById("nr-edit-body").classList.add("hidden");
    document.getElementById("nr-view-body").classList.remove("hidden");
    updateNoteReadingProgress();
  });

  document.getElementById("btn-nr-save-edit").addEventListener("click", async () => {
    const n = state.currentOpenNote;
    if (!n) return;
    const allNotes = await window.LocalVault.loadNotes();
    const target = allNotes.find((x) => String(x.id) === String(n.id));
    if (!target) return;
    target.title = document.getElementById("nr-edit-title").value.trim() || target.title;
    target.category = document.getElementById("nr-edit-category").value.trim() || "未分类";
    target.user_comment = document.getElementById("nr-edit-comment").value.trim();
    target.source_url = document.getElementById("nr-edit-url").value.trim();
    target.content = document.getElementById("nr-edit-content").value.trim();
    target.updated_at = new Date().toISOString().replace("T", " ").slice(0, 19);
    await window.LocalVault.saveNotes(allNotes);
    await window.LocalVault.writeNoteMarkdown(target);
    if (String(state.activeLinkedNoteId || "") === String(target.id)) {
      state.activeLinkedNoteTitle = target.title;
      updateLinkedNoteContextBarUi();
    }
    showToast("笔记已保存至本地");
    openNoteReader(target);
    loadNotes();
    refreshGlobalState();
  });

  document.getElementById("btn-nr-share-json").addEventListener("click", () => {
    closeNrMoreMenu();
    if (state.currentOpenNote) shareNotesAsJsonPackage([state.currentOpenNote], state.currentOpenNote.title.slice(0, 30));
  });

  document.getElementById("btn-nr-export-md").addEventListener("click", () => {
    closeNrMoreMenu();
    const n = state.currentOpenNote;
    if (!n) return;
    const allCites =
      Array.isArray(state.nrWorkingCitations) && state.nrWorkingCitations.length
        ? state.nrWorkingCitations
        : Array.isArray(n.citations)
        ? n.citations
        : [];
    const extraFollowups = (state.nrFollowupTurns || [])
      .filter((t) => t && (t.question || t.markdown))
      .map((t, idx) => `\n\n---\n\n### 追问 #${idx + 1}：${t.question || ""}\n\n${t.markdown || ""}`)
      .join("");
    const refs = allCites.map((c, i) => `- [${c.index || i + 1}] ${c.forum_name} · ${c.floor_label}: ${c.direct_url || c.thread_url}`);
    const titleSafe = String(n.title || "笔记");
    const md = `# ${titleSafe}\n\n- 分类：${n.category || "未分类"}\n${n.user_comment ? `- 批注：${n.user_comment}\n` : ""}\n---\n\n${n.content || ""}${extraFollowups}\n${refs.length ? `\n---\n## 关联原文链接\n\n${refs.join("\n")}\n` : ""}`;
    downloadFile(`${titleSafe.slice(0, 30)}.md`, md);
  });

  document.getElementById("btn-nr-export-pdf")?.addEventListener("click", () => {
    closeNrMoreMenu();
    const n = state.currentOpenNote;
    if (!n) return;
    const savedTurns = parseTurnsFromMarkdown(n.title || "未命名笔记", n.content || "", n.created_at || "");
    const liveFollowups = (state.nrFollowupTurns || []).map((t) => ({
      question: t.question || "继续追问",
      markdown: t.markdown || "",
      time: t.time || "",
    }));
    const allTurns = [...savedTurns, ...liveFollowups];
    const cites =
      Array.isArray(state.nrWorkingCitations) && state.nrWorkingCitations.length
        ? state.nrWorkingCitations
        : Array.isArray(n.citations)
        ? n.citations
        : [];
    const sections =
      allTurns.length > 1
        ? allTurns.map((t, i) => ({
            isMain: i === 0,
            badge: i === 0 ? "主回答" : `追问 #${i}`,
            time: t.time || "",
            heading: i === 0 ? "" : String(t.question || `追问 #${i}`).trim(),
            markdown: String(t.markdown || "").trim(),
          }))
        : [{ markdown: String(n.content || "").trim() }];
    const badges = [
      n.category || "笔记",
      allTurns.length > 1 ? `共 ${allTurns.length} 轮问答` : "",
      cites.length ? `关联原帖 ${cites.length} 篇` : "",
      n.created_at ? String(n.created_at).slice(0, 16) : formatPdfTimestamp(),
    ].filter(Boolean);
    runPdfExport(`${String(n.title || "笔记").slice(0, 36)}_${buildPdfDateTag()}.pdf`, {
      title: n.title || "未命名笔记",
      subtitle: n.source_name ? `来源：${n.source_name}` : "",
      badges,
      comment: n.user_comment || "",
      sections,
      citations: cites,
    });
  });

  document.getElementById("btn-nr-delete").addEventListener("click", async () => {
    closeNrMoreMenu();
    const n = state.currentOpenNote;
    if (!n || !confirm("确认删除这篇笔记吗？")) return;
    abortNrFollowupStream();
    resetNoteTocState();
    const allNotes = await window.LocalVault.loadNotes();
    const next = allNotes.filter((x) => String(x.id) !== String(n.id));
    await window.LocalVault.saveNotes(next);
    state.selectedNoteIds.delete(String(n.id));
    if (String(state.activeLinkedNoteId || "") === String(n.id)) {
      clearLinkedNoteContext();
    }
    readerModal.classList.add("hidden");
    showToast("笔记已删除");
    loadNotes();
    refreshGlobalState();
  });

  // Sources & Forms (Stored in visitor's encrypted LocalVault)
  document.getElementById("btn-show-add-forum").addEventListener("click", () => openForumForm(null));
  document.getElementById("btn-cancel-forum").addEventListener("click", () => {
    document.getElementById("forum-form-card").classList.add("hidden");
  });
  document.getElementById("f-source-type").addEventListener("change", syncForumFormType);
  document.getElementById("btn-save-forum").addEventListener("click", async () => {
    const editId = document.getElementById("forum-edit-id").value;
    const srcType = document.getElementById("f-source-type").value;
    let baseUrl = document.getElementById("f-base-url").value.trim();
    if (baseUrl && !baseUrl.startsWith("http://") && !baseUrl.startsWith("https://") && !baseUrl.startsWith("mcp://")) {
      baseUrl = "https://" + baseUrl;
    }
    const effectiveType = baseUrl.toLowerCase().includes("notebooklm.google.com") ? "notebooklm" : srcType;
    let cfgStr = document.getElementById("f-config-json").value.trim() || "{}";
    if (effectiveType === "notebooklm") {
      let cfgObj = {};
      try { cfgObj = JSON.parse(cfgStr); } catch (_e) { cfgObj = {}; }
      const nlmChk = document.getElementById("f-nlm-allow-local");
      cfgObj.allow_local_mcp = Boolean(nlmChk && nlmChk.checked);
      const nbMatch = baseUrl.match(/notebooklm\.google\.com\/notebook\/([a-zA-Z0-9_-]+)/i);
      if (nbMatch) cfgObj.notebook_id = nbMatch[1];
      cfgStr = JSON.stringify(cfgObj);
    }
    const existingItem = editId ? state.forums.find((x) => String(x.id) === String(editId)) : null;
    const lowUrl = baseUrl.toLowerCase();
    const needsAuthPlatform =
      effectiveType === "notebooklm" ||
      lowUrl.includes("zhihu.com") ||
      lowUrl.includes("xiaohongshu.com") ||
      lowUrl.includes("douyin.com") ||
      lowUrl.includes("weibo.com") ||
      lowUrl.includes("x.com") ||
      lowUrl.includes("twitter.com");
    const payload = {
      name: document.getElementById("f-name").value.trim(),
      source_type: effectiveType,
      base_url: baseUrl,
      lang: document.getElementById("f-lang").value,
      max_results: Math.max(1, parseInt(document.getElementById("f-max-results").value || "5", 10) || 5),
      search_url_template: document.getElementById("f-search-tpl").value.trim(),
      config_json: cfgStr,
      notes: document.getElementById("f-notes").value.trim(),
      requires_login: existingItem ? existingItem.requires_login : (needsAuthPlatform ? 1 : 0),
      enabled: existingItem ? existingItem.enabled : 1,
    };
    if (!payload.name || (srcType !== "mcp_stdio" && !payload.base_url)) {
      showToast("请填写完整名称和网址", true);
      return;
    }
    if (editId) {
      const idx = state.forums.findIndex((x) => String(x.id) === String(editId));
      if (idx >= 0) {
        state.forums[idx] = { ...state.forums[idx], ...payload };
      }
    } else {
      const nextId = state.forums.reduce((m, x) => Math.max(m, Number(x.id || 0)), 0) + 1;
      state.forums.push({ id: nextId, ...payload });
      state.selectedForumIds.add(nextId);
    }
    await persistAccountConfig();
    document.getElementById("forum-form-card").classList.add("hidden");
    showToast("数据源配置已加密存入本地");
    loadForums();
    refreshGlobalState();
  });

  // Hero guide quick link to Data Sources & Login-Wait Bar controls
  const heroGoSources = document.getElementById("btn-hero-goto-sources");
  if (heroGoSources) {
    heroGoSources.addEventListener("click", () => switchTab("forums"));
  }
  const slwConfirm = document.getElementById("btn-slw-confirm");
  if (slwConfirm) {
    slwConfirm.addEventListener("click", async () => {
      if (!state.pendingLoginSource) return;
      const { id, pKey, name } = state.pendingLoginSource;
      slwConfirm.disabled = true;
      try {
        await confirmAndSavePlatformLogin(id, pKey, name);
      } finally {
        slwConfirm.disabled = false;
      }
    });
  }
  const slwDismiss = document.getElementById("btn-slw-dismiss");
  if (slwDismiss) {
    slwDismiss.addEventListener("click", () => {
      state.pendingLoginSource = null;
      document.getElementById("source-login-wait-bar").classList.add("hidden");
      loadForums();
    });
  }

  // Companion Extension recheck button
  const recheckBtn = document.getElementById("btn-recheck-companion");
  if (recheckBtn) {
    recheckBtn.addEventListener("click", async () => {
      const st = await window.CompanionBridge.detect(1500);
      state.companionInstalled = st.installed;
      state.companionVersion = st.version;
      updateCompanionBannerUi();
      showToast(st.installed ? `✓ 检测到浏览器伴侣 v${st.version}` : "暂未检测到伴侣扩展，请确认已启用并刷新页面");
    });
  }

  // Manual Cookie Paste Modal
  document.getElementById("btn-close-cookie-modal").addEventListener("click", () => {
    document.getElementById("cookie-paste-modal").classList.add("hidden");
  });
  document.getElementById("btn-cp-cancel").addEventListener("click", () => {
    document.getElementById("cookie-paste-modal").classList.add("hidden");
  });
  document.getElementById("btn-cp-save").addEventListener("click", async () => {
    const pKey = document.getElementById("cp-platform-key").value;
    const rawCookie = document.getElementById("cp-cookie-input").value.trim();
    if (!rawCookie) {
      showToast("请先粘贴 Cookie 字符串", true);
      return;
    }
    const cnt = rawCookie.split(";").filter((x) => x.includes("=")).length;
    state.authSessions = await window.LocalVault.setPlatformCookie(pKey, {
      cookieHeader: rawCookie,
      cookiesCount: cnt || 1,
      method: "manual_paste",
    });
    document.getElementById("cookie-paste-modal").classList.add("hidden");
    showToast(`✓ 已使用二次密码 AES-256 加密保存至本地 (${cnt || 1} 条凭证)`);
    loadForums();
  });
  document.getElementById("btn-cp-clear").addEventListener("click", async () => {
    const pKey = document.getElementById("cp-platform-key").value;
    state.authSessions = await window.LocalVault.clearPlatformCookie(pKey);
    document.getElementById("cookie-paste-modal").classList.add("hidden");
    showToast("已清除该平台本地登录态");
    loadForums();
  });

  document.getElementById("btn-close-nlm-modal").addEventListener("click", () => {
    document.getElementById("nlm-modal").classList.add("hidden");
  });

  document.getElementById("btn-collect-url").addEventListener("click", async () => {
    const u = document.getElementById("direct-url-input").value.trim();
    if (!u) return;
    const btn = document.getElementById("btn-collect-url");
    btn.disabled = true;
    try {
      const r = await apiFetch("/api/collect-url", {
        method: "POST",
        body: JSON.stringify({
          url: u,
          forum_name: document.getElementById("direct-forum-name").value.trim(),
          stateless: true,
          user_cookies: buildUserCookiesPayload(),
        }),
      });
      const fullThread = r.thread || {
        forum_name: document.getElementById("direct-forum-name").value.trim() || "单帖摘录",
        title: r.title || u,
        url: u,
        replies: [{ floor_label: "正文", content: `已提取 ${r.replies_count || 1} 条记录` }],
      };
      await window.LocalVault.upsertThreads([fullThread]);
      await window.LocalVault.appendRunLog(`手动摘录单帖入库：《${fullThread.title}》(${r.replies_count || 1} 条楼层/评论)`);
      document.getElementById("direct-url-input").value = "";
      showToast(`已完整收录《${r.title}》(${r.replies_count} 条记录) 至您的本地存档`);
      loadLibrary();
      refreshGlobalState();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById("btn-toggle-url-collect")?.addEventListener("click", () => {
    const box = document.getElementById("lib-url-collect-box");
    const btn = document.getElementById("btn-toggle-url-collect");
    if (!box) return;
    const willOpen = box.classList.contains("hidden");
    box.classList.toggle("hidden", !willOpen);
    if (btn) btn.textContent = willOpen ? "收起链接入库" : "+ 粘贴链接入库";
    if (willOpen) {
      const inp = document.getElementById("direct-url-input");
      if (inp && typeof inp.focus === "function") inp.focus();
    }
  });
  document.getElementById("btn-lib-dedup")?.addEventListener("click", dedupSavedThreads);
  document.getElementById("btn-lib-ai-search")?.addEventListener("click", () => runLibraryAiSearch());
  document.getElementById("lib-sort-select")?.addEventListener("change", (e) => {
    libraryBatchState.sortBy = e.target.value || "newest";
    loadLibrary();
  });
  document.getElementById("btn-lib-load-more")?.addEventListener("click", () => {
    libraryBatchState.shownCount += libraryBatchState.pageSize;
    loadLibrary({ keepPage: true });
  });

  document.getElementById("chk-starred-only").addEventListener("change", () => loadLibrary());
  const libSearchInput = document.getElementById("library-search-input");
  libSearchInput.addEventListener("input", () => {
    if (libraryAiState.matches.length || libraryAiState.note) clearLibraryAiSearch(false);
    clearTimeout(window._tLib);
    window._tLib = setTimeout(() => loadLibrary(), 220);
  });
  libSearchInput.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      clearTimeout(window._tLib);
      loadLibrary();
    }
  });

  // Saved Threads Batch Management Event Bindings
  document.getElementById("chk-lib-select-all").addEventListener("change", (e) => {
    const checked = Boolean(e.target.checked);
    for (const t of libraryBatchState.visibleThreads || []) {
      const sid = String(t.id);
      if (checked) libraryBatchState.selectedIds.add(sid);
      else libraryBatchState.selectedIds.delete(sid);
    }
    loadLibrary({ keepPage: true });
  });

  document.getElementById("btn-lib-invert-sel").addEventListener("click", () => {
    for (const t of libraryBatchState.visibleThreads || []) {
      const sid = String(t.id);
      if (libraryBatchState.selectedIds.has(sid)) libraryBatchState.selectedIds.delete(sid);
      else libraryBatchState.selectedIds.add(sid);
    }
    loadLibrary({ keepPage: true });
  });

  document.getElementById("btn-lib-clear-sel").addEventListener("click", () => {
    libraryBatchState.selectedIds.clear();
    loadLibrary({ keepPage: true });
  });

  document.getElementById("btn-lib-batch-to-qa")?.addEventListener("click", () => {
    const visible = libraryBatchState.visibleThreads || [];
    const sel = libraryBatchState.selectedIds;
    const picked = visible.filter((t) => sel.has(String(t.id)));
    if (!picked.length) return;
    loadThreadsIntoWorkbench(picked);
  });

  // Modal H: Saved Thread Reader bindings
  document.getElementById("btn-tr-more-toggle")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = document.getElementById("tr-more-menu");
    const btn = document.getElementById("btn-tr-more-toggle");
    if (!menu) return;
    const willOpen = menu.classList.contains("hidden");
    menu.classList.toggle("hidden", !willOpen);
    if (btn && btn.setAttribute) btn.setAttribute("aria-expanded", willOpen ? "true" : "false");
  });
  document.addEventListener("click", (e) => {
    const menu = document.getElementById("tr-more-menu");
    if (!menu || menu.classList.contains("hidden")) return;
    const anchor = document.getElementById("btn-tr-more-toggle")?.parentElement;
    if (anchor && anchor.contains && anchor.contains(e.target)) return;
    closeTrMoreMenu();
  });
  document.getElementById("btn-tr-close")?.addEventListener("click", () => {
    closeTrMoreMenu();
    document.getElementById("thread-reader-modal")?.classList.add("hidden");
  });
  document.getElementById("thread-reader-modal")?.addEventListener("click", (e) => {
    if (e.target && e.target.id === "thread-reader-modal") {
      closeTrMoreMenu();
      e.target.classList.add("hidden");
    }
  });
  document.getElementById("tr-floor-search")?.addEventListener("input", (e) => {
    threadReaderState.query = e.target.value || "";
    renderThreadReaderFloors();
  });
  document.getElementById("btn-tr-open-url")?.addEventListener("click", () => {
    closeTrMoreMenu();
    if (threadReaderState.thread && threadReaderState.thread.url) {
      openSourceUrl(threadReaderState.thread.url);
    }
  });
  document.getElementById("btn-tr-to-qa")?.addEventListener("click", () => {
    closeTrMoreMenu();
    if (threadReaderState.thread) loadThreadsIntoWorkbench([threadReaderState.thread]);
  });
  document.getElementById("btn-tr-star")?.addEventListener("click", () => {
    toggleThreadReaderStar();
  });
  document.getElementById("btn-tr-export-md")?.addEventListener("click", () => {
    closeTrMoreMenu();
    const th = threadReaderState.thread;
    if (!th) return;
    const cleanTitle = stripInlineHighlightTags(th.title || "已存原帖").trim() || "已存原帖";
    const bodyMd = buildThreadRepliesMarkdown(th);
    const md = `# ${cleanTitle}\n\n- 来源：${th.forum_name || "未分类来源"}\n${th.author ? `- 作者：@${stripInlineHighlightTags(th.author).trim()}\n` : ""}${th.url ? `- 原文链接：${th.url}\n` : ""}${th.collected_at ? `- 收录时间：${th.collected_at}\n` : ""}\n---\n\n${bodyMd}\n`;
    downloadFile(`${cleanTitle.slice(0, 36)}.md`, md);
    showToast("已导出该原帖为 Markdown");
  });
  document.getElementById("btn-tr-export-pdf")?.addEventListener("click", () => {
    closeTrMoreMenu();
    const th = threadReaderState.thread;
    if (!th) return;
    const cleanTitle = stripInlineHighlightTags(th.title || "已存原帖").trim() || "已存原帖";
    const srcLbl = shortSourceLabel(th.forum_name || "未分类来源");
    const cleanAuthor = stripInlineHighlightTags(th.author || "").trim();
    const repCnt = Array.isArray(th.replies) ? th.replies.length : 0;
    const bodyMd = buildThreadRepliesMarkdown(th);
    const metaParts = [th.forum_name || srcLbl, cleanAuthor ? `@${cleanAuthor}` : "", th.url || ""].filter(Boolean);
    runPdfExport(`${cleanTitle.slice(0, 36)}_${buildPdfDateTag()}.pdf`, {
      title: cleanTitle,
      subtitle: metaParts.join(" · "),
      badges: [srcLbl, repCnt ? `${repCnt} 条楼层/评论` : "原帖正文", th.collected_at ? String(th.collected_at).slice(0, 16) : formatPdfTimestamp()].filter(Boolean),
      sections: [{ markdown: bodyMd }],
    });
  });
  document.getElementById("btn-tr-save-note")?.addEventListener("click", () => {
    closeTrMoreMenu();
    const th = threadReaderState.thread;
    if (!th) return;
    const bodyMd = (th.replies || [])
      .map((r) => `### ${r.floor_label || "正文"}${r.author ? " @" + r.author : ""}\n\n${r.content || ""}`)
      .join("\n\n");
    openQuickSaveNoteModal({
      modalTitle: "原帖存入我的笔记",
      title: th.title || "已存原帖摘录",
      category: state.noteCategories[0] || shortSourceLabel(th.forum_name || "原文摘录"),
      content: bodyMd || th.question_content || th.title,
      comment: `来源：${th.forum_name || "已存原帖"}`,
      source_name: th.forum_name || "",
      source_url: th.url || "",
      citations: [
        {
          index: 1,
          forum_name: th.forum_name || "",
          thread_title: th.title || "",
          thread_url: th.url || "",
          direct_url: th.url || "",
          floor_label: `共 ${(th.replies || []).length} 条记录`,
          reply_author: th.author || "",
          reply_content: bodyMd.slice(0, 1200),
        },
      ],
      showContentInput: true,
    });
  });

  const batchSetStar = async (starVal) => {
    const sel = libraryBatchState.selectedIds;
    if (!sel.size) return;
    const cur = await window.LocalVault.loadThreads();
    let changed = 0;
    for (const t of cur) {
      if (sel.has(String(t.id))) {
        t.is_starred = starVal;
        changed++;
      }
    }
    await window.LocalVault.saveThreads(cur);
    showToast(starVal ? `★ 已批量收藏 ${changed} 篇原帖` : `☆ 已取消收藏 ${changed} 篇原帖`);
    loadLibrary();
  };
  document.getElementById("btn-lib-batch-star").addEventListener("click", () => batchSetStar(1));
  document.getElementById("btn-lib-batch-unstar").addEventListener("click", () => batchSetStar(0));

  document.getElementById("btn-lib-batch-delete").addEventListener("click", async () => {
    const sel = libraryBatchState.selectedIds;
    if (!sel.size) return;
    if (!confirm(`确认永久删除选中的 ${sel.size} 篇已存原帖吗？`)) return;
    const cur = await window.LocalVault.loadThreads();
    const next = cur.filter((t) => !sel.has(String(t.id)));
    const removed = cur.length - next.length;
    libraryBatchState.selectedIds.clear();
    await window.LocalVault.saveThreads(next);
    await window.LocalVault.appendRunLog(`批量删除已存原帖：共移除 ${removed} 篇`);
    showToast(`已批量删除 ${removed} 篇原帖`);
    loadLibrary();
    refreshGlobalState();
  });

  document.getElementById("btn-lib-clear-unstarred").addEventListener("click", async () => {
    const cur = await window.LocalVault.loadThreads();
    const unstarredCnt = cur.filter((t) => !t.is_starred).length;
    if (unstarredCnt === 0) {
      showToast("当前没有未收藏的原帖可清理");
      return;
    }
    if (!confirm(`确认清理所有 ${unstarredCnt} 篇未加星标的原帖吗？（已点 ★ 收藏的 ${cur.length - unstarredCnt} 篇将完整保留）`)) return;
    const kept = cur.filter((t) => Boolean(t.is_starred));
    libraryBatchState.selectedIds.clear();
    await window.LocalVault.saveThreads(kept);
    await window.LocalVault.appendRunLog(`一键清理未收藏原帖：移除 ${unstarredCnt} 篇，保留星标 ${kept.length} 篇`);
    showToast(`已清理 ${unstarredCnt} 篇未收藏原帖，保留 ${kept.length} 篇星标`);
    loadLibrary();
    refreshGlobalState();
  });

  document.getElementById("btn-lib-batch-export").addEventListener("click", () => {
    const visible = libraryBatchState.visibleThreads || [];
    const sel = libraryBatchState.selectedIds;
    const picked = sel.size > 0 ? visible.filter((t) => sel.has(String(t.id))) : visible;
    if (!picked.length) return;
    const md = picked
      .map((t, i) => {
        const reps = (t.replies || [])
          .map((r) => `### ${r.floor_label || "内容"}${r.author ? " @" + r.author : ""}${r.votes ? " (" + r.votes + ")" : ""}\n\n${r.content || ""}`)
          .join("\n\n");
        return `## ${i + 1}. [${t.forum_name || "来源"}] ${t.title}\n\n- 链接：${t.url || ""}\n- 收录时间：${t.collected_at || ""}\n\n${reps}`;
      })
      .join("\n\n---\n\n");
    downloadFile(`we-can-find原帖导出_${picked.length}篇_${Date.now()}.md`, `# 已存原帖汇编（共 ${picked.length} 篇）\n\n${md}\n`);
    showToast(`已导出 ${picked.length} 篇原帖为 Markdown`);
  });

  document.getElementById("btn-lib-batch-export-pdf")?.addEventListener("click", () => {
    const visible = libraryBatchState.visibleThreads || [];
    const sel = libraryBatchState.selectedIds;
    const picked = sel.size > 0 ? visible.filter((t) => sel.has(String(t.id))) : visible;
    if (!picked.length) {
      showToast("当前没有可导出的已存原帖");
      return;
    }
    if (picked.length > 30 && !confirm(`当前将把 ${picked.length} 篇原帖排版为图片化 PDF（单份最多 100 页），生成可能耗时较长。建议勾选重点帖子分批导出，确定继续吗？`)) {
      return;
    }
    const sections = picked.map((t, i) => {
      const cleanTitle = stripInlineHighlightTags(t.title || "未命名原帖").trim() || "未命名原帖";
      const srcLbl = shortSourceLabel(t.forum_name || "未分类来源");
      const repCnt = Array.isArray(t.replies) ? t.replies.length : 0;
      return {
        isMain: i === 0,
        badge: srcLbl,
        time: t.collected_at ? String(t.collected_at).slice(0, 16) : "",
        heading: `${i + 1}. ${cleanTitle}`,
        meta: [t.forum_name || "", repCnt ? `${repCnt} 条记录` : "", t.url || ""].filter(Boolean).join(" · "),
        markdown: buildThreadRepliesMarkdown(t),
      };
    });
    runPdfExport(`we-can-find原帖导出_${picked.length}篇_${buildPdfDateTag()}.pdf`, {
      title: `已存原帖汇编（共 ${picked.length} 篇）`,
      subtitle: sel.size > 0 ? "已勾选原帖排版归档" : libraryBatchState.sourceFilter ? `来源筛选：${libraryBatchState.sourceFilter}` : "当前筛选视图全部原帖归档",
      badges: [`${picked.length} 篇原帖`, formatPdfTimestamp()],
      sections,
    });
  });

  document.getElementById("btn-lib-batch-to-note").addEventListener("click", () => {
    const visible = libraryBatchState.visibleThreads || [];
    const sel = libraryBatchState.selectedIds;
    const picked = visible.filter((t) => sel.has(String(t.id)));
    if (!picked.length) return;
    const citations = picked.map((t, i) => {
      const firstRep = (t.replies && t.replies[0]) || {};
      return {
        index: i + 1,
        forum_name: t.forum_name || "",
        thread_title: t.title || "",
        thread_url: t.url || "",
        direct_url: t.url || "",
        floor_label: firstRep.floor_label || `共 ${(t.replies || []).length} 条记录`,
        reply_author: t.author || firstRep.author || "",
        reply_content: (t.replies || []).map((r) => r.content || "").join("\n").slice(0, 1200),
      };
    });
    const contentMd = picked
      .map((t, i) => {
        const reps = (t.replies || [])
          .slice(0, 3)
          .map((r) => `> **${r.floor_label || "摘录"}**${r.author ? " @" + r.author : ""}：${(r.content || "").slice(0, 500)}`)
          .join("\n>\n");
        return `### ${i + 1}. ${t.title} [${i + 1}]\n- 来源：${t.forum_name || ""}\n\n${reps}`;
      })
      .join("\n\n");
    openQuickSaveNoteModal({
      modalTitle: `合并 ${picked.length} 篇原帖存入我的笔记`,
      title: picked.length === 1 ? picked[0].title : `${picked[0].title.slice(0, 26)} 等 ${picked.length} 篇合集`,
      category: state.noteCategories[0] || "原帖合集",
      content: contentMd,
      comment: `由「已存原帖」批量合并 ${picked.length} 篇生成`,
      citations,
      showContentInput: true,
    });
  });

  // Multi-Model Registry Settings Modal (100% Stored Encrypted in LocalVault!)
  document.getElementById("btn-open-settings").addEventListener("click", async () => {
    document.getElementById("model-editor-box").classList.add("hidden");
    document.getElementById("settings-modal").classList.remove("hidden");
    document.getElementById("s-collab-mode").checked = Boolean(state.collabMode);
    renderModelsRegistryList();
  });

  document.getElementById("btn-close-settings").addEventListener("click", () => {
    document.getElementById("settings-modal").classList.add("hidden");
  });

  document.getElementById("btn-show-add-model").addEventListener("click", () => openModelEditor(null));
  document.getElementById("btn-toggle-registry-list").addEventListener("click", () => {
    registryListCollapsed = !registryListCollapsed;
    renderModelsRegistryList();
  });
  document.getElementById("btn-me-cancel").addEventListener("click", () => {
    resetUpstreamPicker();
    document.getElementById("model-editor-box").classList.add("hidden");
  });
  document.getElementById("me-provider").addEventListener("change", syncMeProviderVisibility);

  // Upstream Model List Fetcher & Collapsible Picker Controls
  document.getElementById("btn-me-fetch-models").addEventListener("click", async () => {
    const btn = document.getElementById("btn-me-fetch-models");
    const msgEl = document.getElementById("me-test-msg");
    const provider = document.getElementById("me-provider").value;
    const base_url = document.getElementById("me-base-url").value.trim();
    const api_key = document.getElementById("me-api-key").value.trim();
    if (provider !== "ollama" && !api_key) {
      showToast("请先填写 API Key 再拉取模型列表", true);
      return;
    }
    btn.disabled = true;
    btn.textContent = "拉取中...";
    msgEl.classList.add("hidden");
    try {
      const r = await apiFetch("/api/settings/fetch-models", {
        method: "POST",
        body: JSON.stringify({ provider, base_url, api_key }),
      });
      if (!r.ok || !Array.isArray(r.models) || r.models.length === 0) {
        msgEl.textContent = `✕ 拉取失败：${r.error || "未获取到模型列表"}`;
        msgEl.classList.remove("hidden");
        return;
      }
      const curModel = document.getElementById("me-model").value.trim();
      const nextSelected = new Set();
      if (curModel && r.models.some((m) => m.id === curModel)) {
        nextSelected.add(curModel);
      } else {
        // Default: select 1 model automatically
        nextSelected.add(r.models[0].id);
        document.getElementById("me-model").value = r.models[0].id;
      }
      upstreamPickerState = {
        models: r.models,
        selected: nextSelected,
        collapsed: false,
        filter: "",
      };
      document.getElementById("me-upstream-search").value = "";
      renderUpstreamPicker();
      showToast(`✓ 已从上游拉取 ${r.models.length} 个模型（默认选中 1 个，可按需多选协同）`);
    } catch (err) {
      msgEl.textContent = `✕ 拉取失败：${err.message}`;
      msgEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btn.textContent = "拉取模型列表";
    }
  });

  document.getElementById("me-upstream-head").addEventListener("click", (e) => {
    if (e.target.closest("#btn-me-reset-single")) return;
    upstreamPickerState.collapsed = !upstreamPickerState.collapsed;
    renderUpstreamPicker();
  });

  document.getElementById("btn-me-reset-single").addEventListener("click", (e) => {
    e.stopPropagation();
    const first = Array.from(upstreamPickerState.selected)[0] || (upstreamPickerState.models[0] && upstreamPickerState.models[0].id);
    upstreamPickerState.selected = new Set(first ? [first] : []);
    if (first) document.getElementById("me-model").value = first;
    renderUpstreamPicker();
  });

  document.getElementById("me-upstream-search").addEventListener("input", (e) => {
    upstreamPickerState.filter = e.target.value || "";
    renderUpstreamPicker();
  });

  document.getElementById("me-model").addEventListener("input", (e) => {
    if (upstreamPickerState.models.length > 0 && upstreamPickerState.selected.size <= 1) {
      const val = (e.target.value || "").trim();
      upstreamPickerState.selected = new Set(
        val && upstreamPickerState.models.some((m) => m.id === val) ? [val] : []
      );
      renderUpstreamPicker();
    }
  });

  document.querySelectorAll("[data-preset]").forEach((b) => {
    b.addEventListener("click", () => {
      const p = MODEL_PRESETS[b.dataset.preset];
      if (!p) return;
      document.getElementById("me-name").value = p.name;
      document.getElementById("me-provider").value = p.provider;
      document.getElementById("me-base-url").value = p.base_url;
      document.getElementById("me-model").value = p.model;
      document.getElementById("me-role-text").checked = p.role_text;
      document.getElementById("me-role-vision").checked = p.role_vision;
      syncMeProviderVisibility();
    });
  });

  document.getElementById("btn-me-test").addEventListener("click", async () => {
    const msgEl = document.getElementById("me-test-msg");
    msgEl.textContent = "正在连接测试...";
    msgEl.classList.remove("hidden");
    try {
      const r = await apiFetch("/api/settings/test-profile", {
        method: "POST",
        body: JSON.stringify({
          provider: document.getElementById("me-provider").value,
          base_url: document.getElementById("me-base-url").value.trim(),
          api_key: document.getElementById("me-api-key").value.trim(),
          model: document.getElementById("me-model").value.trim(),
        }),
      });
      msgEl.textContent = r.ok ? `✓ 连接正常：${r.reply}` : `✕ 失败：${r.error}`;
    } catch (err) {
      msgEl.textContent = `✕ 失败：${err.message}`;
    }
  });

  document.getElementById("btn-me-save").addEventListener("click", () => {
    const editIdxStr = document.getElementById("me-id").value;
    const provider = document.getElementById("me-provider").value;
    const base_url = document.getElementById("me-base-url").value.trim();
    const api_key = document.getElementById("me-api-key").value.trim();
    const remarkPrefix = document.getElementById("me-name").value.trim();
    const role_text = document.getElementById("me-role-text").checked;
    const role_vision = document.getElementById("me-role-vision").checked;
    const manualModel = document.getElementById("me-model").value.trim();
    const cwRaw = Number((document.getElementById("me-context-window") || {}).value || 0);
    const context_window = Number.isFinite(cwRaw) && cwRaw >= 8000 ? Math.min(2000000, Math.round(cwRaw)) : 0;

    const pickedModels = Array.from(upstreamPickerState.selected);
    const targetModels = pickedModels.length > 0 ? pickedModels : manualModel ? [manualModel] : [];

    if (targetModels.length === 0 || (provider !== "ollama" && !api_key)) {
      showToast("请填写或勾选至少一个模型 ID 及 API Key", true);
      return;
    }

    const baseNow = Date.now();
    if (editIdxStr !== "") {
      const editIdx = Number(editIdxStr);
      const prev = state.modelProfiles[editIdx];
      const firstId = targetModels[0];
      state.modelProfiles[editIdx] = {
        id: prev ? prev.id : `m_${baseNow}`,
        name: targetModels.length > 1 && remarkPrefix ? `${remarkPrefix} · ${firstId}` : (remarkPrefix || firstId),
        provider,
        base_url,
        api_key,
        model: firstId,
        role_text,
        role_vision,
        context_window,
        is_primary: prev ? Boolean(prev.is_primary) : state.modelProfiles.length === 0,
        collab_enabled: prev ? prev.collab_enabled !== false : true,
      };
      // If user checked extra models while editing, append them as collaborative siblings
      for (let i = 1; i < targetModels.length; i++) {
        const mid = targetModels[i];
        const dup = state.modelProfiles.some((p) => p.model === mid && (p.base_url || "") === base_url && p.provider === provider);
        if (dup) continue;
        state.modelProfiles.push({
          id: `m_${baseNow}_${i}`,
          name: remarkPrefix ? `${remarkPrefix} · ${mid}` : mid,
          provider,
          base_url,
          api_key,
          model: mid,
          role_text,
          role_vision,
          context_window,
          is_primary: false,
          collab_enabled: true,
        });
      }
    } else {
      let addedCount = 0;
      targetModels.forEach((mid, i) => {
        const dupIdx = state.modelProfiles.findIndex((p) => p.model === mid && (p.base_url || "") === base_url && p.provider === provider);
        const displayName =
          targetModels.length > 1
            ? remarkPrefix
              ? `${remarkPrefix} · ${mid}`
              : mid
            : remarkPrefix || mid;
        const entry = {
          id: dupIdx >= 0 ? state.modelProfiles[dupIdx].id : `m_${baseNow}_${i}`,
          name: displayName,
          provider,
          base_url,
          api_key,
          model: mid,
          role_text,
          role_vision,
          context_window,
          is_primary: dupIdx >= 0 ? state.modelProfiles[dupIdx].is_primary : state.modelProfiles.length === 0,
          collab_enabled: true,
        };
        if (dupIdx >= 0) {
          state.modelProfiles[dupIdx] = entry;
        } else {
          state.modelProfiles.push(entry);
          addedCount++;
        }
      });
      if (targetModels.length >= 2) {
        const collabBox = document.getElementById("s-collab-mode");
        if (collabBox) collabBox.checked = true;
        showToast(`✓ 已批量加入 ${addedCount || targetModels.length} 个模型并自动开启多模型协同（请点右下角「保存全部设置」）`);
      }
    }

    resetUpstreamPicker();
    document.getElementById("model-editor-box").classList.add("hidden");
    renderModelsRegistryList();
  });

  document.getElementById("btn-save-settings").addEventListener("click", async () => {
    state.collabMode = Boolean(document.getElementById("s-collab-mode").checked);
    await persistAccountConfig();
    await window.LocalVault.appendRunLog(`更新模型配置：共 ${state.modelProfiles.length} 个模型接口（AES-256 加密存入本地）`);
    document.getElementById("settings-modal").classList.add("hidden");
    showToast("模型设置已加密保存至您的本地文件夹");
    refreshGlobalState();
  });

  // -------------------------------------------------------------------------
  // Local Vault & Account Management Modal
  // -------------------------------------------------------------------------

  async function renderVaultModalContent() {
    const st = window.LocalVault.getStatus();
    document.getElementById("vm-username").textContent = state.user ? `👤 ${state.user.username}` : "未登录";
    const badge = document.getElementById("vm-mode-badge");
    const desc = document.getElementById("vm-folder-desc");
    const reauthBtn = document.getElementById("btn-vm-reauth");

    if (st.mode === "android_saf") {
      badge.textContent = `已直连手机文件夹 · ${st.folderName}`;
      badge.style.background = "#dcfce7";
      badge.style.color = "#166534";
      desc.textContent = `您所有的检索报告 (.md)、我的笔记、运行日志 (logs/run_*.log) 与 AES-256 加密配置 (.enc.json) 均实时写入手机「${st.folderName}」文件夹（重启 App 自动保持权限，且与电脑端文件夹 100% 互通）。`;
      reauthBtn.classList.add("hidden");
    } else if (st.mode === "folder") {
      badge.textContent = `已直连本地文件夹 · ${st.folderName}`;
      badge.style.background = "#dcfce7";
      badge.style.color = "#166534";
      desc.textContent = `您所有的检索报告 (.md)、我的笔记、运行日志 (logs/run_*.log) 与 AES-256 加密配置 (.enc.json) 均实时写入本机「${st.folderName}」文件夹。`;
      reauthBtn.classList.add("hidden");
    } else if (st.hasPendingHandle) {
      badge.textContent = `上次文件夹待重新授权 · ${st.folderName}`;
      badge.style.background = "#fef3c7";
      badge.style.color = "#92400e";
      desc.textContent = `浏览器重启后需点击「一键重新授权上次文件夹」恢复对本机「${st.folderName}」的读写权限。`;
      reauthBtn.classList.remove("hidden");
    } else {
      badge.textContent = "浏览器本地隔离缓存";
      badge.style.background = "#f4f4f5";
      badge.style.color = "#3f3f46";
      desc.textContent = "点击右侧「选择本地存档文件夹」，在您自己电脑上新建或选定一个专属文件夹，之后所有配置、日志与报告将直接落盘到您的本机目录！";
      reauthBtn.classList.add("hidden");
    }

    const logData = await window.LocalVault.readTodayLog();
    document.getElementById("vm-log-filename").textContent = `今日运行日志 (logs/${logData.filename})`;
    document.getElementById("vm-log-viewer").textContent = logData.content;
    if (typeof updateWebVersionIndicators === "function") updateWebVersionIndicators();
    if (typeof syncBiometricUi === "function") syncBiometricUi();
  }

  document.getElementById("btn-open-vault").addEventListener("click", async () => {
    if (!state.user || !window.LocalVault.isUnlocked()) {
      openAuthGate("login");
      return;
    }
    document.getElementById("vm-pwd-box").classList.add("hidden");
    document.getElementById("vault-modal").classList.remove("hidden");
    await renderVaultModalContent();
  });

  document.getElementById("btn-close-vault").addEventListener("click", () => {
    document.getElementById("vault-modal").classList.add("hidden");
  });

  document.getElementById("btn-vm-bind-folder").addEventListener("click", async () => {
    try {
      await window.LocalVault.bindFolder();
      showToast(`✓ 已绑定本地文件夹：${window.LocalVault.folderName}`);
      await refreshGlobalState();
      await renderVaultModalContent();
    } catch (err) {
      if (err && err.name === "AbortError") return;
      showToast(err.message || "绑定文件夹失败", true);
    }
  });

  document.getElementById("btn-vm-reauth").addEventListener("click", async () => {
    try {
      await window.LocalVault.reauthorizePendingHandle();
      showToast(`✓ 已恢复本地文件夹授权：${window.LocalVault.folderName}`);
      await refreshGlobalState();
      await renderVaultModalContent();
    } catch (err) {
      showToast(err.message || "授权失败", true);
    }
  });

  document.getElementById("btn-vm-refresh-log").addEventListener("click", renderVaultModalContent);

  const legacyBtn = document.getElementById("btn-vm-import-legacy");
  if (legacyBtn && IS_CLOUD_HOST) {
    legacyBtn.classList.add("hidden");
  }
  legacyBtn.addEventListener("click", async () => {
    if (!confirm("将读取本机旧版 experience.db 中的模型设置、数据源、历史记录与笔记，一键导入您当前的本地加密存档文件夹，是否继续？")) {
      return;
    }
    try {
      const snap = await apiFetch("/api/legacy-export");
      const res = await window.LocalVault.importLegacySnapshot(snap);
      showToast(`✓ 迁移完成：${res.profiles} 个模型、${res.notesAdded} 篇笔记、${res.threadsAdded} 篇原帖、${res.histAdded} 条历史`);
      state._seenIds = new Set();
      state.selectedForumIds = new Set();
      await refreshGlobalState();
      await renderVaultModalContent();
    } catch (err) {
      showToast(`迁移失败：${err.message}`, true);
    }
  });

  document.getElementById("btn-vm-export-backup").addEventListener("click", async () => {
    const data = await window.LocalVault.exportBackupJson();
    downloadFile(
      `we-can-find_backup_${state.user ? state.user.username : "user"}_${Date.now()}.json`,
      JSON.stringify(data, null, 2),
      "application/json;charset=utf-8"
    );
    showToast("已导出本地存档备份 (.json)");
  });

  // Portable Cross-Device Vault ZIP Export & Smart-Merge Import
  const btnExportZip = document.getElementById("btn-vm-export-zip");
  if (btnExportZip) {
    btnExportZip.addEventListener("click", async () => {
      const includeCookies = Boolean(document.getElementById("chk-vm-zip-include-cookies")?.checked);
      const includeLogs = Boolean(document.getElementById("chk-vm-zip-include-logs")?.checked);
      btnExportZip.disabled = true;
      try {
        const res = await window.LocalVault.exportVaultZip({ includeCookies, includeLogs });
        downloadBinaryFile(res.filename, res.bytes, "application/zip", true);
        showToast(`✓ 已打包导出 ${res.fileCount} 个文件 (${(res.bytes.length / 1024).toFixed(1)} KB)，可直接发给另一台设备导入`);
        await renderVaultModalContent();
      } catch (err) {
        showToast(`导出 ZIP 失败：${err.message}`, true);
      } finally {
        btnExportZip.disabled = false;
      }
    });
  }

  const btnImportZip = document.getElementById("btn-vm-import-zip");
  const inpImportZip = document.getElementById("vm-import-zip-input");
  if (btnImportZip && inpImportZip) {
    btnImportZip.addEventListener("click", () => {
      inpImportZip.value = "";
      inpImportZip.click();
    });
    inpImportZip.addEventListener("change", async () => {
      const file = inpImportZip.files && inpImportZip.files[0];
      if (!file) return;
      const includeCookies = Boolean(document.getElementById("chk-vm-zip-include-cookies")?.checked);
      btnImportZip.disabled = true;
      try {
        const buf = await file.arrayBuffer();
        const r = await window.LocalVault.importVaultZip(new Uint8Array(buf), { includeCookies });
        state._seenIds = new Set();
        state.selectedForumIds = new Set();
        await refreshGlobalState();
        await renderVaultModalContent();
        showToast(
          `✓ 智能合并完成：模型 +${r.profilesAdded}、源 +${r.forumsAdded}、笔记 +${r.notesAdded}、原帖 +${r.threadsAdded}、历史 +${r.historyAdded}（旧档已自动备份）`
        );
      } catch (err) {
        showToast(`导入失败：${err.message}`, true);
      } finally {
        btnImportZip.disabled = false;
      }
    });
  }

  // Optional Android Hardware Biometric Unlock for Second Password
  function syncBiometricUi() {
    const bioBtn = document.getElementById("btn-vm-biometric");
    const hasBio = Boolean(window.AndroidBiometric && typeof window.AndroidBiometric.isAvailable === "function" && window.AndroidBiometric.isAvailable());
    if (bioBtn) {
      bioBtn.classList.toggle("hidden", !hasBio);
      if (hasBio && state.user) {
        const enabled = Boolean(window.AndroidBiometric.hasCredential(state.user.username));
        bioBtn.textContent = enabled ? "指纹解锁：已开启 ✓" : "指纹解锁：未开启";
      }
    }
    const unlockBioBtn = document.getElementById("btn-auth-bio-unlock");
    if (unlockBioBtn) {
      const canQuick = hasBio && state.user && Boolean(window.AndroidBiometric.hasCredential(state.user.username));
      unlockBioBtn.classList.toggle("hidden", !canQuick);
    }
  }

  const _bioPending = new Map();
  window.__WCF_BIO_RESOLVE__ = (reqId, ok, val) => {
    const p = _bioPending.get(reqId);
    if (!p) return;
    _bioPending.delete(reqId);
    if (ok) p.resolve(val);
    else p.reject(new Error(val || "生物识别未通过"));
  };
  function callAndroidBio(method, args = []) {
    return new Promise((resolve, reject) => {
      if (!window.AndroidBiometric) return reject(new Error("当前设备不支持生物识别"));
      const reqId = `bio_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      _bioPending.set(reqId, { resolve, reject });
      try {
        window.AndroidBiometric[method](reqId, ...args);
      } catch (err) {
        _bioPending.delete(reqId);
        reject(err);
      }
    });
  }

  const btnVmBio = document.getElementById("btn-vm-biometric");
  if (btnVmBio) {
    btnVmBio.addEventListener("click", async () => {
      if (!state.user || !window.LocalVault.isUnlocked()) return;
      const enabled = Boolean(window.AndroidBiometric && window.AndroidBiometric.hasCredential(state.user.username));
      try {
        if (enabled) {
          window.AndroidBiometric.clearCredential(state.user.username);
          showToast("已关闭指纹/人脸快捷解锁，安全芯片密文已清除");
        } else {
          await callAndroidBio("enrollCredential", [state.user.username, window.LocalVault.secondPassword]);
          showToast("✓ 已开启指纹/人脸快捷解锁（二次密码仅存于本机硬件安全芯片）");
        }
      } catch (err) {
        showToast(err.message || "设置失败", true);
      }
      syncBiometricUi();
    });
  }

  const btnAuthBio = document.getElementById("btn-auth-bio-unlock");
  if (btnAuthBio) {
    btnAuthBio.addEventListener("click", async () => {
      if (!state.user) return;
      try {
        const sec = await callAndroidBio("unlockCredential", [state.user.username]);
        if (!sec) return;
        document.getElementById("auth-unlock-sec").value = sec;
        document.getElementById("auth-unlock-form").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      } catch (err) {
        showToast(err.message || "指纹验证取消", true);
      }
    });
  }

  document.getElementById("btn-vm-toggle-pwd").addEventListener("click", () => {
    document.getElementById("vm-pwd-box").classList.toggle("hidden");
  });
  document.getElementById("btn-vp-cancel").addEventListener("click", () => {
    document.getElementById("vm-pwd-box").classList.add("hidden");
  });
  document.getElementById("btn-vp-save").addEventListener("click", async () => {
    const old_password = document.getElementById("vp-old-pwd").value;
    const old_second_password = document.getElementById("vp-old-sec").value;
    const new_password = document.getElementById("vp-new-pwd").value || null;
    const new_second_password = document.getElementById("vp-new-sec").value || null;
    if (!old_password || !old_second_password) {
      showToast("请填写当前登录密码与当前二次密码", true);
      return;
    }
    if (!new_password && !new_second_password) {
      showToast("请至少填写一项要修改的新密码", true);
      return;
    }
    try {
      await apiFetch("/api/auth/change-passwords", {
        method: "POST",
        body: JSON.stringify({ old_password, old_second_password, new_password, new_second_password }),
      });
      if (new_second_password) {
        await window.LocalVault.reencryptWithNewSecondPassword(new_second_password);
        if (window.AndroidBiometric && typeof window.AndroidBiometric.clearCredential === "function" && state.user) {
          try {
            window.AndroidBiometric.clearCredential(state.user.username);
          } catch (_e) {}
          if (typeof syncBiometricUi === "function") syncBiometricUi();
        }
      }
      document.getElementById("vm-pwd-box").classList.add("hidden");
      ["vp-old-pwd", "vp-old-sec", "vp-new-pwd", "vp-new-sec"].forEach((id) => (document.getElementById(id).value = ""));
      const bioNotice =
        new_second_password && window.AndroidBiometric && typeof window.AndroidBiometric.isAvailable === "function" && window.AndroidBiometric.isAvailable()
          ? "（如开启过指纹解锁，请点击重新开启）"
          : "";
      showToast(`✓ 密码修改成功，本地加密文件已同步更新${bioNotice}`);
      await renderVaultModalContent();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  function doLogout() {
    if (state.activeTask && state.activeTask.status === "running") {
      try { state.activeTask.abortController.abort(); } catch (_e) {}
    }
    state.activeTask = null;
    state.viewingTaskId = null;
    localStorage.removeItem(AUTH_TOKEN_KEY);
    state.authToken = "";
    state.user = null;
    state.authSessions = {};
    state.modelProfiles = [];
    state.forums = [];
    state.notesList = [];
    state.historyItems = [];
    state._seenIds = new Set();
    state.selectedForumIds = new Set();
    window.LocalVault.resetSession();
    resetHome();
    document.getElementById("vault-modal").classList.add("hidden");
    updateVaultTopbarUi();
    openAuthGate("login");
  }

  document.getElementById("btn-vm-logout").addEventListener("click", doLogout);

  // -------------------------------------------------------------------------
  // Auth Gate Controller (Login / Free Register / Quick Second-Password Unlock)
  // -------------------------------------------------------------------------

  function showAuthErr(elId, msg) {
    const el = document.getElementById(elId);
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
    } else {
      el.textContent = msg;
      el.classList.remove("hidden");
    }
  }

  function openAuthGate(mode = "login") {
    const gate = document.getElementById("auth-gate-modal");
    const tabsBar = document.getElementById("auth-tabs-bar");
    const loginForm = document.getElementById("auth-login-form");
    const regForm = document.getElementById("auth-register-form");
    const unlockForm = document.getElementById("auth-unlock-form");

    ["auth-login-err", "auth-reg-err", "auth-unlock-err"].forEach((id) => showAuthErr(id, ""));
    gate.classList.remove("hidden");

    if (mode === "unlock") {
      tabsBar.classList.add("hidden");
      loginForm.classList.add("hidden");
      regForm.classList.add("hidden");
      unlockForm.classList.remove("hidden");
      document.getElementById("unlock-username-label").textContent = state.user ? state.user.username : "-";
      document.getElementById("auth-unlock-sec").value = "";
      if (typeof syncBiometricUi === "function") syncBiometricUi();
      setTimeout(() => document.getElementById("auth-unlock-sec").focus(), 60);
    } else {
      tabsBar.classList.remove("hidden");
      unlockForm.classList.add("hidden");
      const isReg = mode === "register";
      loginForm.classList.toggle("hidden", isReg);
      regForm.classList.toggle("hidden", !isReg);
      document.querySelectorAll(".auth-tab").forEach((b) => b.classList.toggle("active", b.dataset.authTab === mode));
    }
  }

  document.querySelectorAll(".auth-tab").forEach((btn) => {
    btn.addEventListener("click", () => openAuthGate(btn.dataset.authTab));
  });

  document.getElementById("btn-auth-switch-account").addEventListener("click", doLogout);

  let companionChangeBound = false;
  async function completeUserUnlock(user, token, secondPassword, isNewUser = false) {
    state.user = user;
    if (token) {
      state.authToken = token;
      localStorage.setItem(AUTH_TOKEN_KEY, token);
    }
    state._seenIds = new Set();
    state.selectedForumIds = new Set();
    await window.LocalVault.initForUser(user.username, secondPassword);
    document.getElementById("auth-gate-modal").classList.add("hidden");

    // Detect browser companion asynchronously (bind listener once to avoid accumulating closures across re-logins)
    if (!companionChangeBound) {
      companionChangeBound = true;
      window.CompanionBridge.onChange((st) => {
        state.companionInstalled = st.installed;
        state.companionVersion = st.version;
        updateCompanionBannerUi();
      });
    }
    const compSt = await window.CompanionBridge.detect(900);
    state.companionInstalled = compSt.installed;
    state.companionVersion = compSt.version;

    await refreshGlobalState();
    const vst = window.LocalVault.getStatus();
    if (isNewUser) {
      const targetHint = vst.isAndroid ? "手机本地文件夹" : "电脑本地目录";
      showToast(`欢迎 ${user.username}！点击右上角「绑定本地文件夹」即可将所有记录与日志直接存到您的${targetHint}`);
    } else if (vst.hasPendingHandle) {
      showToast(`欢迎回来 ${user.username}！点击右上角可一键恢复本地文件夹「${vst.folderName}」授权`);
    } else if (vst.isFolder || vst.mode === "folder" || vst.mode === "android_saf") {
      showToast(`欢迎回来 ${user.username} · 已直连本地文件夹「${vst.folderName}」`);
    }
  }

  document.getElementById("auth-login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showAuthErr("auth-login-err", "");
    const username = document.getElementById("auth-login-user").value.trim();
    const password = document.getElementById("auth-login-pwd").value;
    const second_password = document.getElementById("auth-login-sec").value;
    try {
      const r = await apiFetch("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password, second_password }),
      });
      await completeUserUnlock(r.user, r.token, second_password, false);
    } catch (err) {
      showAuthErr("auth-login-err", err.message);
    }
  });

  document.getElementById("auth-register-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showAuthErr("auth-reg-err", "");
    const username = document.getElementById("auth-reg-user").value.trim();
    const password = document.getElementById("auth-reg-pwd").value;
    const second_password = document.getElementById("auth-reg-sec").value;
    const sec2 = document.getElementById("auth-reg-sec2").value;
    if (second_password !== sec2) {
      showAuthErr("auth-reg-err", "两次输入的二次密码不一致");
      return;
    }
    try {
      const r = await apiFetch("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({ username, password, second_password }),
      });
      await completeUserUnlock(r.user, r.token, second_password, true);
    } catch (err) {
      showAuthErr("auth-reg-err", err.message);
    }
  });

  document.getElementById("auth-unlock-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    showAuthErr("auth-unlock-err", "");
    const second_password = document.getElementById("auth-unlock-sec").value;
    try {
      await apiFetch("/api/auth/verify-second", {
        method: "POST",
        body: JSON.stringify({ second_password }),
      });
      await completeUserUnlock(state.user, state.authToken, second_password, false);
    } catch (err) {
      if ([502, 503, 504].includes(Number(err && err.status)) && state.user && window.LocalVault && window.LocalVault.verifySecondPasswordLocally) {
        const localRes = await window.LocalVault.verifySecondPasswordLocally(state.user.username, second_password);
        if (localRes.status === "ok") {
          await completeUserUnlock(state.user, state.authToken, second_password, false);
          showToast("✓ 已通过本地 AES-256 密文校验直接解锁存档");
          return;
        }
        if (localRes.status === "wrong_password") {
          showAuthErr("auth-unlock-err", "二次密码不正确，无法解锁本地加密存档");
          return;
        }
        showAuthErr("auth-unlock-err", "云端边缘节点短暂繁忙 (503)，请 2 秒后再次点击「验证并解锁」");
        return;
      }
      showAuthErr("auth-unlock-err", err.message);
    }
  });

  // Hide desktop-only controls automatically on cloud domain (keeps local Python version intact!)
  if (IS_CLOUD_HOST) {
    const legBtn = document.getElementById("btn-vm-import-legacy");
    if (legBtn) legBtn.classList.add("hidden");
    const ollamaBtn = document.querySelector('[data-preset="ollama"]');
    if (ollamaBtn) ollamaBtn.classList.add("hidden");
  }

  // Password visibility eye icons (show / hide password & API key)
  const SVG_EYE_OPEN = `<svg viewBox="0 0 24 24"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
  const SVG_EYE_OFF = `<svg viewBox="0 0 24 24"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.77 21.77 0 0 1 5.06-5.94"/><path d="M9.9 4.24A10.94 10.94 0 0 1 12 5c7 0 11 7 11 7a21.8 21.8 0 0 1-3.17 4.26"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;

  document.querySelectorAll(".pwd-eye-btn").forEach((btn) => {
    btn.innerHTML = SVG_EYE_OPEN;
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.togglePwd;
      const inp = document.getElementById(targetId);
      if (!inp) return;
      const showing = inp.type === "text";
      inp.type = showing ? "password" : "text";
      btn.innerHTML = showing ? SVG_EYE_OPEN : SVG_EYE_OFF;
      btn.title = showing ? "显示密码" : "隐藏密码";
    });
  });

  // ==================== DUAL-PANE INDEPENDENT SCROLL & MOBILE 3-STAGE SHEET ====================
  (function initReadingSplitControls() {
    const grid = document.getElementById("qa-result-grid");
    const answerPane = document.getElementById("answer-pane");
    const sourcesPane = document.getElementById("sources-pane");
    const resizer = document.getElementById("split-resizer");
    const btnCollapse = document.getElementById("btn-sources-collapse");
    const btnReopen = document.getElementById("btn-sources-reopen");
    const btnReopenLbl = document.getElementById("btn-sources-reopen-label");
    const mobTabs = document.getElementById("mobile-reading-tabs");
    const btnMobAns = document.getElementById("btn-mob-tab-answer");
    const btnMobSrc = document.getElementById("btn-mob-tab-sources");
    const btnHalf = document.getElementById("btn-sheet-half");
    const btnFull = document.getElementById("btn-sheet-full");
    const btnClose = document.getElementById("btn-sheet-close");
    const dragBar = document.getElementById("sources-sheet-handle");
    const backdrop = document.getElementById("sources-sheet-backdrop");
    if (!grid || !sourcesPane) return;

    const LS_COLLAPSED = "wcf_sources_collapsed";
    const LS_WIDTH = "wcf_sources_width_px";
    let mobTab = "answer"; // "answer" | "sources"
    const savedScroll = { answer: 0, sources: 0 };
    let lastHalfAnswerScroll = null;

    function readCeilH(el, fallback = 0) {
      if (!el) return fallback;
      const rh = typeof el.getBoundingClientRect === "function" ? Number(el.getBoundingClientRect().height || 0) : 0;
      const oh = Number(el.offsetHeight || 0);
      const raw = rh > 0 ? Math.max(rh, oh) : oh;
      return raw > 0 ? Math.ceil(raw) : fallback;
    }

    function syncTopbarHeightVar() {
      const tb = document.querySelector(".topbar");
      const tbH = readCeilH(tb, 0);
      if (tbH > 0) {
        document.documentElement.style.setProperty("--topbar-h", `${tbH}px`);
      }
      const atb = document.getElementById("active-task-banner");
      const atbH = atb && !atb.classList.contains("hidden") ? readCeilH(atb, 38) : 0;
      document.documentElement.style.setProperty("--banner-h", `${atbH}px`);
      if (mobTabs && !mobTabs.classList.contains("hidden")) {
        const mtH = readCeilH(mobTabs, 0);
        if (mtH > 0) document.documentElement.style.setProperty("--mob-tabs-h", `${mtH}px`);
      }
    }

    // Restore persisted desktop sources width
    const storedW = parseInt(localStorage.getItem(LS_WIDTH) || "", 10);
    if (storedW >= 290 && storedW <= 720) {
      grid.style.setProperty("--sources-w", `${storedW}px`);
    }

    function isMobileView() {
      return window.innerWidth <= 1024;
    }

    function setClassIfChanged(el, cls, want) {
      if (!el) return;
      const has = el.classList.contains(cls);
      if (want && !has) el.classList.add(cls);
      else if (!want && has) el.classList.remove(cls);
    }

    let syncingChrome = false;
    let mo = null;
    let lastObservedKey = "";

    function computeObservedKey() {
      const hidden = grid.classList.contains("hidden") ? "1" : "0";
      const collapsed = grid.classList.contains("sources-collapsed") ? "1" : "0";
      const qaActive = document.getElementById("tab-qa")?.classList.contains("active") ? "1" : "0";
      return `${hidden}:${collapsed}:${qaActive}`;
    }

    function updateChromeVisibility() {
      if (syncingChrome) return;
      syncingChrome = true;
      try {
        syncTopbarHeightVar();
        const gridVisible = !grid.classList.contains("hidden");
        const qaTabActive = document.getElementById("tab-qa")?.classList.contains("active");
        const active = gridVisible && qaTabActive !== false;
        setClassIfChanged(document.querySelector(".workspace"), "qa-reading-active", Boolean(active));
        const cnt = (state.activeCitations || []).length;
        if (btnReopenLbl) {
          btnReopenLbl.textContent = isMobileView() ? `原帖 ${cnt} 篇 ⌃` : `‹ 原帖 ${cnt} 篇`;
        }
        if (!active) {
          setClassIfChanged(mobTabs, "hidden", true);
          setClassIfChanged(btnReopen, "hidden", true);
          setClassIfChanged(backdrop, "hidden", true);
          setClassIfChanged(document.body, "mob-sheet-half", false);
          return;
        }
        if (isMobileView()) {
          setClassIfChanged(mobTabs, "hidden", false);
          syncTopbarHeightVar();
          setClassIfChanged(grid, "mob-view-answer", mobTab === "answer");
          setClassIfChanged(grid, "mob-view-sources", mobTab === "sources");
          const st = sourcesPane.dataset.sheetState || "closed";
          setClassIfChanged(btnReopen, "hidden", mobTab === "sources" || st !== "closed");
          setClassIfChanged(backdrop, "hidden", st !== "full");
          setClassIfChanged(document.body, "mob-sheet-half", mobTab === "answer" && st === "half");
          setClassIfChanged(btnHalf, "active", st === "half");
          setClassIfChanged(btnFull, "active", st === "full");
        } else {
          setClassIfChanged(mobTabs, "hidden", true);
          setClassIfChanged(grid, "mob-view-answer", false);
          setClassIfChanged(grid, "mob-view-sources", false);
          if (sourcesPane.dataset.sheetState !== "closed") {
            sourcesPane.dataset.sheetState = "closed";
          }
          setClassIfChanged(backdrop, "hidden", true);
          setClassIfChanged(document.body, "mob-sheet-half", false);
          const collapsed = grid.classList.contains("sources-collapsed");
          setClassIfChanged(btnReopen, "hidden", !collapsed);
        }
      } finally {
        lastObservedKey = computeObservedKey();
        if (mo) mo.takeRecords();
        syncingChrome = false;
      }
    }

    function setDesktopCollapsed(collapsed, persist = true) {
      setClassIfChanged(grid, "sources-collapsed", Boolean(collapsed));
      if (persist) {
        try { localStorage.setItem(LS_COLLAPSED, collapsed ? "1" : "0"); } catch (_e) {}
      }
      updateChromeVisibility();
    }

    function setMobileSheet(nextState) {
      const valid = nextState === "half" || nextState === "full" ? nextState : "closed";
      const prevState = sourcesPane.dataset.sheetState || "closed";
      const wasHalf = prevState === "half" && mobTab === "answer";
      const stickyOffset = (document.querySelector(".topbar")?.offsetHeight || 56) + 52;
      let convertToInnerScroll = null;
      let restorePageScroll = null;

      if (isMobileView() && answerPane && mobTab === "answer") {
        if (prevState === "closed" && valid === "half") {
          const paneTop = answerPane.getBoundingClientRect().top + (window.scrollY || 0);
          const innerY = Math.max(0, (window.scrollY || 0) - Math.max(0, paneTop - stickyOffset));
          convertToInnerScroll = { paneTop, innerY };
          lastHalfAnswerScroll = innerY;
        } else if (wasHalf && valid === "full") {
          lastHalfAnswerScroll = answerPane.scrollTop || 0;
        } else if (prevState === "full" && valid === "half" && lastHalfAnswerScroll !== null) {
          const paneTop = answerPane.getBoundingClientRect().top + (window.scrollY || 0);
          convertToInnerScroll = { paneTop, innerY: lastHalfAnswerScroll };
        } else if (wasHalf && valid === "closed") {
          restorePageScroll = answerPane.scrollTop || 0;
          lastHalfAnswerScroll = null;
        } else if (prevState === "full" && valid === "closed" && lastHalfAnswerScroll !== null) {
          restorePageScroll = lastHalfAnswerScroll;
          lastHalfAnswerScroll = null;
        }
      }

      sourcesPane.dataset.sheetState = valid;
      if (valid !== "closed" && mobTab === "sources") {
        mobTab = "answer";
        btnMobAns?.classList.add("active");
        btnMobSrc?.classList.remove("active");
      }
      updateChromeVisibility();

      if (convertToInnerScroll && answerPane) {
        requestAnimationFrame(() => {
          window.scrollTo(0, Math.max(0, convertToInnerScroll.paneTop - stickyOffset));
          answerPane.scrollTop = convertToInnerScroll.innerY;
        });
      } else if (restorePageScroll !== null && answerPane) {
        requestAnimationFrame(() => {
          const paneTop = answerPane.getBoundingClientRect().top + (window.scrollY || 0);
          window.scrollTo(0, Math.max(0, paneTop - stickyOffset + restorePageScroll));
        });
      }
    }

    function resetReadingView() {
      hideCiteQuickPop();
      savedScroll.answer = 0;
      savedScroll.sources = 0;
      lastHalfAnswerScroll = null;
      mobTab = "answer";
      sourcesPane.dataset.sheetState = "closed";
      btnMobAns?.classList.add("active");
      btnMobSrc?.classList.remove("active");
      btnMobAns?.setAttribute("aria-selected", "true");
      btnMobSrc?.setAttribute("aria-selected", "false");
      if (answerPane) answerPane.scrollTop = 0;
      sourcesPane.scrollTop = 0;
      const fl = document.getElementById("res-floors-list");
      if (fl) fl.scrollTop = 0;
      updateChromeVisibility();
      if (typeof updateQaReadingNav === "function") updateQaReadingNav();
    }

    function setMobileTab(nextTab) {
      if (nextTab === mobTab) return;
      savedScroll[mobTab] = window.scrollY || document.documentElement.scrollTop || 0;
      mobTab = nextTab;
      sourcesPane.dataset.sheetState = "closed";
      btnMobAns?.classList.toggle("active", mobTab === "answer");
      btnMobSrc?.classList.toggle("active", mobTab === "sources");
      btnMobAns?.setAttribute("aria-selected", String(mobTab === "answer"));
      btnMobSrc?.setAttribute("aria-selected", String(mobTab === "sources"));
      updateChromeVisibility();
      if (typeof updateQaReadingNav === "function") updateQaReadingNav();
      requestAnimationFrame(() => {
        window.scrollTo(0, savedScroll[mobTab] || 0);
        if (typeof updateQaReadingNav === "function") updateQaReadingNav();
      });
    }

    if (localStorage.getItem(LS_COLLAPSED) === "1" && !isMobileView()) {
      grid.classList.add("sources-collapsed");
    }

    btnCollapse?.addEventListener("click", () => setDesktopCollapsed(true, true));
    btnReopen?.addEventListener("click", () => {
      if (isMobileView()) setMobileSheet("half");
      else setDesktopCollapsed(false, true);
    });
    btnMobAns?.addEventListener("click", () => setMobileTab("answer"));
    btnMobSrc?.addEventListener("click", () => setMobileTab("sources"));
    btnHalf?.addEventListener("click", () => setMobileSheet("half"));
    btnFull?.addEventListener("click", () => setMobileSheet("full"));
    btnClose?.addEventListener("click", () => setMobileSheet("closed"));
    backdrop?.addEventListener("click", () => setMobileSheet("closed"));

    // Tap or swipe mobile sheet handle to cycle half <-> full <-> closed
    if (dragBar) {
      let startY = 0;
      let moved = false;
      dragBar.addEventListener("pointerdown", (e) => {
        startY = e.clientY;
        moved = false;
        dragBar.setPointerCapture?.(e.pointerId);
      });
      dragBar.addEventListener("pointermove", (e) => {
        if (!startY) return;
        const dy = e.clientY - startY;
        if (Math.abs(dy) > 36) moved = true;
      });
      dragBar.addEventListener("pointerup", (e) => {
        const dy = e.clientY - startY;
        startY = 0;
        const cur = sourcesPane.dataset.sheetState || "closed";
        if (moved) {
          if (dy < -36) setMobileSheet("full");
          else if (dy > 36) setMobileSheet(cur === "full" ? "half" : "closed");
        } else {
          setMobileSheet(cur === "half" ? "full" : cur === "full" ? "half" : "closed");
        }
        moved = false;
      });
      dragBar.addEventListener("pointercancel", () => {
        startY = 0;
        moved = false;
      });
    }

    // Desktop drag resizer between Answer pane and Sources pane
    if (resizer) {
      let dragging = false;
      resizer.addEventListener("pointerdown", (e) => {
        if (isMobileView() || grid.classList.contains("sources-collapsed")) return;
        dragging = true;
        resizer.classList.add("dragging");
        resizer.setPointerCapture?.(e.pointerId);
        e.preventDefault();
      });
      resizer.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        const rect = grid.getBoundingClientRect();
        const rightW = Math.round(rect.right - e.clientX);
        const maxAllowed = Math.min(720, Math.round(rect.width * 0.58));
        const clamped = Math.max(290, Math.min(maxAllowed, rightW));
        grid.style.setProperty("--sources-w", `${clamped}px`);
      });
      const stopDrag = () => {
        if (!dragging) return;
        dragging = false;
        resizer.classList.remove("dragging");
        const val = parseInt(getComputedStyle(grid).getPropertyValue("--sources-w"), 10);
        if (val >= 290) {
          try { localStorage.setItem(LS_WIDTH, String(val)); } catch (_e) {}
        }
      };
      resizer.addEventListener("pointerup", stopDrag);
      resizer.addEventListener("pointercancel", stopDrag);
      resizer.addEventListener("dblclick", () => {
        grid.style.setProperty("--sources-w", "400px");
        try { localStorage.removeItem(LS_WIDTH); } catch (_e) {}
        showToast("已恢复默认左右分栏比例");
      });
    }

    // Auto-sync whenever #qa-result-grid visibility/collapse or #tab-qa active state actually changes
    lastObservedKey = computeObservedKey();
    mo = new MutationObserver(() => {
      if (syncingChrome) return;
      const nextKey = computeObservedKey();
      if (nextKey === lastObservedKey) return;
      updateChromeVisibility();
    });
    mo.observe(grid, { attributes: true, attributeFilter: ["class"] });
    const tabQa = document.getElementById("tab-qa");
    if (tabQa) mo.observe(tabQa, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("resize", updateChromeVisibility);
    if (typeof ResizeObserver === "function") {
      try {
        const chromeRo = new ResizeObserver(() => {
          syncTopbarHeightVar();
          if (typeof scheduleListStickyUpdate === "function") scheduleListStickyUpdate();
        });
        const tbEl = document.querySelector(".topbar");
        const atbEl = document.getElementById("active-task-banner");
        if (tbEl) chromeRo.observe(tbEl);
        if (atbEl) chromeRo.observe(atbEl);
      } catch (_e) {}
    }

    // Dismiss floating citation popover whenever an inner reading pane scrolls
    answerPane?.addEventListener("scroll", hideCiteQuickPop, { passive: true });
    sourcesPane.addEventListener("scroll", hideCiteQuickPop, { passive: true });

    window.__WCF_SET_SOURCES_COLLAPSED__ = setDesktopCollapsed;
    window.__WCF_SET_MOBILE_SHEET__ = setMobileSheet;
    window.__WCF_SYNC_READING_CHROME__ = updateChromeVisibility;
    window.__WCF_RESET_READING_VIEW__ = resetReadingView;
    updateChromeVisibility();
  })();

  // ==================== ANDROID NATIVE APP LIFECYCLE HOOKS ====================
  // Strictly ordered from highest visual z-index (400) down to lowest (95)
  window.__WCF_HANDLE_BACK__ = function () {
    const citePop = document.getElementById("cite-quick-pop");
    if (citePop && !citePop.classList.contains("hidden")) {
      citePop.classList.add("hidden");
      return true;
    }
    const trMore = document.getElementById("tr-more-menu");
    if (trMore && !trMore.classList.contains("hidden")) {
      closeTrMoreMenu();
      return true;
    }
    const nrMore = document.getElementById("nr-more-menu");
    if (nrMore && !nrMore.classList.contains("hidden")) {
      nrMore.classList.add("hidden");
      return true;
    }
    const saveNoteM = document.getElementById("save-note-modal");
    if (saveNoteM && !saveNoteM.classList.contains("hidden")) {
      saveNoteM.classList.add("hidden");
      return true;
    }
    const threadReaderM = document.getElementById("thread-reader-modal");
    if (threadReaderM && !threadReaderM.classList.contains("hidden")) {
      closeTrMoreMenu();
      threadReaderM.classList.add("hidden");
      return true;
    }
    const nrTocM = document.getElementById("nr-toc-modal");
    if (nrTocM && !nrTocM.classList.contains("hidden")) {
      nrTocM.classList.add("hidden");
      return true;
    }
    const turnTocM = document.getElementById("turn-toc-modal");
    if (turnTocM && !turnTocM.classList.contains("hidden")) {
      turnTocM.classList.add("hidden");
      return true;
    }
    const modals = Array.from(document.querySelectorAll(".modal-mask:not(.hidden)"));
    if (modals.length > 0) {
      const topModal = modals[modals.length - 1];
      if (topModal.id === "note-reader-modal" && typeof window.__WCF_TRY_CLOSE_NOTE_READER__ === "function") {
        window.__WCF_TRY_CLOSE_NOTE_READER__();
      } else {
        topModal.classList.add("hidden");
      }
      return true;
    }
    const histDrawer = document.getElementById("history-drawer");
    if (histDrawer && !histDrawer.classList.contains("hidden")) {
      histDrawer.classList.add("hidden");
      return true;
    }
    const sp = document.getElementById("sources-pane");
    if (sp && (sp.dataset.sheetState === "half" || sp.dataset.sheetState === "full")) {
      window.__WCF_SET_MOBILE_SHEET__?.("closed");
      return true;
    }
    if (closeAllMobileFilterSheets()) {
      return true;
    }
    return false;
  };

  // ==================== MOBILE / ANDROID APP REFRESH & VERSION SYNC ====================
  let _mobileRefreshInFlight = false;
  let _lastVersionCheckAt = 0;
  let _versionCheckInFlight = null;
  let _latestRemoteWebVersion = "";
  let _notifiedRemoteWebVersion = "";

  function updateWebVersionIndicators() {
    const localVer = getLocalWebAppVersion();
    const hasNew = Boolean(_latestRemoteWebVersion && compareSemver(_latestRemoteWebVersion, localVer) > 0);
    for (const id of ["btn-mobile-refresh", "btn-auth-mobile-refresh"]) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.classList.toggle("has-update", hasNew);
      btn.title = hasNew
        ? `发现线上新版本 v${_latestRemoteWebVersion}，点击立即刷新同步`
        : `刷新应用状态并同步最新版本（当前 v${localVer}）`;
      const dot = btn.querySelector && btn.querySelector(".mob-refresh-dot");
      if (dot) dot.classList.toggle("hidden", !hasNew);
    }
    const vmVer = document.getElementById("vm-web-version");
    if (vmVer) {
      vmVer.textContent = hasNew ? `v${localVer} → 有新版 v${_latestRemoteWebVersion}` : `v${localVer}`;
      vmVer.style.background = hasNew ? "#ecfdf5" : "";
      vmVer.style.color = hasNew ? "#065f46" : "";
    }
    const vmBtn = document.getElementById("btn-vm-hard-refresh");
    if (vmBtn) {
      vmBtn.textContent = hasNew ? `↻ 立即升级至 v${_latestRemoteWebVersion}` : "↻ 刷新应用状态";
    }
  }

  async function checkWebAppUpdate(opts = {}) {
    const silent = opts.silent !== false;
    const force = Boolean(opts.force);
    const now = Date.now();
    const localVer = getLocalWebAppVersion();
    if (!force && now - _lastVersionCheckAt < 20000) {
      return {
        hasUpdate: Boolean(_latestRemoteWebVersion && compareSemver(_latestRemoteWebVersion, localVer) > 0),
        remoteVersion: _latestRemoteWebVersion,
      };
    }
    if (_versionCheckInFlight) return await _versionCheckInFlight;
    _lastVersionCheckAt = now;

    _versionCheckInFlight = (async () => {
      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_e) {} }, 5000) : null;
      try {
        const resp = await fetch(`/api/health?_t=${Date.now()}`, {
          method: "GET",
          cache: "no-store",
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (!resp || !resp.ok) return { hasUpdate: false, remoteVersion: "" };
        const data = await resp.json().catch(() => null);
        const remoteVer = String((data && data.web_version) || "").trim();
        const verRe = /^\d+\.\d+(?:\.\d+)?$/;
        if (!verRe.test(remoteVer) || !verRe.test(localVer)) {
          return { hasUpdate: false, remoteVersion: remoteVer };
        }
        const hasUpdate = compareSemver(remoteVer, localVer) > 0;
        _latestRemoteWebVersion = hasUpdate ? remoteVer : "";
        updateWebVersionIndicators();
        if (hasUpdate && _notifiedRemoteWebVersion !== remoteVer) {
          _notifiedRemoteWebVersion = remoteVer;
          showToast(`✨ 发现线上新版本 v${remoteVer}，点击顶部 ↻ 按钮立即刷新同步`);
        } else if (!silent && !hasUpdate) {
          showToast(`当前已是最新版本 v${localVer}`);
        }
        return { hasUpdate, remoteVersion: remoteVer };
      } catch (_e) {
        return { hasUpdate: false, remoteVersion: "" };
      } finally {
        if (timer) clearTimeout(timer);
        _versionCheckInFlight = null;
      }
    })();

    return await _versionCheckInFlight;
  }

  async function triggerMobileAppRefresh() {
    if (_mobileRefreshInFlight) return;
    const activeRunning = Boolean(state.activeTask && state.activeTask.status === "running");
    const nrRunning = Boolean(state.nrFollowupBusy);
    if (activeRunning || nrRunning) {
      const ok = confirm("当前有检索/追问任务正在进行，刷新应用将中断本次任务（已拉取内容会自动保存草稿）。确定要立即刷新吗？");
      if (!ok) return;
    }

    _mobileRefreshInFlight = true;
    const btnIds = ["btn-mobile-refresh", "btn-auth-mobile-refresh", "btn-vm-hard-refresh"];
    for (const id of btnIds) {
      const el = document.getElementById(id);
      if (el) {
        el.classList.add("is-spinning");
        el.disabled = true;
      }
    }

    const resetButtons = () => {
      _mobileRefreshInFlight = false;
      for (const id of btnIds) {
        const el = document.getElementById(id);
        if (el) {
          el.classList.remove("is-spinning");
          el.disabled = false;
        }
      }
    };

    try {
      if (activeRunning && state.activeTask) {
        try { await persistTaskDraft(state.activeTask, true); } catch (_e) {}
        try { stopActiveTask(); } catch (_e) {}
      }
      if (nrRunning) {
        try { abortNrFollowupStream(); } catch (_e) {}
      }
      if (window.CompanionBridge && typeof window.CompanionBridge.setKeepAlive === "function") {
        window.CompanionBridge.setKeepAlive(false, "");
      }

      showToast("正在清理缓存并刷新应用状态...");
      await new Promise((r) => setTimeout(r, 150));

      // Failsafe recovery if navigation is blocked/offline
      setTimeout(resetButtons, 4500);

      // Prefer native Android WebView clearCache(true) + no-cache reload when running inside APK
      if (
        window.CompanionBridge &&
        typeof window.CompanionBridge.hardReloadApp === "function" &&
        window.CompanionBridge.hardReloadApp()
      ) {
        return;
      }

      const u = new URL(window.location.href);
      u.searchParams.set("_r", String(Date.now()));
      window.location.replace(u.toString());
    } catch (err) {
      resetButtons();
      showToast(`刷新失败：${err && err.message ? err.message : "请重试"}`, true);
    }
  }

  const btnCloseToc = document.getElementById("btn-close-turn-toc");
  if (btnCloseToc) {
    btnCloseToc.addEventListener("click", () => {
      const m = document.getElementById("turn-toc-modal");
      if (m) m.classList.add("hidden");
    });
  }
  const tocModalMask = document.getElementById("turn-toc-modal");
  if (tocModalMask) {
    tocModalMask.addEventListener("click", (e) => {
      if (e.target === tocModalMask) tocModalMask.classList.add("hidden");
    });
  }

  // Sticky Top-Level QA Reading Nav & Scroll-Spy bindings
  document.getElementById("btn-qa-nav-loc")?.addEventListener("click", openTurnTocModal);
  document.getElementById("btn-qa-nav-toc")?.addEventListener("click", openTurnTocModal);
  document.getElementById("btn-qa-nav-followup")?.addEventListener("click", () => jumpToQaSpecial("followup"));
  document.getElementById("btn-qa-nav-top")?.addEventListener("click", () => jumpToQaSpecial("top"));

  // Sources Pane & Note Citations Search + AI Locator bindings
  const srcSearchInp = document.getElementById("sources-search-input");
  if (srcSearchInp) {
    srcSearchInp.addEventListener("input", () => {
      sourcesSearchState.query = srcSearchInp.value;
      if (sourcesSearchState.aiMatches.length || sourcesSearchState.aiNote) {
        sourcesSearchState.aiMatches = [];
        sourcesSearchState.aiNote = "";
      }
      clearTimeout(window._tSrcSearch);
      window._tSrcSearch = setTimeout(() => renderRightSourcesPane(), 180);
    });
    srcSearchInp.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(window._tSrcSearch);
        sourcesSearchState.query = srcSearchInp.value;
        sourcesSearchState.aiMatches = [];
        sourcesSearchState.aiNote = "";
        renderRightSourcesPane();
      }
    });
  }
  document.getElementById("btn-sources-ai-search")?.addEventListener("click", () => runSourcesAiSearch());

  const nrCitesInp = document.getElementById("nr-cites-search-input");
  if (nrCitesInp) {
    nrCitesInp.addEventListener("input", () => {
      nrCitesSearchState.query = nrCitesInp.value;
      if (nrCitesSearchState.aiMatches.length || nrCitesSearchState.aiNote) {
        nrCitesSearchState.aiMatches = [];
        nrCitesSearchState.aiNote = "";
      }
      clearTimeout(window._tNrCites);
      window._tNrCites = setTimeout(() => {
        renderNoteReaderCitations(state.nrWorkingCitations || [], (state.currentOpenNote && state.currentOpenNote.origin) || "self");
      }, 180);
    });
    nrCitesInp.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(window._tNrCites);
        nrCitesSearchState.query = nrCitesInp.value;
        nrCitesSearchState.aiMatches = [];
        nrCitesSearchState.aiNote = "";
        renderNoteReaderCitations(state.nrWorkingCitations || [], (state.currentOpenNote && state.currentOpenNote.origin) || "self");
      }
    });
  }
  document.getElementById("btn-nr-cites-ai-search")?.addEventListener("click", () => runNoteCitationsAiSearch());
  const answerPaneScroller = document.getElementById("answer-pane");
  if (answerPaneScroller && typeof answerPaneScroller.addEventListener === "function") {
    answerPaneScroller.addEventListener("scroll", scheduleQaReadingNavUpdate, { passive: true });
  }
  if (typeof window.addEventListener === "function") {
    window.addEventListener("scroll", scheduleQaReadingNavUpdate, { passive: true });
    window.addEventListener("resize", scheduleQaReadingNavUpdate, { passive: true });
    window.addEventListener("scroll", scheduleListStickyUpdate, { passive: true });
    window.addEventListener("resize", scheduleListStickyUpdate, { passive: true });
  }

  for (const pair of LIST_STICKY_PAIRS) {
    document.getElementById(pair.toggleId)?.addEventListener("click", (e) => {
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      const bar = document.getElementById(pair.barId);
      if (!bar) return;
      const willOpen = !bar.classList.contains("mob-expanded");
      closeAllMobileFilterSheets();
      setMobileFilterSheetOpen(pair, willOpen);
      updateStickyFilterBadges();
    });
  }
  if (typeof document.addEventListener === "function") {
    document.addEventListener("click", (e) => {
      const target = e && e.target;
      if (!target) return;
      for (const pair of LIST_STICKY_PAIRS) {
        const bar = document.getElementById(pair.barId);
        const extra = document.getElementById(pair.extraId);
        if (!bar || !bar.classList.contains("mob-expanded")) continue;
        const inBar = typeof bar.contains === "function" && bar.contains(target);
        const inExtra = extra && typeof extra.contains === "function" && extra.contains(target);
        if (!inBar && !inExtra) {
          setMobileFilterSheetOpen(pair, false);
          updateStickyFilterBadges();
        }
      }
    });
  }
  for (const topId of ["btn-lib-scroll-top", "btn-notes-scroll-top"]) {
    document.getElementById(topId)?.addEventListener("click", () => {
      closeAllMobileFilterSheets();
      if (typeof window.scrollTo === "function") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    });
  }
  updateStickyFilterBadges();
  updateListStickyBars();

  for (const refBtnId of ["btn-mobile-refresh", "btn-auth-mobile-refresh", "btn-vm-hard-refresh"]) {
    const rb = document.getElementById(refBtnId);
    if (rb) rb.addEventListener("click", triggerMobileAppRefresh);
  }
  updateWebVersionIndicators();

  window.__WCF_CHECK_WEB_UPDATE__ = checkWebAppUpdate;
  window.__WCF_MOBILE_REFRESH__ = triggerMobileAppRefresh;

  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && isMobileOrAndroidClient()) {
        checkWebAppUpdate({ silent: true }).catch(() => {});
      }
    });
  }
  if (isMobileOrAndroidClient()) {
    setTimeout(() => {
      checkWebAppUpdate({ silent: true }).catch(() => {});
    }, 2500);
  }

  window.__WCF_ON_RESUME__ = async function () {
    if (isMobileOrAndroidClient()) {
      checkWebAppUpdate({ silent: true }).catch(() => {});
    }
    if (state.qaSearchBusy) return;
    if (!state.user || !window.LocalVault || !window.LocalVault.isUnlocked()) return;
    try {
      const changed = await window.LocalVault.checkExternalFolderChanges();
      if (changed) {
        await refreshGlobalState();
        if (document.getElementById("tab-notes")?.classList.contains("active")) {
          await loadNotes().catch(() => {});
        } else if (document.getElementById("tab-library")?.classList.contains("active")) {
          await loadLibrary().catch(() => {});
        } else if (document.getElementById("tab-forums")?.classList.contains("active")) {
          await loadForums().catch(() => {});
        }
        showToast("✓ 检测到本地同步文件夹已更新，已自动刷新最新记录");
      }
    } catch (_e) {
      // ignore resume probe error
    }
  };

  window.__WCF_ANDROID_LOGIN_DONE__ = async function (pKey) {
    const pending = state.pendingLoginSource;
    const fid = pending ? pending.id : null;
    const fname = pending ? pending.name : pKey || "来源站点";
    const key = pKey || (pending && pending.pKey) || "";
    if (!key) return;
    try {
      await confirmAndSavePlatformLogin(fid, key, fname);
    } catch (err) {
      showToast(`自动同步登录态失败：${err.message}`, true);
    }
  };

  window.__WCF_RECEIVE_SHARE__ = function (payload) {
    if (!payload || typeof payload !== "object") return;
    const inp = document.getElementById("question-input");
    if (payload.text && inp) {
      const cur = inp.value.trim();
      inp.value = cur ? `${cur}\n${payload.text}` : String(payload.text);
      inp.focus();
      showToast("已接收分享内容，可直接点击检索");
    }
  };

  // Boot session check
  (async function bootstrapAuthSession() {
    if (state.authToken) {
      try {
        const me = await apiFetch("/api/auth/me");
        if (me && me.user) {
          state.user = me.user;
          openAuthGate("unlock");
          return;
        }
      } catch (_e) {
        localStorage.removeItem(AUTH_TOKEN_KEY);
        state.authToken = "";
      }
    }
    openAuthGate("login");
  })();
});
