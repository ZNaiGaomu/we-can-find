// we-can-find · Local-First Multi-User Stateless Edition (v4.0)

const AUTH_TOKEN_KEY = "ecg_auth_token";
const IS_CLOUD_HOST = !["127.0.0.1", "localhost"].includes(window.location.hostname);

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

function sanitizeCitationsForStorage(cites) {
  return (cites || []).map((c, i) => {
    const copy = { ...c, index: Number(c.index || i + 1) };
    delete copy._isNewInTurn;
    return copy;
  });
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

function downloadFile(filename, content, mime = "text/markdown;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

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
  document.getElementById("cp-title").textContent = citeObj.thread_title || "";
  document.getElementById("cp-snippet").textContent = (citeObj.reply_content || "").slice(0, 180) + ((citeObj.reply_content || "").length > 180 ? "…" : "");

  const openBtn = document.getElementById("cp-open-btn");
  const targetUrl = citeObj.direct_url || citeObj.thread_url;
  openBtn.onclick = () => openSourceUrl(targetUrl, origin);

  pop.classList.remove("hidden");
  const rect = anchorBtn.getBoundingClientRect();
  const top = Math.min(window.innerHeight - 190, rect.bottom + 8);
  const left = Math.min(window.innerWidth - 355, Math.max(12, rect.left - 40));
  pop.style.top = `${Math.max(12, top)}px`;
  pop.style.left = `${left}px`;
}

function bindCiteButtons(container, citationsArray, idPrefix = "floor-card-", origin = "self") {
  container.querySelectorAll(".cite-ref").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const num = Number(btn.dataset.cite);
      const citeObj = (citationsArray || []).find((c, i) => Number(c.index || i + 1) === num) || (citationsArray || [])[num - 1];

      let card = document.getElementById(`${idPrefix}${num}`);
      if (!card && idPrefix === "floor-card-" && state.sourceFilterKey !== "all") {
        state.sourceFilterKey = "all";
        renderRightSourcesPane();
        card = document.getElementById(`${idPrefix}${num}`);
      }
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "center" });
        card.classList.remove("highlight-flash");
        void card.offsetWidth;
        card.classList.add("highlight-flash");
        setTimeout(() => card.classList.remove("highlight-flash"), 2200);
      }

      if (citeObj && (citeObj.direct_url || citeObj.thread_url)) {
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
  if (st.mode === "folder") {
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

const LATEST_COMPANION_VERSION = "2.1.3";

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

  const curVer = state.companionVersion || "1.0.0";
  const isOutdated = state.companionInstalled && compareSemver(curVer, LATEST_COMPANION_VERSION) < 0;

  if (navUpdateBadge) {
    navUpdateBadge.classList.toggle("hidden", !isOutdated);
  }
  if (isOutdated && !state._notifiedCompanionOutdated) {
    state._notifiedCompanionOutdated = true;
    showToast(`检测到浏览器伴侣新版本 v${LATEST_COMPANION_VERSION}（当前 v${curVer}），可在「数据源」页一键下载更新`);
  }

  if (heroStrip && heroText) {
    if (state.companionInstalled) {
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
    dlBtn.href = `/api/companion/download?v=${encodeURIComponent(LATEST_COMPANION_VERSION)}`;
    dlBtn.download = `we-can-find-companion-v${LATEST_COMPANION_VERSION}.zip`;
    dlBtn.textContent = isOutdated
      ? `下载新版 v${LATEST_COMPANION_VERSION} (.zip)`
      : "下载伴侣扩展 (.zip)";
  }

  if (!banner) return;
  if (state.companionInstalled) {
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
  const badgeEl = document.getElementById("hist-total-badge");
  const starredTotal = allItems.filter((x) => x.is_starred).length;
  if (badgeEl) badgeEl.textContent = `${allItems.length} 条`;
  const btnAll = document.getElementById("btn-hist-filter-all");
  const btnStar = document.getElementById("btn-hist-filter-starred");
  if (btnAll) {
    btnAll.textContent = `全部 (${allItems.length})`;
    btnAll.classList.toggle("active", !historyUiState.starredOnly);
  }
  if (btnStar) {
    btnStar.textContent = `★ 收藏 (${starredTotal})`;
    btnStar.classList.toggle("active", historyUiState.starredOnly);
  }

  const q = (historyUiState.query || "").trim().toLowerCase();
  const filtered = allItems
    .filter((it) => {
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
  if (delBtn) {
    delBtn.disabled = selCnt === 0;
    delBtn.textContent = selCnt > 0 ? `删除 (${selCnt})` : "删除";
  }

  const box = document.getElementById("sidebar-history-list");
  if (!filtered.length) {
    box.innerHTML = `<p class="muted" style="padding:14px 8px;text-align:center;">${
      allItems.length ? "没有匹配的检索历史，换个关键词试试" : "暂无检索历史"
    }</p>`;
    return;
  }

  box.innerHTML = filtered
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
              <button type="button" class="hist-icon-btn btn-exp-hist" data-id="${escapeHtml(sid)}" title="导出为 Markdown">⬇</button>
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

  box.querySelectorAll(".hist-chk").forEach((chk) => {
    chk.addEventListener("click", (e) => e.stopPropagation());
    chk.addEventListener("change", () => {
      const sid = String(chk.dataset.id);
      if (chk.checked) historyUiState.selectedIds.add(sid);
      else historyUiState.selectedIds.delete(sid);
      renderHistoryDrawer();
    });
  });

  box.querySelectorAll(".hist-row").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest(".hist-chk, .hist-actions")) return;
      const item = filtered.find((x) => String(x.id) === String(row.dataset.id));
      if (!item) return;
      document.getElementById("history-drawer").classList.add("hidden");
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

  box.querySelectorAll(".btn-del-hist").forEach((b) => {
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      historyUiState.selectedIds.delete(String(b.dataset.id));
      await window.LocalVault.deleteHistory(b.dataset.id);
      refreshGlobalState();
    });
  });
}

// ---------------------------------------------------------------------------
// Source Reference Cards & Stacked Multi-Turn Research Engine
// ---------------------------------------------------------------------------

function buildRefCard(c, { origin = "self", cardIdPrefix = "floor-card-", showExcerptBtn = true } = {}) {
  const div = document.createElement("div");
  div.className = "ref-card";
  div.id = `${cardIdPrefix}${c.index}`;

  const shortSource = (c.forum_name || "").split("·")[0].trim();
  const metaParts = [shortSource, c.floor_label, c.reply_author ? `@${c.reply_author}` : "", c.votes].filter(Boolean);
  const targetUrl = c.direct_url || c.thread_url;

  div.innerHTML = `
    <div class="ref-meta">
      <div class="ref-meta-left">
        <span class="ref-num">[${c.index}]</span>
        <span>${escapeHtml(metaParts.join(" · "))}</span>
        ${c._isNewInTurn ? `<span class="new-turn-badge">本轮新增</span>` : ""}
      </div>
      <button type="button" class="ref-link-btn">原文 ↗</button>
    </div>
    <div class="ref-title">${escapeHtml(c.thread_title)}</div>
    <div class="ref-body prose prose-compact">${renderRichMarkdown(c.reply_content, { enableCiteClicks: false })}</div>
    ${
      showExcerptBtn
        ? `<div class="ref-foot">
             <span></span>
             <button type="button" class="text-btn btn-excerpt">摘录至笔记</button>
           </div>`
        : ""
    }
  `;

  div.querySelector(".ref-link-btn").addEventListener("click", () => openSourceUrl(targetUrl, origin));

  if (showExcerptBtn) {
    div.querySelector(".btn-excerpt").addEventListener("click", () => {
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

function renderSourceReceiptsBar() {
  const bar = document.getElementById("source-receipts-bar");
  const receipts = state.sourceReceipts || [];
  if (!receipts.length) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    return;
  }
  bar.classList.remove("hidden");
  const totalCount = state.activeCitations.length;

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
  ];

  bar.innerHTML = pillsHtml.join("");
  bar.querySelectorAll(".receipt-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.sourceFilterKey = btn.dataset.fkey || "all";
      renderRightSourcesPane();
    });
  });
}

function renderRightSourcesPane() {
  renderSourceReceiptsBar();
  const list = document.getElementById("res-floors-list");
  list.innerHTML = "";
  document.getElementById("res-floors-count").textContent = `${state.activeCitations.length} 篇`;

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
  const matchedCites = state.activeCitations.filter((c) => {
    if (fk === "all") return true;
    if (fk.startsWith("id:") && c.forum_id != null) return `id:${c.forum_id}` === fk;
    const rec = (state.sourceReceipts || []).find((r) => (r.forum_id != null ? `id:${r.forum_id}` : `name:${r.forum_name}`) === fk);
    if (rec) return c.forum_name === rec.forum_name || shortSourceLabel(c.forum_name) === shortSourceLabel(rec.forum_name);
    return `name:${c.forum_name}` === fk;
  });

  matchedCites.forEach((c) => list.appendChild(buildRefCard(c, { origin: "self" })));

  // Always show explicit receipt cards for finished sources that returned 0 posts (never stay silent!)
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

function getCombinedConversationMarkdown() {
  return state.turns
    .map((t, i) => (i === 0 ? `${t.markdown}` : `### 追问：${t.question}\n\n${t.markdown}`))
    .join("\n\n---\n\n");
}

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

function resetHome() {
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
}

function restoreReport(record) {
  clearLinkedNoteContext();
  state.currentQaId = record.id;
  state.turns = [{ question: record.question, markdown: record.ai_answer || "", attachments: [] }];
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
  turnsContainer.innerHTML = `
    <div class="turn-block">
      <h2 class="answer-heading">${escapeHtml(record.question)}</h2>
      <div class="prose turn-prose">${renderRichMarkdown(record.ai_answer || "")}</div>
    </div>
  `;
  bindCiteButtons(turnsContainer, state.activeCitations, "floor-card-", "self");
  renderRightSourcesPane();
}

async function executeSearch({ question, liveCollect, isFollowup = false, attachments = [] }) {
  if (!question && (!attachments || !attachments.length)) return;
  if (state.qaSearchBusy) {
    showToast("当前正在生成回答，请等待本轮完成后再继续提问");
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
  const btnAsk = document.getElementById("btn-ask");
  const btnFollow = document.getElementById("btn-followup-send");

  const prevCtx = isFollowup ? getCombinedPreviousContext() : "";
  const convHistorySnapshot = isFollowup ? getStructuredConversationHistory(state.turns) : [];
  // Strip transient _isNewInTurn flags from prior citations before starting this turn
  state.activeCitations.forEach((c) => { delete c._isNewInTurn; });
  const prevCitationsSnapshot = isFollowup ? [...state.activeCitations] : null;

  if (!isFollowup) {
    clearLinkedNoteContext();
    state.currentQaId = null;
    state.turns = [];
    state.activeCitations = [];
    state.sourceReceipts = [];
    state.sourceFilterKey = "all";
    turnsContainer.innerHTML = "";
    floorsList.innerHTML = "";
    document.getElementById("res-floors-count").textContent = "0 篇";
    renderSourceReceiptsBar();
  }

  // Create & append a NEW turn block without touching previous turns!
  const turnIdx = state.turns.length;
  const turnObj = { question: question || "多模态附件分析", markdown: "", attachments };
  state.turns.push(turnObj);

  const attSummaryHtml = attachments.length
    ? `<div class="muted" style="font-size:12px;margin-bottom:8px;">附带文件：${attachments.map((a) => escapeHtml(a.filename)).join("、")}</div>`
    : "";

  const turnDiv = document.createElement("div");
  turnDiv.className = "turn-block";
  turnDiv.innerHTML = `
    ${isFollowup ? `<div class="turn-q-label">追问 #${turnIdx}</div>` : ""}
    <h2 class="answer-heading">${escapeHtml(turnObj.question)}</h2>
    ${attSummaryHtml}
    <div class="prose turn-prose"><p class="muted">${isFollowup && !liveCollect ? "正在承接完整上下文深度追问解答..." : "正在剖析问题并搜集多源解答..."}</p></div>
  `;
  turnsContainer.appendChild(turnDiv);
  const currentProseEl = turnDiv.querySelector(".turn-prose");
  if (isFollowup) {
    turnDiv.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  statusBar.classList.remove("hidden");
  spinner.classList.remove("hidden");
  grid.classList.remove("hidden");
  statusMsg.textContent = isFollowup && !liveCollect ? "正在承接上下文进行深度追问解答..." : "正在启动分析与检索...";
  statusKw.textContent = "";

  btnAsk.disabled = true;
  btnFollow.disabled = true;
  document.getElementById("btn-ask-text").textContent = "检索中";

  let rafScheduled = false;
  const scheduleTurnRender = () => {
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      currentProseEl.innerHTML = renderRichMarkdown(turnObj.markdown);
      bindCiteButtons(currentProseEl, state.activeCitations, "floor-card-", "self");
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
      statusMsg.textContent = "正在检索您本地存档文件夹中的已存原帖与评论...";
      const localMatches = await window.LocalVault.searchLocalThreads(turnObj.question, 12);
      if (localMatches.length > 0) {
        clientCollectedThreads = localMatches;
      }
    }

    // If live collection includes Xiaohongshu, Zhihu, Video Platforms, or Logged-In/Custom Sources AND Browser Companion is installed:
    // 1) Ask stateless /api/query-rewrite for tailored platform queries
    // 2) Run in-browser silent co-collectors in PARALLEL using visitor's own Chrome/IP/Cookies!
    if (liveCollect && (xhsForum || zhihuForum || genericCompanionForums.length > 0) && state.companionInstalled && window.CompanionBridge) {
      try {
        statusMsg.textContent = "正在剖析问题并生成各平台专属检索词...";
        const rwRes = await apiFetch("/api/query-rewrite", {
          method: "POST",
          body: JSON.stringify({
            question: turnObj.question,
            user_settings: userSettingsPayload,
            previous_context: isFollowup ? prevCtx : "",
            is_followup: isFollowup,
            stateless: true,
          }),
        });
        if (rwRes && rwRes.plan) {
          precomputedPlan = rwRes.plan;
          const xhsQueries = precomputedPlan.xhs_queries || precomputedPlan.zh_queries || [turnObj.question];
          const zhQueries = precomputedPlan.zh_queries || [turnObj.question];
          const enQueries = precomputedPlan.en_queries || [precomputedPlan.en_query || turnObj.question];
          statusKw.textContent = `重写检索式：${zhQueries.join(" / ")}`;

          const pendingNames = new Set(
            [
              xhsForum ? "小红书" : "",
              zhihuForum ? "知乎" : "",
              ...genericCompanionForums.map((gf) => shortSourceLabel(gf.name)),
            ].filter(Boolean)
          );
          const doneSummaries = [];
          const refreshCompanionStatus = () => {
            const donePart = doneSummaries.length ? `${doneSummaries.join("，")}` : "";
            const waitPart = pendingNames.size ? `正在后台助采：${Array.from(pendingNames).join("、")}...` : "本机后台助采完成，正在提交云端筛选与深度综合...";
            statusMsg.textContent = donePart ? `${donePart}；${waitPart}` : waitPart;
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
        console.warn("Companion pre-collect skipped:", compErr);
        const msg = (compErr && compErr.message) || "伴侣预处理跳过";
        if (window.LocalVault && window.LocalVault.isUnlocked()) {
          window.LocalVault.appendRunLog(`伴侣预检索跳过：${msg}`).catch(() => {});
        }
      }
    }

    const streamAc = new AbortController();
    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalledTimeout = true;
        try { streamAc.abort(); } catch (_e) {}
      }, 75000);
    };
    resetStallTimer();

    const res = await fetch("/api/ask/stream", {
      method: "POST",
      signal: streamAc.signal,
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
        parent_qa_id: state.currentQaId,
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
            statusKw.textContent = `重写检索式：${ev.keywords_zh}`;
          } else if (ev.type === "status") {
            statusMsg.textContent = ev.message;
          } else if (ev.type === "source_init") {
            const incoming = (ev.sources || []).map((s) => ({
              forum_id: s.forum_id,
              forum_name: s.forum_name,
              count: isFollowup
                ? state.activeCitations.filter((c) => matchCiteToReceipt(c, s)).length
                : 0,
              target: s.target,
              note: "",
              pending: true,
            }));
            if (isFollowup && state.sourceReceipts.length > 0) {
              for (const inc of incoming) {
                const idx = state.sourceReceipts.findIndex(
                  (r) =>
                    (r.forum_id != null && Number(r.forum_id) === Number(inc.forum_id)) ||
                    shortSourceLabel(r.forum_name) === shortSourceLabel(inc.forum_name)
                );
                if (idx >= 0) state.sourceReceipts[idx] = { ...state.sourceReceipts[idx], forum_id: inc.forum_id, pending: true };
                else state.sourceReceipts.push(inc);
              }
            } else {
              state.sourceReceipts = incoming;
            }
            renderSourceReceiptsBar();
          } else if (ev.type === "source_receipt") {
            const rec = ev.receipt;
            if (rec) {
              const totalForSource = isFollowup
                ? state.activeCitations.filter((c) => matchCiteToReceipt(c, rec)).length
                : rec.count;
              const mergedRec = { ...rec, count: totalForSource, pending: false };
              const idx = state.sourceReceipts.findIndex(
                (r) =>
                  (r.forum_id != null && Number(r.forum_id) === Number(rec.forum_id)) ||
                  shortSourceLabel(r.forum_name) === shortSourceLabel(rec.forum_name)
              );
              if (idx >= 0) {
                state.sourceReceipts[idx] = mergedRec;
              } else {
                state.sourceReceipts.push(mergedRec);
              }
              renderRightSourcesPane();
            }
          } else if (ev.type === "warning") {
            if (ev.message.includes("登录") || ev.message.includes("验证") || ev.message.includes("过期") || ev.message.includes("伴侣")) {
              showToast(ev.message);
            }
          } else if (ev.type === "citation") {
            const citeObj = isFollowup ? { ...ev.citation, _isNewInTurn: true } : ev.citation;
            state.activeCitations.push(citeObj);
            newCiteInTurnCount++;
            if (isFollowup && state.sourceFilterKey !== "all") {
              state.sourceFilterKey = "all";
            }
            const pRec = state.sourceReceipts.find((r) => matchCiteToReceipt(citeObj, r));
            if (pRec && pRec.pending) {
              pRec.count = state.activeCitations.filter((c) => matchCiteToReceipt(c, pRec)).length;
            }
            renderRightSourcesPane();
          } else if (ev.type === "delta") {
            turnObj.markdown += ev.text;
            scheduleTurnRender();
          } else if (ev.type === "done") {
            receivedDone = true;
            state.currentQaId = ev.id;
            spinner.classList.add("hidden");
            if (Array.isArray(ev.source_receipts) && ev.source_receipts.length) {
              if (isFollowup) {
                for (const r of ev.source_receipts) {
                  const totalForSrc = state.activeCitations.filter((c) => matchCiteToReceipt(c, r)).length;
                  const idx = state.sourceReceipts.findIndex(
                    (x) =>
                      (x.forum_id != null && Number(x.forum_id) === Number(r.forum_id)) ||
                      shortSourceLabel(x.forum_name) === shortSourceLabel(r.forum_name)
                  );
                  if (idx >= 0) state.sourceReceipts[idx] = { ...r, count: totalForSrc, pending: false };
                  else state.sourceReceipts.push({ ...r, count: totalForSrc, pending: false });
                }
              } else {
                state.sourceReceipts = ev.source_receipts.map((r) => ({ ...r, pending: false }));
              }
            }
            renderRightSourcesPane();
            if (isFollowup && !liveCollect) {
              statusMsg.textContent = `追问完成 · 已基于完整上下文与 ${state.activeCitations.length} 条溯源作答（已自动写入本地存档）`;
            } else if (isFollowup && liveCollect) {
              statusMsg.textContent =
                newCiteInTurnCount > 0
                  ? `追问完成 · 本轮新增 ${newCiteInTurnCount} 篇，累计 ${state.activeCitations.length} 篇原帖与评论（已自动写入本地存档）`
                  : `追问完成 · 累计 ${state.activeCitations.length} 篇原帖（本轮无重复新增，已自动写入本地存档）`;
            } else {
              statusMsg.textContent = `已完成 · 共检索收录 ${ev.citations_count} 篇原帖与评论记录（已自动写入本地存档）`;
            }
            document.getElementById("followup-box").classList.remove("hidden");
            if (!state.activeCitations.length && !state.sourceReceipts.length) {
              floorsList.innerHTML = `<div class="ref-card"><p class="muted">暂未命中直接原帖，已结合可靠知识为您作答。</p></div>`;
            }

            // Persist history (.json + .md), collected threads, and run log directly into visitor's LocalVault!
            try {
              const fullMd = getCombinedConversationMarkdown();
              const firstQ = (state.turns[0] && state.turns[0].question) || turnObj.question;
              await window.LocalVault.saveSearchRecord({
                id: state.currentQaId,
                question: firstQ,
                keywords_zh: ev.keywords_zh || "",
                keywords_en: ev.keywords_en || "",
                ai_answer: fullMd,
                citations: sanitizeCitationsForStorage(state.activeCitations),
                source_receipts: state.sourceReceipts,
                duration_sec: ev.duration_sec || 0,
              });
              if (Array.isArray(ev.collected_threads) && ev.collected_threads.length > 0) {
                await window.LocalVault.upsertThreads(ev.collected_threads);
              }
              const recSummary = (state.sourceReceipts || [])
                .map((r) => `${shortSourceLabel(r.forum_name)}:${r.count}篇`)
                .join(", ");
              await window.LocalVault.appendRunLog(
                `完成检索「${turnObj.question.slice(0, 40)}」| 耗时 ${ev.duration_sec || 0}s | 共 ${ev.citations_count} 篇 (${recSummary || "本地/直答"})`
              );
            } catch (saveErr) {
              console.error("LocalVault save error:", saveErr);
            }
            updateLinkedNoteContextBarUi();
            refreshGlobalState();
          }
        }
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }

    currentProseEl.innerHTML = renderRichMarkdown(turnObj.markdown);
    bindCiteButtons(currentProseEl, state.activeCitations, "floor-card-", "self");

    // Graceful recovery when upstream/edge SSE stream closes early without emitting `done`
    if (!receivedDone) {
      spinner.classList.add("hidden");
      state.sourceReceipts.forEach((r) => { r.pending = false; });
      renderRightSourcesPane();
      document.getElementById("followup-box").classList.remove("hidden");

      if (!turnObj.markdown.trim()) {
        throw new Error("模型流式连接提前中断，未收到正文输出，请点击重试本轮");
      }

      statusMsg.textContent = `连接中途断开 · 已保留已生成的 ${turnObj.markdown.length} 字与全部 ${state.activeCitations.length} 篇溯源（可一键无缝续写）`;
      try {
        const fullMd = getCombinedConversationMarkdown();
        const firstQ = (state.turns[0] && state.turns[0].question) || turnObj.question;
        state.currentQaId = state.currentQaId || Date.now();
        await window.LocalVault.saveSearchRecord({
          id: state.currentQaId,
          question: firstQ,
          ai_answer: fullMd,
          citations: sanitizeCitationsForStorage(state.activeCitations),
          source_receipts: state.sourceReceipts,
          duration_sec: 0,
        });
        refreshGlobalState();
      } catch (_saveErr) {}

      const recBar = document.createElement("div");
      recBar.className = "turn-err-actions";
      recBar.style.marginTop = "12px";
      recBar.innerHTML = `
        <span class="muted" style="font-size:12px;">上游连接在输出中途断开，已为您保留上方全部正文与右侧溯源：</span>
        <button type="button" class="btn-dark btn-xs btn-continue-partial">无缝续写剩余内容</button>
      `;
      turnDiv.appendChild(recBar);
      recBar.querySelector(".btn-continue-partial").addEventListener("click", () => {
        recBar.remove();
        executeSearch({
          question: "请从刚才中断的位置无缝继续写完剩余章节与表格，严禁重复已输出内容，保留真实 [n] 引用角标。",
          liveCollect: false,
          isFollowup: true,
          attachments: [],
        });
      });
    }
  } catch (err) {
    spinner.classList.add("hidden");
    const errMsg = stalledTimeout
      ? "上游模型长时间无响应已自动断开（可点击无缝续写或重试本轮）"
      : (err && err.message) || "网络或模型异常";
    statusMsg.textContent = stalledTimeout ? "响应超时已自动断开" : "检索中断";
    showToast(errMsg, true);
    document.getElementById("followup-box").classList.remove("hidden");
    // Remove empty failed turn from state.turns so it never pollutes subsequent follow-up context!
    if (!turnObj.markdown.trim()) {
      const idx = state.turns.indexOf(turnObj);
      if (idx >= 0) state.turns.splice(idx, 1);
      currentProseEl.innerHTML = `
        <p class="muted" style="color:#e11d48;">本轮请求失败：${escapeHtml(errMsg)}</p>
        <div class="turn-err-actions">
          <button type="button" class="btn-dark btn-xs btn-retry-turn">重试本轮</button>
          <button type="button" class="text-btn btn-remove-turn" style="font-size:12px;">移除此轮</button>
        </div>
      `;
      currentProseEl.querySelector(".btn-retry-turn").addEventListener("click", () => {
        turnDiv.remove();
        executeSearch({ question, liveCollect, isFollowup, attachments });
      });
      currentProseEl.querySelector(".btn-remove-turn").addEventListener("click", () => {
        turnDiv.remove();
      });
    } else {
      currentProseEl.innerHTML = renderRichMarkdown(turnObj.markdown);
      bindCiteButtons(currentProseEl, state.activeCitations, "floor-card-", "self");
      const recBar = document.createElement("div");
      recBar.className = "turn-err-actions";
      recBar.style.marginTop = "12px";
      recBar.innerHTML = `
        <span class="muted" style="font-size:12px;">${escapeHtml(errMsg)}</span>
        <button type="button" class="btn-dark btn-xs btn-continue-partial">无缝续写剩余内容</button>
      `;
      turnDiv.appendChild(recBar);
      recBar.querySelector(".btn-continue-partial").addEventListener("click", () => {
        recBar.remove();
        executeSearch({
          question: "请从刚才中断的位置无缝继续写完剩余章节与表格，严禁重复已输出内容，保留真实 [n] 引用角标。",
          liveCollect: false,
          isFollowup: true,
          attachments: [],
        });
      });
    }
    if (window.LocalVault && window.LocalVault.isUnlocked()) {
      window.LocalVault.appendRunLog(`检索异常「${turnObj.question.slice(0, 30)}」: ${errMsg}`).catch(() => {});
    }
  } finally {
    state.qaSearchBusy = false;
    btnAsk.disabled = false;
    btnFollow.disabled = false;
    document.getElementById("btn-ask-text").textContent = "检索";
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

  state.notesList = allNotes.filter((n) => {
    if (state.notesFilterCat && n.category !== state.notesFilterCat) return false;
    if (q) {
      const blob = `${n.title || ""} ${n.content || ""} ${n.user_comment || ""} ${n.category || ""}`.toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });

  updateNotesBatchBarUi();

  if (!state.notesList.length) {
    box.innerHTML = `<div class="clean-card" style="grid-column:1/-1;"><p class="muted">当前分类暂无笔记。</p></div>`;
    return;
  }

  box.innerHTML = state.notesList
    .map((n, idx) => {
      const isImported = n.origin === "imported";
      const citesLen = (n.citations || []).length;
      const isSel = state.selectedNoteIds.has(String(n.id));
      return `
        <article class="note-preview-card ${isSel ? "selected" : ""}" data-idx="${idx}" data-id="${escapeHtml(String(n.id))}">
          <div class="note-card-top">
            <div style="display:flex;gap:7px;align-items:center;flex-wrap:wrap;">
              <input type="checkbox" class="note-card-chk chk-note-item" data-id="${escapeHtml(String(n.id))}" ${isSel ? "checked" : ""} aria-label="选中此笔记用于联合追问或批量管理" />
              <span class="note-tag">${escapeHtml(n.category || "未分类")}</span>
              ${isImported ? `<span class="note-tag subtle">外部导入</span>` : ""}
            </div>
            <span class="muted" style="font-size:12px;">展开阅读 ↗</span>
          </div>
          <h3 class="note-preview-title">${escapeHtml(n.title)}</h3>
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

function renderNoteReaderCitations(cites, origin = "self") {
  const citesSec = document.getElementById("nr-citations-sec");
  const citesList = document.getElementById("nr-citations-list");
  if (!citesSec || !citesList) return;
  if (cites.length > 0) {
    citesSec.classList.remove("hidden");
    citesList.innerHTML = "";
    cites.forEach((c) => {
      citesList.appendChild(
        buildRefCard(c, {
          origin,
          cardIdPrefix: "nr-floor-card-",
          showExcerptBtn: false,
        })
      );
    });
  } else {
    citesSec.classList.add("hidden");
    citesList.innerHTML = "";
  }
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

function openNoteReader(note) {
  state.currentOpenNote = note;
  hideCiteQuickPop();
  const modal = document.getElementById("note-reader-modal");
  document.getElementById("nr-view-body").classList.remove("hidden");
  document.getElementById("nr-edit-body").classList.add("hidden");

  document.getElementById("nr-cat-badge").textContent = note.category || "未分类";
  document.getElementById("nr-origin-badge").classList.toggle("hidden", note.origin !== "imported");
  document.getElementById("nr-time").textContent = note.updated_at || note.created_at || "";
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
  const mdContainer = document.getElementById("nr-rendered-md");
  mdContainer.innerHTML = renderRichMarkdown(note.content, { enableCiteClicks: true });
  renderNoteReaderCitations(state.nrWorkingCitations, note.origin);
  bindCiteButtons(mdContainer, state.nrWorkingCitations, "nr-floor-card-", note.origin);
  renderSourcePopover();

  modal.classList.remove("hidden");
}

// Mode B: Load single note into main two-column workbench for deep follow-up
function loadNoteIntoWorkbench(note, carryTurns = [], carryCitations = null) {
  if (!note) return;
  abortNrFollowupStream();
  document.getElementById("note-reader-modal").classList.add("hidden");
  switchTab("qa");

  const cites = sanitizeCitationsForStorage(carryCitations && carryCitations.length ? carryCitations : (note.citations || []));
  const contentWithComment = note.user_comment
    ? `> **个人批注**：${note.user_comment}\n\n${note.content || ""}`
    : note.content || "";

  const validCarry = (carryTurns || []).filter((t) => t && String(t.markdown || "").trim());

  state.currentQaId = null;
  state.turns = [
    { question: note.title || "已存笔记", markdown: contentWithComment, attachments: [] },
    ...validCarry.map((t) => ({ question: t.question, markdown: t.markdown, attachments: t.attachments || [] })),
  ];
  state.activeCitations = cites;
  state.sourceFilterKey = "all";
  state.activeLinkedNoteId = note.id;
  state.activeLinkedNoteTitle = note.title || "未命名笔记";
  state.linkedNoteSyncedTurnCount = 1;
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
    .map((t, i) =>
      i === 0
        ? `
      <div class="turn-block">
        <div class="turn-q-label">已载入笔记</div>
        <h2 class="answer-heading">${escapeHtml(note.title || "已存笔记")}</h2>
        <div class="prose turn-prose">${renderRichMarkdown(t.markdown)}</div>
      </div>`
        : `
      <div class="turn-block">
        <div class="turn-q-label">追问 #${i}</div>
        <h2 class="answer-heading">${escapeHtml(t.question)}</h2>
        <div class="prose turn-prose">${renderRichMarkdown(t.markdown)}</div>
      </div>`
    )
    .join("");
  bindCiteButtons(turnsContainer, state.activeCitations, "floor-card-", note.origin || "self");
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
    <div class="turn-block">
      <div class="turn-q-label">联合载入 ${picked.length} 篇笔记</div>
      <h2 class="answer-heading">${escapeHtml(combinedTitle)}</h2>
      <div class="prose turn-prose">${renderRichMarkdown(combinedMd)}</div>
    </div>
  `;
  bindCiteButtons(turnsContainer, state.activeCitations, "floor-card-", "self");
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
  const actBar = document.getElementById("nr-followup-actions");
  const sendBtn = document.getElementById("btn-nr-followup-send");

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

  const cardDiv = document.createElement("div");
  cardDiv.className = "nr-followup-card";
  cardDiv.innerHTML = `
    <div class="nr-followup-q">追问：${escapeHtml(turnObj.question)}</div>
    <div class="prose prose-compact nr-turn-prose"><p class="muted">正在分析笔记并生成解答...</p></div>
  `;
  turnsEl.appendChild(cardDiv);
  const proseEl = cardDiv.querySelector(".nr-turn-prose");
  cardDiv.scrollIntoView({ behavior: "smooth", block: "nearest" });

  stBar.classList.remove("hidden");
  stSpinner.classList.remove("hidden");
  stMsg.textContent = liveCollect ? "正在结合笔记背景联网补充检索..." : "正在基于本篇笔记深度解答...";
  stKw.textContent = "";
  sendBtn.disabled = true;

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
          stMsg.textContent = "正在通过浏览器伴侣补充抓取外部来源...";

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
            stMsg.textContent = ev.message;
          } else if (ev.type === "citation") {
            const newCardData = { ...ev.citation, _isNewInTurn: true };
            state.nrWorkingCitations.push(newCardData);
            newCiteCount++;
            const citesSec = document.getElementById("nr-citations-sec");
            const citesList = document.getElementById("nr-citations-list");
            if (citesSec && citesList) {
              citesSec.classList.remove("hidden");
              citesList.appendChild(
                buildRefCard(newCardData, {
                  origin: note.origin || "self",
                  cardIdPrefix: "nr-floor-card-",
                  showExcerptBtn: false,
                })
              );
            }
          } else if (ev.type === "delta") {
            turnObj.markdown += ev.text;
            scheduleRender();
          } else if (ev.type === "done") {
            receivedNrDone = true;
            stSpinner.classList.add("hidden");
            stMsg.textContent = newCiteCount > 0
              ? `追问完成 · 新补充收录 ${newCiteCount} 篇原帖（可一键追加写入本篇笔记）`
              : "追问完成（可一键追加写入本篇笔记或另存为新笔记）";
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
    const nrErrMsg = err && err.name === "AbortError" ? "上游模型长时间无响应，已自动断开" : (err && err.message) || "追问异常";
    stMsg.textContent = "追问中断";
    showToast(nrErrMsg, true);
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
    if (state.nrFollowupAbortController === ac) {
      state.nrFollowupAbortController = null;
      state.nrFollowupBusy = false;
      sendBtn.disabled = false;
    }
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
};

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

  // Drop stale IDs no longer in the dataset
  for (const sid of Array.from(libraryBatchState.selectedIds)) {
    if (!visibleIdSet.has(sid)) {
      // Keep selection if simply filtered out? Clearing out-of-view avoids accidental deletion of hidden items!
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
      loadLibrary();
    });
  });
}

async function loadLibrary() {
  const q = (document.getElementById("library-search-input").value || "").trim().toLowerCase();
  const starred = document.getElementById("chk-starred-only").checked;
  const box = document.getElementById("library-list");
  const allThreads = await window.LocalVault.loadThreads();
  renderLibrarySourcePills(allThreads);

  const threads = allThreads.filter((t) => {
    if (starred && !t.is_starred) return false;
    if (libraryBatchState.sourceFilter && shortSourceLabel(t.forum_name || "未分类来源") !== libraryBatchState.sourceFilter) {
      return false;
    }
    if (q) {
      const repText = (t.replies || []).map((r) => r.content || "").join(" ");
      const blob = `${t.title || ""} ${t.forum_name || ""} ${t.question_content || ""} ${repText}`.toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });

  libraryBatchState.visibleThreads = threads;
  // Prune any selected ID not in current visible list so batch actions strictly act on what the user sees
  const visIds = new Set(threads.map((t) => String(t.id)));
  for (const sid of Array.from(libraryBatchState.selectedIds)) {
    if (!visIds.has(sid)) libraryBatchState.selectedIds.delete(sid);
  }
  updateLibraryBatchBarUi();

  if (!threads.length) {
    box.innerHTML = `<div class="clean-card"><p class="muted">暂无匹配的已收录原帖</p></div>`;
    return;
  }
  box.innerHTML = threads
    .map((t, idx) => {
      const isSel = libraryBatchState.selectedIds.has(String(t.id));
      return `
      <div class="clean-card lib-card ${isSel ? "selected" : ""}" data-id="${escapeHtml(String(t.id))}">
        <div class="lib-card-head">
          <div class="lib-card-left">
            <input type="checkbox" class="lib-card-chk chk-lib-item" data-id="${escapeHtml(String(t.id))}" ${isSel ? "checked" : ""} aria-label="选择原帖" />
            <div style="min-width:0;">
              <div class="muted" style="font-size:12px;margin-bottom:3px;">${escapeHtml(t.forum_name)} · ${(t.replies || []).length} 条记录 · ${escapeHtml(t.collected_at || "")}</div>
              <strong style="font-size:15px;">${escapeHtml(t.title)}</strong>
            </div>
          </div>
          <div style="display:flex;gap:12px;align-items:center;flex-shrink:0;">
            <button class="text-btn btn-star" data-id="${t.id}">${t.is_starred ? "★ 已收藏" : "☆ 收藏"}</button>
            <button class="text-btn btn-lib-note" data-idx="${idx}">存入笔记</button>
            <button class="ref-link-btn btn-open-t" data-idx="${idx}">原文 ↗</button>
            <button class="text-btn btn-del-t" data-id="${t.id}" style="color:#e11d48;">删除</button>
          </div>
        </div>
        <details style="margin-top:8px;">
          <summary style="cursor:pointer;font-size:12.5px;color:#71717a;">展开查看全部楼层与评论</summary>
          <div style="margin-top:8px;display:grid;gap:8px;">
            ${(t.replies || [])
              .map(
                (r) => `<div class="prose prose-compact" style="padding:10px 12px;background:#fafafa;border-radius:8px;">
                  <div style="font-weight:600;margin-bottom:4px;">${escapeHtml(r.floor_label)} ${r.author ? "@" + escapeHtml(r.author) : ""}</div>
                  ${renderRichMarkdown(r.content, { enableCiteClicks: false })}
                </div>`
              )
              .join("")}
          </div>
        </details>
      </div>
    `;
    })
    .join("");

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

  box.querySelectorAll(".btn-open-t").forEach((b) => {
    b.addEventListener("click", () => {
      const th = threads[Number(b.dataset.idx)];
      if (th) openSourceUrl(th.url);
    });
  });
  box.querySelectorAll(".btn-lib-note").forEach((b) => {
    b.addEventListener("click", () => {
      const th = threads[Number(b.dataset.idx)];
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
      loadLibrary();
    });
  });
  box.querySelectorAll(".btn-del-t").forEach((b) => {
    b.addEventListener("click", async () => {
      const sid = String(b.dataset.id);
      const cur = await window.LocalVault.loadThreads();
      const next = cur.filter((x) => String(x.id) !== sid);
      libraryBatchState.selectedIds.delete(sid);
      await window.LocalVault.saveThreads(next);
      loadLibrary();
      refreshGlobalState();
    });
  });
}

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

  document.getElementById("notes-search-input").addEventListener("input", () => {
    clearTimeout(window._tNote);
    window._tNote = setTimeout(loadNotes, 220);
  });

  // Note Reader Modal Controls (with unsaved Mode A follow-up guard)
  const readerModal = document.getElementById("note-reader-modal");
  const readerDialog = document.getElementById("note-reader-dialog");
  const fullBtn = document.getElementById("btn-nr-fullscreen");

  const tryCloseNoteReader = () => {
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
    hideCiteQuickPop();
    readerModal.classList.add("hidden");
    readerDialog.classList.remove("fullscreen");
    fullBtn.textContent = "全屏展开";
  };

  document.getElementById("btn-nr-close").addEventListener("click", tryCloseNoteReader);
  readerModal.addEventListener("click", (e) => {
    if (e.target === readerModal) tryCloseNoteReader();
  });
  fullBtn.addEventListener("click", () => {
    const isFull = readerDialog.classList.toggle("fullscreen");
    fullBtn.textContent = isFull ? "还原窗口" : "全屏展开";
  });

  document.getElementById("btn-nr-edit-toggle").addEventListener("click", () => {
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
    } else {
      editBody.classList.add("hidden");
      viewBody.classList.remove("hidden");
    }
  });

  document.getElementById("btn-nr-cancel-edit").addEventListener("click", () => {
    document.getElementById("nr-edit-body").classList.add("hidden");
    document.getElementById("nr-view-body").classList.remove("hidden");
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
    if (state.currentOpenNote) shareNotesAsJsonPackage([state.currentOpenNote], state.currentOpenNote.title.slice(0, 30));
  });

  document.getElementById("btn-nr-export-md").addEventListener("click", () => {
    const n = state.currentOpenNote;
    if (!n) return;
    const refs = (n.citations || []).map((c, i) => `- [${c.index || i + 1}] ${c.forum_name} · ${c.floor_label}: ${c.direct_url || c.thread_url}`);
    const md = `# ${n.title}\n\n- 分类：${n.category}\n${n.user_comment ? `- 批注：${n.user_comment}\n` : ""}\n---\n\n${n.content}\n${refs.length ? `\n---\n## 关联原文链接\n\n${refs.join("\n")}\n` : ""}`;
    downloadFile(`${n.title.slice(0, 30)}.md`, md);
  });

  document.getElementById("btn-nr-delete").addEventListener("click", async () => {
    const n = state.currentOpenNote;
    if (!n || !confirm("确认删除这篇笔记吗？")) return;
    abortNrFollowupStream();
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
  document.getElementById("chk-starred-only").addEventListener("change", loadLibrary);
  document.getElementById("library-search-input").addEventListener("input", () => {
    clearTimeout(window._tLib);
    window._tLib = setTimeout(loadLibrary, 220);
  });

  // Saved Threads Batch Management Event Bindings
  document.getElementById("chk-lib-select-all").addEventListener("change", (e) => {
    const checked = Boolean(e.target.checked);
    for (const t of libraryBatchState.visibleThreads || []) {
      const sid = String(t.id);
      if (checked) libraryBatchState.selectedIds.add(sid);
      else libraryBatchState.selectedIds.delete(sid);
    }
    loadLibrary();
  });

  document.getElementById("btn-lib-invert-sel").addEventListener("click", () => {
    for (const t of libraryBatchState.visibleThreads || []) {
      const sid = String(t.id);
      if (libraryBatchState.selectedIds.has(sid)) libraryBatchState.selectedIds.delete(sid);
      else libraryBatchState.selectedIds.add(sid);
    }
    loadLibrary();
  });

  document.getElementById("btn-lib-clear-sel").addEventListener("click", () => {
    libraryBatchState.selectedIds.clear();
    loadLibrary();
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

    if (st.mode === "folder") {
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
      }
      document.getElementById("vm-pwd-box").classList.add("hidden");
      ["vp-old-pwd", "vp-old-sec", "vp-new-pwd", "vp-new-sec"].forEach((id) => (document.getElementById(id).value = ""));
      showToast("✓ 密码修改成功，本地加密文件已同步更新");
      await renderVaultModalContent();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  function doLogout() {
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

    // Detect browser companion asynchronously
    window.CompanionBridge.onChange((st) => {
      state.companionInstalled = st.installed;
      state.companionVersion = st.version;
      updateCompanionBannerUi();
    });
    const compSt = await window.CompanionBridge.detect(900);
    state.companionInstalled = compSt.installed;
    state.companionVersion = compSt.version;

    await refreshGlobalState();
    const vst = window.LocalVault.getStatus();
    if (isNewUser) {
      showToast(`欢迎 ${user.username}！点击右上角「绑定本地文件夹」即可将所有记录与日志直接存到您电脑目录`);
    } else if (vst.hasPendingHandle) {
      showToast(`欢迎回来 ${user.username}！点击右上角可一键恢复本地文件夹「${vst.folderName}」授权`);
    } else if (vst.mode === "folder") {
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
