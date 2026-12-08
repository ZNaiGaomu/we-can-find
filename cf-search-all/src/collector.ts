import type { CitationCard, CollectedThread, ForumConfig, QueryPlan, ThreadReply } from "./types";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const REDDIT_UA =
  "WeCanFind/1.5 (Multi-Source Knowledge Search Assistant)";

export const GLOBAL_CONSUMER_NOISE_TERMS = [
  "国际会议", "征稿", "ei检索", "scopus检索", "会议征稿", "代写论文", "包过", "办证",
];

const MUCHONG_AD_NOISE = [
  "锂优", "模切机", "分选机", "卷绕机", "滚槽", "分切机", "搅拌机", "点焊机", "球磨机为什么",
];

// ---------------------------------------------------------------------------
// Text Normalization & HTML Stripping
// ---------------------------------------------------------------------------

export function decodeHtmlEntities(s: string): string {
  return s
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
    });
}

export function stripHtmlToText(html: string): string {
  if (!html) return "";
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<\/?(?:em|strong|b|i|mark|font)\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ");
  return cleanText(decodeHtmlEntities(cleaned));
}

export function cleanText(s: string): string {
  return decodeHtmlEntities(String(s || ""))
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/发自小木虫[A-Za-z0-9\u4e00-\u9fff]*客户端/g, "")
    .replace(/本帖最后由[^\n]*编辑/g, "")
    .trim();
}

export function normalizeScientificChunk(text: string): string {
  if (!text) return "";
  const raw = String(text);
  // Fast-path: 99%+ of streaming chunks contain no LaTeX backslashes — skip all 12 regexes!
  if (!raw.includes("\\")) return raw;
  let s = raw.replace(/\\(?:text|mathrm|mathbf|mathit)\{([^{}]*)\}/g, "$1");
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
    .replace(/\\rightarrow|\\to/g, "→");
  return s;
}

export function normalizeScientificText(text: string): string {
  return normalizeScientificChunk(text).trim();
}

export function normalizeCanonicalThreadUrl(url: string): string {
  const u = String(url || "").trim().split("#")[0];
  if (!u) return "";
  const mMc = u.match(/https?:\/\/(?:m\.|www\.)?muchong\.com\/t-(\d+)/i);
  if (mMc) return `https://muchong.com/t-${mMc[1]}-1`;
  const mTid = u.match(/https?:\/\/(?:m\.|www\.)?muchong\.com\/bbs\/viewthread\.php\?.*tid=(\d+)/i);
  if (mTid) return `https://muchong.com/t-${mTid[1]}-1`;
  const mZh = u.match(/(https?:\/\/www\.zhihu\.com\/question\/\d+)/i);
  if (mZh) return mZh[1];
  if (u.includes("xiaohongshu.com/search_result/")) {
    return u.replace("/search_result/", "/explore/");
  }
  return u;
}

export function isMeaningfulReply(text: string, minLen = 12): boolean {
  const t = cleanText(text);
  if (t.length < minLen) return false;
  if (/^(顶|沙发|支持|谢谢|感谢分享|学习了|路过|帮顶|mark|收藏|同问|求答案|蹲|666)+[!！。.？?]*$/i.test(t)) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Zero-Dependency V8 ICU GBK URL Encoder (Builds dynamically in ~1.2ms!)
// ---------------------------------------------------------------------------

let _gbkCharMap: Map<string, string> | null = null;

function getGbkCharMap(): Map<string, string> {
  if (_gbkCharMap) return _gbkCharMap;
  const map = new Map<string, string>();
  try {
    const decoder = new TextDecoder("gb18030");
    // GBK 2-byte space: lead 0x81..0xFE (126), trail 0x40..0xFE excluding 0x7F (190) = 23,940 pairs
    const totalPairs = 126 * 190;
    const raw = new Uint8Array(totalPairs * 2);
    let pos = 0;
    for (let hi = 0x81; hi <= 0xfe; hi++) {
      for (let lo = 0x40; lo <= 0xfe; lo++) {
        if (lo === 0x7f) continue;
        raw[pos++] = hi;
        raw[pos++] = lo;
      }
    }
    // Decode in chunks of 190 pairs per lead byte so indices align cleanly
    const hex = (b: number) => "%" + b.toString(16).toUpperCase().padStart(2, "0");
    let offset = 0;
    for (let hi = 0x81; hi <= 0xfe; hi++) {
      const slice = raw.subarray(offset, offset + 190 * 2);
      offset += 190 * 2;
      const decoded = decoder.decode(slice);
      if (decoded.length === 190) {
        let idx = 0;
        for (let lo = 0x40; lo <= 0xfe; lo++) {
          if (lo === 0x7f) continue;
          const ch = decoded[idx++];
          if (ch && ch !== "\uFFFD" && !map.has(ch)) {
            map.set(ch, hex(hi) + hex(lo));
          }
        }
      }
    }
  } catch {
    // fallback to UTF-8 if runtime lacks gb18030
  }
  _gbkCharMap = map;
  return map;
}

export function encodeGbkUrl(str: string): string {
  const map = getGbkCharMap();
  if (map.size === 0) return encodeURIComponent(str);
  let out = "";
  for (const ch of str) {
    const code = ch.charCodeAt(0);
    if (code < 0x80) {
      out += encodeURIComponent(ch);
    } else {
      const enc = map.get(ch);
      out += enc || encodeURIComponent(ch);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cookie Extraction Helpers (Supports String or { cookieHeader, cookiesList })
// ---------------------------------------------------------------------------

export function extractCookieHeader(raw: unknown): string {
  if (!raw) return "";
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.cookieHeader === "string" && obj.cookieHeader.trim()) {
      return obj.cookieHeader.trim();
    }
    if (Array.isArray(obj.cookiesList)) {
      return (obj.cookiesList as Array<{ name?: string; value?: string }>)
        .filter((c) => c && c.name)
        .map((c) => `${c.name}=${c.value ?? ""}`)
        .join("; ");
    }
  }
  if (Array.isArray(raw)) {
    return (raw as Array<{ name?: string; value?: string }>)
      .filter((c) => c && c.name)
      .map((c) => `${c.name}=${c.value ?? ""}`)
      .join("; ");
  }
  return "";
}

export function pickPlatformCookies(userCookies: Record<string, unknown> | undefined, hostLow: string): string {
  if (!userCookies || typeof userCookies !== "object") return "";
  if (hostLow.includes("xiaohongshu.com")) {
    return extractCookieHeader(userCookies.xiaohongshu ?? userCookies["xiaohongshu.com"]);
  }
  if (hostLow.includes("zhihu.com")) {
    return extractCookieHeader(userCookies.zhihu ?? userCookies["zhihu.com"]);
  }
  if (hostLow.includes("muchong.com")) {
    return extractCookieHeader(userCookies.muchong ?? userCookies["muchong.com"]);
  }
  if (hostLow.includes("notebooklm.google.com")) {
    return extractCookieHeader(userCookies.notebooklm ?? userCookies["notebooklm.google.com"]);
  }
  if (hostLow.includes("bilibili.com")) {
    return extractCookieHeader(userCookies.bilibili ?? userCookies["bilibili.com"]);
  }
  if (hostLow.includes("youtube.com") || hostLow.includes("youtu.be")) {
    return extractCookieHeader(userCookies.youtube ?? userCookies["youtube.com"]);
  }
  if (hostLow.includes("douyin.com")) {
    return extractCookieHeader(userCookies.douyin ?? userCookies["douyin.com"]);
  }
  if (hostLow.includes("weibo.com")) {
    return extractCookieHeader(userCookies.weibo ?? userCookies["weibo.com"]);
  }
  if (hostLow.includes("github.com")) {
    return extractCookieHeader(userCookies.github ?? userCookies["github.com"]);
  }
  if (hostLow.includes("x.com") || hostLow.includes("twitter.com")) {
    return extractCookieHeader(userCookies.twitter ?? userCookies["x.com"] ?? userCookies["twitter.com"]);
  }
  for (const [k, v] of Object.entries(userCookies)) {
    const kl = k.toLowerCase();
    if (kl && (hostLow.includes(kl) || kl.includes(hostLow))) {
      return extractCookieHeader(v);
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Scientific Relevance Pre-Scoring & Thread Card Aggregation
// ---------------------------------------------------------------------------

export function isCandidateTitlePromising(title: string, queryPlan?: QueryPlan | null): boolean {
  const tl = cleanText(title).toLowerCase();
  if (!tl || tl.length < 4) return false;
  if (GLOBAL_CONSUMER_NOISE_TERMS.some((n) => tl.includes(n))) return false;
  if (queryPlan && Array.isArray(queryPlan.exclude_terms)) {
    for (const ex of queryPlan.exclude_terms) {
      if (ex && ex.length >= 2 && tl.includes(ex.toLowerCase())) return false;
    }
  }
  return true;
}

export function scoreThreadRelevanceAndQuality(thread: CollectedThread, queryPlan?: QueryPlan | null): number {
  const title = cleanText((thread.title || "").slice(0, 260));
  const titleLow = title.toLowerCase();
  const replies = thread.replies || [];
  // Cap scoring excerpt to first ~2200 chars so 50+ candidates never burn excess Worker CPU
  let rawBody = (thread.question_content || "").slice(0, 800);
  for (const r of replies) {
    if (rawBody.length >= 2200) break;
    rawBody += " " + (r.content || "").slice(0, 600);
  }
  const body = cleanText(rawBody);
  const bodyLow = body.toLowerCase();
  const combined = `${titleLow} ${bodyLow}`.trim();

  if (!combined || (body.length < 14 && combined.length < 18)) return -100;
  if (GLOBAL_CONSUMER_NOISE_TERMS.some((n) => titleLow.includes(n))) return -100;
  const noiseHits = GLOBAL_CONSUMER_NOISE_TERMS.filter((n) => combined.includes(n)).length;
  if (noiseHits >= 2) return -100;

  let sc = 0;
  let titleSubjHit = false;
  let titleTopicHit = false;
  if (queryPlan) {
    const matchedTokens = new Set<string>();
    for (const s of queryPlan.subject_anchors || []) {
      const sl = s.toLowerCase();
      if (!sl || matchedTokens.has(sl)) continue;
      if (titleLow.includes(sl)) {
        sc += 16;
        titleSubjHit = true;
        matchedTokens.add(sl);
      } else if (bodyLow.includes(sl)) {
        sc += 8;
        matchedTokens.add(sl);
      }
    }
    for (const tp of queryPlan.topic_anchors || []) {
      const tl = tp.toLowerCase();
      if (!tl || matchedTokens.has(tl)) continue;
      if (titleLow.includes(tl)) {
        sc += 16;
        titleTopicHit = true;
        matchedTokens.add(tl);
      } else if (bodyLow.includes(tl)) {
        sc += 8;
        matchedTokens.add(tl);
      }
    }
    for (const ck of queryPlan.core_tokens || []) {
      const cl = ck.toLowerCase();
      if (!cl || cl.length < 2 || matchedTokens.has(cl)) continue;
      if (titleLow.includes(cl)) {
        sc += 10;
        matchedTokens.add(cl);
      } else if (bodyLow.includes(cl)) {
        sc += 5;
        matchedTokens.add(cl);
      }
    }
  }
  // Protect crisp articles/troubleshooting cards whose title hits BOTH subject & topic anchors
  if (titleSubjHit && titleTopicHit) sc += 10;
  // Reward peer discussions / multi-floor replies and substantial content
  if (replies.length >= 2) sc += Math.min(12, replies.length * 2.5);
  if (body.length >= 160) sc += 4;
  if (title.includes("求助") || title.includes("排查") || title.includes("原因") || title.includes("怎么办")) {
    sc += 4;
  }
  return sc;
}

export function aggregateThreadIntoCard(th: CollectedThread, nextIndex: number): CitationCard | null {
  const replies = (th.replies || []).filter((r) => (r.content || "").trim().length > 0);
  const qBody = normalizeScientificText(cleanText(th.question_content || ""));
  const tUrl = th.url || "";
  const title = normalizeScientificText(cleanText(th.title || tUrl));
  const forumName = th.forum_name || "来源站点";
  if (replies.length === 0 && !qBody) {
    if (!title || title.length < 4) return null;
    return {
      index: nextIndex,
      forum_id: th.forum_id ?? null,
      forum_name: forumName,
      thread_title: title,
      thread_url: tUrl,
      question_content: "",
      floor_label: "图文标题摘要",
      reply_author: th.author || "",
      reply_content: title,
      votes: "",
      direct_url: tUrl,
    };
  }

  if (replies.length === 1) {
    const r0 = replies[0];
    let body = normalizeScientificText(r0.content || "");
    if (qBody && qBody.length >= 16 && !body.includes(qBody.slice(0, 36))) {
      body = `【主帖描述】${qBody.slice(0, 400)}\n\n${body}`;
    }
    return {
      index: nextIndex,
      forum_id: th.forum_id ?? null,
      forum_name: forumName,
      thread_title: title,
      thread_url: tUrl,
      question_content: qBody.slice(0, 500),
      floor_label: r0.floor_label || "正文",
      reply_author: r0.author || th.author || "",
      reply_content: body.slice(0, 4800),
      votes: r0.votes || "",
      direct_url: r0.direct_url || tUrl,
    };
  }

  const parts: string[] = [];
  if (qBody && qBody.length >= 16) {
    const opAuth = th.author ? ` @${th.author}` : "";
    parts.push(`【主帖提问${opAuth}】\n${qBody.slice(0, 420)}`);
  }
  for (const r of replies.slice(0, 6)) {
    const fl = r.floor_label || "回帖";
    const cTxt = normalizeScientificText(r.content || "");
    const au = r.author && !cTxt.startsWith(`@${r.author}`) ? ` · @${r.author}` : "";
    const vt = r.votes ? ` (${r.votes})` : "";
    parts.push(`【${fl}${au}${vt}】\n${cTxt.slice(0, 1200)}`);
  }

  const firstFl = replies[0]?.floor_label || "";
  let aggLabel = `共 ${replies.length} 条楼层/评论`;
  if (firstFl === "笔记正文" && replies.length > 1) {
    aggLabel = `正文 + ${replies.length - 1} 条评论交流`;
  } else if (firstFl.includes("回答")) {
    aggLabel = `聚合 ${replies.length} 个回答`;
  }

  return {
    index: nextIndex,
    forum_id: th.forum_id ?? null,
    forum_name: forumName,
    thread_title: title,
    thread_url: tUrl,
    question_content: qBody.slice(0, 500),
    floor_label: aggLabel,
    reply_author: th.author || replies[0]?.author || "",
    reply_content: parts.join("\n\n").slice(0, 5200),
    votes: replies[0]?.votes || "",
    direct_url: replies[0]?.direct_url || tUrl,
  };
}

// ---------------------------------------------------------------------------
// 1. Muchong (`muchong.com`) Pure-HTTP Native GBK Collector (Zero CAPTCHA!)
// ---------------------------------------------------------------------------

async function readResponseBytesCapped(resp: Response, maxBytes = 1_500_000): Promise<Uint8Array> {
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    return new Uint8Array(ab.slice(0, maxBytes));
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remain = maxBytes - total;
      if (remain <= 0) break;
      if (value.byteLength <= remain) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        chunks.push(value.subarray(0, remain));
        total += remain;
        break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel error
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

async function fetchTextWithEncoding(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 7500,
  maxBytes = 1_500_000
): Promise<{ status: number; url: string; html: string; contentType: string } | null> {
  if (isBlockedPrivateHost(url)) return null;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { headers, redirect: "follow", signal: ac.signal });
    if (resp.url && isBlockedPrivateHost(resp.url)) return null;
    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    if (
      contentType &&
      (/^(image|video|audio)\//.test(contentType) ||
        contentType.includes("application/octet-stream") ||
        contentType.includes("application/pdf") ||
        contentType.includes("application/zip"))
    ) {
      return null;
    }
    const bytes = await readResponseBytesCapped(resp, maxBytes);
    const headProbe = new TextDecoder("ascii").decode(bytes.subarray(0, 2000)).toLowerCase();
    let html: string;
    if (
      contentType.includes("gbk") ||
      contentType.includes("gb2312") ||
      contentType.includes("gb18030") ||
      headProbe.includes("gbk") ||
      headProbe.includes("gb2312") ||
      headProbe.includes("gb18030")
    ) {
      html = new TextDecoder("gb18030").decode(bytes);
    } else {
      html = new TextDecoder("utf-8").decode(bytes);
    }
    return { status: resp.status, url: resp.url || url, html, contentType };
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export function extractMainArticleText(html: string): string {
  if (!html) return "";
  const pruned = html
    .replace(/<(script|style|noscript|svg|iframe|nav|header|footer|aside)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const mainMatch =
    pruned.match(/<article[^>]*>([\s\S]*?)<\/article>/i) ||
    pruned.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch) {
    const mainTxt = stripHtmlToText(mainMatch[1]);
    if (mainTxt.length >= 120) return mainTxt;
  }
  return stripHtmlToText(pruned);
}

export function parseMuchongHtml(html: string, url: string): {
  title: string;
  opAuthor: string;
  questionContent: string;
  replies: ThreadReply[];
} {
  const titleMatch =
    html.match(/<[^>]*id=["']thread_subject["'][^>]*>([\s\S]*?)<\/[^>]+>/i) ||
    html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) ||
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  let title = titleMatch ? stripHtmlToText(titleMatch[1]) : url;
  title = title
    .replace(/\s*已有\s*\d+\s*人参与.*$/, "")
    .replace(/[-_—]\s*(小木虫|计算化学公社|科学网|电化学|木虫).*$/, "")
    .trim();

  // Extract Muchong floor bodies (`td class="t_fsz"` or `td class="line_content"` or `tbody id="pid..."`)
  const bodyRegexes = [
    /<tbody[^>]*id=["']pid\d+["'][^>]*>([\s\S]*?)<\/tbody>/gi,
    /<td[^>]*class=["'][^"']*line_content[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi,
    /<td[^>]*id=["']postmessage_\d+["'][^>]*>([\s\S]*?)<\/td>/gi,
    /<div[^>]*class=["'][^"']*t_fsz[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi,
  ];

  let blocks: string[] = [];
  for (const re of bodyRegexes) {
    const matches = Array.from(html.matchAll(re)).map((m) => m[1] || m[0]);
    if (matches.length > 0) {
      blocks = matches;
      break;
    }
  }

  let questionContent = "";
  let opAuthor = "";
  const replies: ThreadReply[] = [];
  const seenSigs = new Set<string>();

  blocks.forEach((blk, idx) => {
    // Extract inner postmessage/line_content if tbody matched
    const innerM =
      blk.match(/<td[^>]*id=["']postmessage_\d+["'][^>]*>([\s\S]*?)<\/td>/i) ||
      blk.match(/<td[^>]*class=["'][^"']*line_content[^"']*["'][^>]*>([\s\S]*?)<\/td>/i) ||
      blk.match(/<div[^>]*class=["'][^"']*t_fsz[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const txt = stripHtmlToText(innerM ? innerM[1] : blk);
    const sig = txt.replace(/\s+/g, "").slice(0, 80);
    if (!sig || seenSigs.has(sig)) return;
    seenSigs.add(sig);

    const authM = blk.match(/<a[^>]*href=["'][^"']*uid=\d+[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const author = authM ? stripHtmlToText(authM[1]).slice(0, 24) : "";

    if (idx === 0 && !questionContent) {
      questionContent = txt.slice(0, 2000);
      opAuthor = author;
      return;
    }
    if (isMeaningfulReply(txt, 10)) {
      replies.push({
        floor_number: replies.length + 2,
        floor_label: `${replies.length + 2}楼`,
        author,
        content: txt.slice(0, 2600),
        votes: blk.includes("最佳") || blk.includes("应助") ? "应助回帖" : "",
        direct_url: url,
      });
    }
  });

  if (questionContent && ((replies.length === 0 && isMeaningfulReply(questionContent, 12)) || (replies.length < 2 && questionContent.length >= 80))) {
    replies.unshift({
      floor_number: 1,
      floor_label: "主帖经验整理",
      author: opAuthor,
      content: questionContent,
      votes: "",
      direct_url: url,
    });
  }

  return { title, opAuthor, questionContent, replies: replies.slice(0, 6) };
}

export async function collectMuchongFast(
  forum: ForumConfig,
  queryVariants: string[],
  overfetchLimit = 8,
  queryPlan?: QueryPlan | null,
  cookieHeader = ""
): Promise<{ threads: CollectedThread[]; note: string }> {
  const nativeQs: string[] = [];
  for (const q of queryVariants.slice(0, 3)) {
    const clean = q.trim();
    if (clean && !nativeQs.includes(clean)) nativeQs.push(clean);
    if (clean.includes("扣式电池")) {
      const alt = clean.replace(/扣式电池/g, "纽扣电池");
      if (!nativeQs.includes(alt)) nativeQs.push(alt);
    }
  }
  if (nativeQs.length === 0) return { threads: [], note: "未生成有效检索词" };

  const headers: Record<string, string> = {
    "User-Agent": UA,
    "Accept-Language": "zh-CN,zh;q=0.9",
  };
  if (cookieHeader) headers.Cookie = cookieHeader;

  const scoredUrls = new Map<string, number>();
  // Run native GBK search queries in PARALLEL for 2-3x faster Muchong discovery!
  const searchPages = await Promise.all(
    nativeQs.slice(0, 3).map(async (q) => {
      const gbk = encodeGbkUrl(q);
      const searchUrl = `https://muchong.com/bbs/search.php?wd=${gbk}&type=thread`;
      return await fetchTextWithEncoding(searchUrl, headers, 7500);
    })
  );

  for (const page of searchPages) {
    if (!page || page.status !== 200) continue;

    const linkRe = /<a[^>]*href=["']([^"']*\/t-\d+[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
    for (const m of page.html.matchAll(linkRe)) {
      const rawHref = m[1].startsWith("http") ? m[1] : `https://muchong.com${m[1].startsWith("/") ? "" : "/"}${m[1]}`;
      const canon = normalizeCanonicalThreadUrl(rawHref);
      const t = stripHtmlToText(m[2]);
      if (!t || t.length < 6) continue;
      if (MUCHONG_AD_NOISE.some((ad) => t.includes(ad))) continue;
      if (!isCandidateTitlePromising(t, queryPlan)) continue;

      let sc = 10;
      const tl = t.toLowerCase();
      for (const s of queryPlan?.subject_anchors || []) {
        if (s && tl.includes(s.toLowerCase())) sc += 15;
      }
      for (const tp of queryPlan?.topic_anchors || []) {
        if (tp && tl.includes(tp.toLowerCase())) sc += 15;
      }
      scoredUrls.set(canon, Math.max(scoredUrls.get(canon) ?? -99, sc));
    }
  }

  const rankedUrls = Array.from(scoredUrls.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, overfetchLimit + 4)
    .map(([u]) => u);

  if (rankedUrls.length === 0) {
    return { threads: [], note: "小木虫暂未命中与当前问题匹配的原帖" };
  }

  // Fetch threads in parallel (batches of 6 for high-quota speed!)
  const results: CollectedThread[] = [];
  for (let i = 0; i < rankedUrls.length && results.length < overfetchLimit; i += 6) {
    const chunk = rankedUrls.slice(i, i + 6);
    const fetched = await Promise.all(
      chunk.map(async (u) => {
        const res = await fetchTextWithEncoding(u, headers, 7000);
        if (!res || res.status !== 200) return null;
        const parsed = parseMuchongHtml(res.html, res.url);
        if (!isCandidateTitlePromising(parsed.title, queryPlan) || parsed.replies.length === 0) return null;
        return {
          forum_id: forum.id,
          forum_name: forum.name,
          title: parsed.title,
          url: res.url,
          author: parsed.opAuthor,
          question_content: parsed.questionContent,
          replies: parsed.replies,
        } satisfies CollectedThread;
      })
    );
    for (const item of fetched) {
      if (item && results.length < overfetchLimit) results.push(item);
    }
  }

  return {
    threads: results,
    note: results.length > 0 ? "" : "小木虫候选帖未提取到有效技术回帖",
  };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 7000
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function isBlockedPrivateHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return true;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      h === "localhost" ||
      h === "0.0.0.0" ||
      h === "::1" ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// 2. Reddit Pure-HTTP JSON Collector
// ---------------------------------------------------------------------------

export async function searchRedditForum(
  forum: ForumConfig,
  enQueries: string[],
  overfetchLimit = 8,
  queryPlan?: QueryPlan | null
): Promise<{ threads: CollectedThread[]; note: string }> {
  const baseClean = forum.base_url.replace(/\/$/, "");
  const isSubreddit = /\/r\/[^/]+/i.test(baseClean);
  const tmpl =
    forum.search_url_template ||
    `${baseClean}/search.json?q={query}${isSubreddit ? "&restrict_sr=on" : ""}&sort=relevance`;
  const headers = { "User-Agent": REDDIT_UA, Accept: "application/json" };
  const collected: CollectedThread[] = [];
  const seen = new Set<string>();

  const rqList = enQueries.slice(0, 3);
  const perQueryCap = Math.max(8, Math.ceil(overfetchLimit / Math.max(1, rqList.length)) + 4);
  for (const rq of rqList) {
    if (collected.length >= overfetchLimit) break;
    const primaryUrl = tmpl.replace("{query}", encodeURIComponent(rq)) + (tmpl.includes("limit=") ? "" : "&limit=30");
    try {
      let r = await fetchWithTimeout(primaryUrl, { headers }, 6500);
      if (!r.ok && primaryUrl.includes("www.reddit.com")) {
        r = await fetchWithTimeout(primaryUrl.replace("www.reddit.com", "old.reddit.com"), { headers }, 6500);
      }
      if (!r.ok) continue;
      const data = (await r.json()) as { data?: { children?: Array<{ data?: Record<string, unknown> }> } };
      const children = data?.data?.children || [];
      const permalinks: Array<{ title: string; url: string; author: string; selftext: string }> = [];
      for (const ch of children) {
        const cd = ch.data || {};
        const title = String(cd.title || "");
        const permalink = String(cd.permalink || "");
        if (!permalink || !isCandidateTitlePromising(title, queryPlan)) continue;
        const fullUrl = `https://www.reddit.com${permalink}`;
        if (seen.has(fullUrl)) continue;
        seen.add(fullUrl);
        permalinks.push({
          title,
          url: fullUrl,
          author: String(cd.author || ""),
          selftext: cleanText(String(cd.selftext || "")),
        });
        const isLastRq = rq === rqList[rqList.length - 1];
        const qCap = isLastRq
          ? Math.max(4, overfetchLimit - collected.length)
          : Math.min(perQueryCap, Math.max(4, overfetchLimit - collected.length));
        if (permalinks.length >= qCap) break;
      }

      const topForComments = permalinks.slice(0, Math.min(4, overfetchLimit));
      const restPosts = permalinks.slice(topForComments.length, Math.max(0, overfetchLimit - collected.length));
      const fetched = await Promise.all(
        topForComments.map(async (pl) => {
          try {
            const jUrl = `${pl.url.replace(/\/$/, "")}.json?limit=12&sort=top`;
            let tr = await fetchWithTimeout(jUrl, { headers }, 6500);
            if (!tr.ok && jUrl.includes("www.reddit.com")) {
              tr = await fetchWithTimeout(jUrl.replace("www.reddit.com", "old.reddit.com"), { headers }, 6500);
            }
            if (!tr.ok) return null;
            const arr = (await tr.json()) as Array<{ data?: { children?: Array<{ kind?: string; data?: Record<string, unknown> }> } }>;
            const comms = arr?.[1]?.data?.children || [];
            const replies: ThreadReply[] = [];
            for (const c of comms) {
              if (c.kind !== "t1") continue;
              const cd = c.data || {};
              const body = cleanText(String(cd.body || ""));
              const author = String(cd.author || "");
              if (!body || body === "[deleted]" || body === "[removed]" || author.toLowerCase() === "automoderator") continue;
              if (!isMeaningfulReply(body, 15)) continue;
              replies.push({
                floor_number: replies.length + 1,
                floor_label: `Comment #${replies.length + 1}`,
                author: author ? `u/${author}` : "",
                content: body.slice(0, 2600),
                votes: cd.score ? `↑ ${cd.score}` : "",
                direct_url: cd.permalink ? `https://www.reddit.com${cd.permalink}` : pl.url,
              });
              if (replies.length >= 5) break;
            }
            if (replies.length === 0 && pl.selftext.length >= 30) {
              replies.push({
                floor_number: 1,
                floor_label: "OP Post",
                author: pl.author ? `u/${pl.author}` : "",
                content: pl.selftext.slice(0, 2600),
                votes: "",
                direct_url: pl.url,
              });
            }
            if (replies.length === 0) return null;
            return {
              forum_id: forum.id,
              forum_name: forum.name,
              title: pl.title,
              url: pl.url,
              author: pl.author ? `u/${pl.author}` : "",
              question_content: pl.selftext.slice(0, 1600),
              replies,
            } satisfies CollectedThread;
          } catch {
            return null;
          }
        })
      );
      for (const it of fetched) {
        if (it && collected.length < overfetchLimit) collected.push(it);
      }
      for (const pl of restPosts) {
        if (collected.length >= overfetchLimit) break;
        const body = pl.selftext.length >= 20 ? pl.selftext.slice(0, 2200) : pl.title;
        collected.push({
          forum_id: forum.id,
          forum_name: forum.name,
          title: pl.title,
          url: pl.url,
          author: pl.author ? `u/${pl.author}` : "",
          question_content: pl.selftext.slice(0, 1200),
          replies: [
            {
              floor_number: 1,
              floor_label: "OP Post",
              author: pl.author ? `u/${pl.author}` : "",
              content: body,
              votes: "",
              direct_url: pl.url,
            },
          ],
        });
      }
    } catch {
      continue;
    }
  }

  // Fallback when Reddit blocks datacenter IPs (HTTP 403): site-scoped discovery!
  if (collected.length === 0 && enQueries.length > 0) {
    const subMatch = baseClean.match(/reddit\.com(\/r\/[^/?#]+)/i);
    const scopeHost = subMatch ? `reddit.com${subMatch[1]}` : "reddit.com";
    const hits = await discoverSiteCandidatesViaSearchEngines(scopeHost, enQueries[0], Math.min(20, overfetchLimit));
    for (const h of hits) {
      if (collected.length >= overfetchLimit) break;
      if (!h.snippet && h.title.length < 8) continue;
      collected.push({
        forum_id: forum.id,
        forum_name: forum.name,
        title: h.title,
        url: h.url,
        author: "",
        question_content: "",
        replies: [
          {
            floor_number: 1,
            floor_label: "Reddit 索引摘要",
            author: "",
            content: h.snippet || h.title,
            votes: "",
            direct_url: h.url,
          },
        ],
      });
    }
  }

  return {
    threads: collected,
    note: collected.length > 0 ? "" : "该英文社区未命中与当前问题相关的讨论帖",
  };
}

// ---------------------------------------------------------------------------
// 3. Zhihu Pure-HTTP Fallback (When Visitor Didn't Use Companion Extension)
// ---------------------------------------------------------------------------

export async function collectZhihuHttpFallback(
  forum: ForumConfig,
  queries: string[],
  overfetchLimit = 8,
  queryPlan?: QueryPlan | null,
  cookieHeader = ""
): Promise<{ threads: CollectedThread[]; note: string }> {
  if (!cookieHeader) {
    return {
      threads: [],
      note: "请安装浏览器伴侣扩展 v2.0.0 并在数据源页同步您的知乎登录态，即可在本机后台静默全量抓取知乎回答与专栏",
    };
  }
  const headers: Record<string, string> = {
    "User-Agent": UA,
    "Accept-Language": "zh-CN,zh;q=0.9",
    Referer: "https://www.zhihu.com/",
    Cookie: cookieHeader,
  };
  const threads: CollectedThread[] = [];
  const seen = new Set<string>();

  for (const q of queries.slice(0, 3)) {
    if (threads.length >= overfetchLimit) break;
    const offsets = overfetchLimit > 12 ? [0, 20] : [0];
    for (const off of offsets) {
      if (threads.length >= overfetchLimit) break;
      try {
        const api = `https://www.zhihu.com/api/v4/search_v3?t=general&q=${encodeURIComponent(q)}&offset=${off}&limit=20`;
        const r = await fetchWithTimeout(api, { headers }, 6000);
        if (!r.ok) break;
        const data = (await r.json()) as { data?: Array<{ object?: Record<string, unknown> }> };
        const items = data?.data || [];
        if (items.length === 0) break;
        for (const entry of items) {
          const obj = entry.object || {};
          const otype = String(obj.type || "");
          let normUrl = "";
          let title = "";
          if (otype === "answer") {
            const qObj = (obj.question || {}) as Record<string, unknown>;
            if (!qObj.id) continue;
            normUrl = `https://www.zhihu.com/question/${qObj.id}`;
            title = stripHtmlToText(String(qObj.name || ""));
          } else if (otype === "article") {
            if (!obj.id) continue;
            normUrl = `https://zhuanlan.zhihu.com/p/${obj.id}`;
            title = stripHtmlToText(String(obj.title || ""));
          } else {
            continue;
          }
          if (seen.has(normUrl) || !isCandidateTitlePromising(title, queryPlan)) continue;
          const body = stripHtmlToText(String(obj.content || obj.excerpt || ""));
          if (!isMeaningfulReply(body, 24)) continue;
          seen.add(normUrl);
          const author = String(((obj.author || {}) as Record<string, unknown>).name || "");
          const votes = obj.voteup_count ? `赞同 ${obj.voteup_count}` : "";
          threads.push({
            forum_id: forum.id,
            forum_name: forum.name,
            title,
            url: normUrl,
            author,
            question_content: "",
            replies: [
              {
                floor_number: 1,
                floor_label: otype === "article" ? "专栏全文" : "回答 #1",
                author,
                content: body.slice(0, 3800),
                votes,
                direct_url: normUrl,
              },
            ],
          });
          if (threads.length >= overfetchLimit) break;
        }
      } catch {
        break;
      }
    }
  }

  return {
    threads,
    note:
      threads.length > 0
        ? ""
        : "知乎云端接口受签名限制，请确认已启用浏览器伴侣扩展 v2.0.0（将在您本机后台静默助采知乎高赞全文）",
  };
}

// ---------------------------------------------------------------------------
// 4. Single-URL Direct Collector (/api/collect-url)
// ---------------------------------------------------------------------------

export async function collectSingleThreadUrl(
  targetUrl: string,
  forumHint = "",
  cookieHeader = ""
): Promise<{ thread?: CollectedThread; error?: string }> {
  if (isBlockedPrivateHost(targetUrl)) {
    return { error: "不允许抓取内网或本机地址，请输入公开可访问的 https:// 论坛帖链接" };
  }
  let host = "";
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return { error: "网址格式无效" };
  }

  const headers: Record<string, string> = {
    "User-Agent": UA,
    "Accept-Language": "zh-CN,zh;q=0.9",
  };
  if (cookieHeader) headers.Cookie = cookieHeader;

  if (host.includes("muchong.com")) {
    const res = await fetchTextWithEncoding(targetUrl, headers, 8000);
    if (!res || res.status !== 200) return { error: "未能访问该小木虫帖子" };
    const parsed = parseMuchongHtml(res.html, res.url);
    if (parsed.replies.length === 0) return { error: "未能提取到小木虫正文或回帖" };
    return {
      thread: {
        forum_name: forumHint || "小木虫",
        title: parsed.title,
        url: res.url,
        author: parsed.opAuthor,
        question_content: parsed.questionContent,
        replies: parsed.replies,
      },
    };
  }

  if (host.includes("reddit.com")) {
    try {
      const clean = targetUrl.split("?")[0].replace(/\/$/, "");
      const tr = await fetchWithTimeout(`${clean}.json?limit=15&sort=top`, { headers: { "User-Agent": REDDIT_UA, Accept: "application/json" } }, 7000);
      if (!tr.ok) return { error: `Reddit 返回 HTTP ${tr.status}` };
      const arr = (await tr.json()) as Array<{ data?: { children?: Array<{ kind?: string; data?: Record<string, unknown> }> } }>;
      const post = arr?.[0]?.data?.children?.[0]?.data || {};
      const title = String(post.title || clean);
      const qBody = cleanText(String(post.selftext || ""));
      const comms = arr?.[1]?.data?.children || [];
      const replies: ThreadReply[] = [];
      for (const c of comms) {
        if (c.kind !== "t1") continue;
        const cd = c.data || {};
        const body = cleanText(String(cd.body || ""));
        if (!isMeaningfulReply(body, 15)) continue;
        replies.push({
          floor_number: replies.length + 1,
          floor_label: `Comment #${replies.length + 1}`,
          author: cd.author ? `u/${cd.author}` : "",
          content: body.slice(0, 2800),
          votes: cd.score ? `↑ ${cd.score}` : "",
          direct_url: targetUrl,
        });
        if (replies.length >= 6) break;
      }
      if (replies.length === 0 && qBody) {
        replies.push({ floor_number: 1, floor_label: "OP Post", author: String(post.author || ""), content: qBody, votes: "", direct_url: targetUrl });
      }
      return {
        thread: {
          forum_name: forumHint || "Reddit",
          title,
          url: targetUrl,
          author: String(post.author || ""),
          question_content: qBody,
          replies,
        },
      };
    } catch (e) {
      return { error: `解析 Reddit 失败: ${String(e)}` };
    }
  }

  // Generic HTML article/post extractor
  const res = await fetchTextWithEncoding(targetUrl, headers, 8000);
  if (!res || res.status !== 200) return { error: "未能抓取该网页，请检查链接或是否需要登录态" };
  const tMatch = res.html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || res.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = tMatch ? stripHtmlToText(tMatch[1]) : targetUrl;
  const body = extractMainArticleText(res.html).slice(0, 4200);
  if (body.length < 30) return { error: "未能从该页面提取到有效正文内容" };
  return {
    thread: {
      forum_name: forumHint || host.replace(/^www\./, ""),
      title,
      url: res.url,
      author: "",
      question_content: "",
      replies: [{ floor_number: 1, floor_label: "正文摘录", author: "", content: body, votes: "", direct_url: res.url }],
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Universal Any-Website Custom Source Collector (we-can-find core!)
// ---------------------------------------------------------------------------

function normalizeHostBase(h: string): string {
  return h.toLowerCase().replace(/^www\./, "");
}

function isSameSourceHost(candidateUrl: string, targetHost: string): boolean {
  try {
    const ch = normalizeHostBase(new URL(candidateUrl).hostname);
    const th = normalizeHostBase(targetHost);
    return ch === th || ch.endsWith(`.${th}`);
  } catch {
    return false;
  }
}

function unwrapSearchRedirectUrl(rawHref: string): string {
  const s = decodeHtmlEntities(rawHref || "").trim();
  if (!s) return "";
  try {
    if (s.includes("duckduckgo.com/l/?") || s.startsWith("//duckduckgo.com/l/?")) {
      const full = s.startsWith("//") ? `https:${s}` : s;
      const u = new URL(full);
      const uddg = u.searchParams.get("uddg");
      if (uddg) return uddg;
    }
  } catch {
    // fall through
  }
  if (s.startsWith("http://") || s.startsWith("https://")) return s;
  return "";
}

function parseJsonSearchResults(
  rawJson: unknown,
  baseOrigin: string,
  forum: ForumConfig,
  limit: number
): CollectedThread[] {
  const out: CollectedThread[] = [];
  if (!rawJson || typeof rawJson !== "object") return out;
  const root = rawJson as Record<string, unknown>;
  const listCandidates: unknown[] = [];
  if (Array.isArray(rawJson)) {
    listCandidates.push(...rawJson);
  } else {
    for (const k of ["items", "hits", "results", "topics", "posts", "data", "articles"]) {
      if (Array.isArray(root[k])) {
        listCandidates.push(...(root[k] as unknown[]));
        break;
      }
    }
    const qObj = root.query as Record<string, unknown> | undefined;
    if (listCandidates.length === 0 && qObj && Array.isArray(qObj.search)) {
      listCandidates.push(...qObj.search);
    }
  }

  for (const item of listCandidates) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    const title = stripHtmlToText(String(it.title || it.full_name || it.name || it.fancy_title || "")).slice(0, 180);
    let itemUrl = String(it.html_url || it.url || it.link || it.permalink || "").trim();
    if (itemUrl && itemUrl.startsWith("/")) itemUrl = `${baseOrigin}${itemUrl}`;
    if (!itemUrl && it.objectID && baseOrigin.includes("ycombinator")) {
      itemUrl = `https://news.ycombinator.com/item?id=${it.objectID}`;
    }
    if (!title || !itemUrl || !/^https?:\/\//i.test(itemUrl)) continue;
    const snippet = stripHtmlToText(
      String(it.body || it.description || it.snippet || it.excerpt || it.story_text || it.blurb || "")
    ).slice(0, 2600);
    const author = String(
      it.author ||
        (it.owner as Record<string, unknown> | undefined)?.login ||
        (it.user as Record<string, unknown> | undefined)?.login ||
        ""
    );
    out.push({
      forum_id: forum.id,
      forum_name: forum.name,
      title,
      url: itemUrl,
      author,
      question_content: "",
      replies: [
        {
          floor_number: 1,
          floor_label: "检索结果",
          author,
          content: snippet || title,
          votes:
            it.stargazers_count !== undefined
              ? `★ ${it.stargazers_count}`
              : it.points !== undefined
              ? `↑ ${it.points}`
              : it.score !== undefined
              ? `↑ ${it.score}`
              : "",
          direct_url: itemUrl,
        },
      ],
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function collectWikipediaSource(
  forum: ForumConfig,
  host: string,
  queries: string[],
  limit: number
): Promise<{ threads: CollectedThread[]; note: string }> {
  const threads: CollectedThread[] = [];
  const seen = new Set<string>();
  const apiBase = `https://${host}/w/api.php`;
  const headers = { "User-Agent": REDDIT_UA, Accept: "application/json" };
  for (const q of queries.slice(0, 2)) {
    if (threads.length >= limit) break;
    try {
      const sUrl = `${apiBase}?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${Math.min(25, limit + 4)}&format=json`;
      const r = await fetchWithTimeout(sUrl, { headers }, 6500);
      if (!r.ok) continue;
      const data = (await r.json()) as { query?: { search?: Array<{ pageid?: number; title?: string; snippet?: string }> } };
      const hits = data?.query?.search || [];
      // MediaWiki prop=extracts accepts up to 20 pageids per request
      const pageIds = hits.map((h) => h.pageid).filter((id): id is number => typeof id === "number").slice(0, Math.min(20, limit));
      const extractMap = new Map<number, string>();
      if (pageIds.length > 0) {
        const eUrl = `${apiBase}?action=query&prop=extracts&explaintext=1&exchars=1800&pageids=${pageIds.join("|")}&format=json`;
        const er = await fetchWithTimeout(eUrl, { headers }, 6500);
        if (er.ok) {
          const ed = (await er.json()) as { query?: { pages?: Record<string, { pageid?: number; extract?: string }> } };
          for (const p of Object.values(ed?.query?.pages || {})) {
            if (p.pageid && p.extract) extractMap.set(p.pageid, cleanText(p.extract));
          }
        }
      }
      for (const h of hits) {
        if (!h.title || !h.pageid) continue;
        const pageUrl = `https://${host}/wiki/${encodeURIComponent(h.title.replace(/ /g, "_"))}`;
        if (seen.has(pageUrl)) continue;
        seen.add(pageUrl);
        const body = extractMap.get(h.pageid) || stripHtmlToText(h.snippet || "");
        if (!body) continue;
        threads.push({
          forum_id: forum.id,
          forum_name: forum.name,
          title: h.title,
          url: pageUrl,
          author: "Wikipedia",
          question_content: "",
          replies: [
            {
              floor_number: 1,
              floor_label: "词条摘要",
              author: "Wikipedia",
              content: body.slice(0, 2800),
              votes: "",
              direct_url: pageUrl,
            },
          ],
        });
        if (threads.length >= limit) break;
      }
    } catch {
      continue;
    }
  }
  return { threads, note: threads.length ? "" : "Wikipedia 暂未检索到匹配词条" };
}

async function collectStackExchangeSource(
  forum: ForumConfig,
  host: string,
  queries: string[],
  limit: number
): Promise<{ threads: CollectedThread[]; note: string }> {
  const siteKey = host.replace(/^www\./, "").replace(/\.com$/, "").replace(/\.stackexchange$/, "");
  const threads: CollectedThread[] = [];
  const seen = new Set<string>();
  const headers = { "User-Agent": REDDIT_UA, Accept: "application/json" };

  // Build progressive queries: full query + shorter 2-3 word core fallback (SO `q=` is strict AND!)
  const tryQueries: string[] = [];
  for (const q of queries.slice(0, 2)) {
    const clean = q.trim();
    if (clean && !tryQueries.includes(clean)) tryQueries.push(clean);
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length >= 4) {
      const shorter = words.slice(0, 3).join(" ");
      if (!tryQueries.includes(shorter)) tryQueries.push(shorter);
    }
    if (words.length >= 3) {
      const shortest = words.slice(0, 2).join(" ");
      if (!tryQueries.includes(shortest)) tryQueries.push(shortest);
    }
  }

  for (const q of tryQueries.slice(0, 3)) {
    if (threads.length >= limit) break;
    try {
      const api = `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&site=${encodeURIComponent(siteKey)}&q=${encodeURIComponent(q)}&pagesize=${Math.min(30, limit + 4)}&filter=withbody`;
      const r = await fetchWithTimeout(api, { headers }, 7000);
      if (!r.ok) continue;
      const data = (await r.json()) as {
        items?: Array<{
          question_id?: number;
          title?: string;
          link?: string;
          body?: string;
          score?: number;
          answer_count?: number;
          owner?: { display_name?: string };
        }>;
      };
      for (const it of data?.items || []) {
        if (!it.link || !it.title || seen.has(it.link)) continue;
        seen.add(it.link);
        const body = stripHtmlToText(it.body || "").slice(0, 2600);
        const author = decodeHtmlEntities(it.owner?.display_name || "");
        threads.push({
          forum_id: forum.id,
          forum_name: forum.name,
          title: decodeHtmlEntities(it.title),
          url: it.link,
          author,
          question_content: "",
          replies: [
            {
              floor_number: 1,
              floor_label: `问题与讨论 (${it.answer_count || 0} 回答)`,
              author,
              content: body || decodeHtmlEntities(it.title),
              votes: it.score !== undefined ? `↑ ${it.score}` : "",
              direct_url: it.link,
            },
          ],
        });
        if (threads.length >= limit) break;
      }
      if (threads.length > 0) break;
    } catch {
      continue;
    }
  }
  if (threads.length === 0 && tryQueries.length > 0) {
    const hits = await discoverSiteCandidatesViaSearchEngines(`${host}/questions`, tryQueries[0], Math.min(20, limit + 2));
    for (const h of hits) {
      if (threads.length >= limit) break;
      if (seen.has(h.url)) continue;
      seen.add(h.url);
      threads.push({
        forum_id: forum.id,
        forum_name: forum.name,
        title: h.title.replace(/\s*-\s*Stack Overflow$/i, "").trim(),
        url: h.url,
        author: "",
        question_content: "",
        replies: [
          {
            floor_number: 1,
            floor_label: "问答摘要",
            author: "",
            content: h.snippet || h.title,
            votes: "",
            direct_url: h.url,
          },
        ],
      });
    }
  }
  return { threads, note: threads.length ? "" : `${forum.name} 暂未检索到匹配问答` };
}

async function collectArxivSource(
  forum: ForumConfig,
  queries: string[],
  limit: number
): Promise<{ threads: CollectedThread[]; note: string }> {
  const threads: CollectedThread[] = [];
  const seen = new Set<string>();
  const headers = { "User-Agent": REDDIT_UA };
  for (const q of queries.slice(0, 2)) {
    if (threads.length >= limit) break;
    const api = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(q)}&start=0&max_results=${Math.min(30, limit + 4)}`;
    const res = await fetchTextWithEncoding(api, headers, 7500);
    if (!res || res.status !== 200) continue;
    const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
    for (const m of res.html.matchAll(entryRe)) {
      const blk = m[1];
      const idM = blk.match(/<id>([\s\S]*?)<\/id>/i);
      const tM = blk.match(/<title>([\s\S]*?)<\/title>/i);
      const sM = blk.match(/<summary>([\s\S]*?)<\/summary>/i);
      const auths = Array.from(blk.matchAll(/<name>([\s\S]*?)<\/name>/gi)).map((a) => cleanText(a[1])).slice(0, 4);
      const link = cleanText(idM?.[1] || "");
      const title = cleanText(tM?.[1] || "");
      const summary = cleanText(sM?.[1] || "");
      if (!link || !title || seen.has(link)) continue;
      seen.add(link);
      threads.push({
        forum_id: forum.id,
        forum_name: forum.name,
        title,
        url: link,
        author: auths.join(", "),
        question_content: "",
        replies: [
          {
            floor_number: 1,
            floor_label: "arXiv 论文摘要",
            author: auths.join(", "),
            content: summary.slice(0, 2800),
            votes: "",
            direct_url: link,
          },
        ],
      });
      if (threads.length >= limit) break;
    }
  }
  return { threads, note: threads.length ? "" : "arXiv 暂未检索到匹配论文" };
}

async function discoverSiteCandidatesViaSearchEngines(
  host: string,
  query: string,
  limit: number
): Promise<Array<{ url: string; title: string; snippet: string }>> {
  const candidates: Array<{ url: string; title: string; snippet: string }> = [];
  const seen = new Set<string>();
  const cleanHost = host.split("/")[0];
  const siteQ = `site:${host.includes("/") ? host.replace(/^www\./, "") : normalizeHostBase(cleanHost)} ${query}`;
  const headers = { "User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" };

  const [ddgRes, bingRes] = await Promise.all([
    fetchTextWithEncoding(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(siteQ)}`, headers, 6500),
    fetchTextWithEncoding(`https://www.bing.com/search?q=${encodeURIComponent(siteQ)}&format=rss`, headers, 6500),
  ]);

  // Parse Bing RSS items first (clean structured XML!)
  if (bingRes && bingRes.status === 200 && bingRes.html.includes("<item>")) {
    const itemRe = /<item>([\s\S]*?)<\/item>/gi;
    for (const m of bingRes.html.matchAll(itemRe)) {
      const blk = m[1];
      const lM = blk.match(/<link>([\s\S]*?)<\/link>/i);
      const tM = blk.match(/<title>([\s\S]*?)<\/title>/i);
      const dM = blk.match(/<description>([\s\S]*?)<\/description>/i);
      const u = decodeHtmlEntities(lM?.[1] || "").trim();
      if (!u || seen.has(u) || isBlockedPrivateHost(u) || !isSameSourceHost(u, cleanHost)) continue;
      seen.add(u);
      candidates.push({
        url: u,
        title: stripHtmlToText(tM?.[1] || u),
        snippet: stripHtmlToText(dM?.[1] || ""),
      });
      if (candidates.length >= limit) break;
    }
  }

  // Supplement with DuckDuckGo HTML results
  if (candidates.length < limit && ddgRes && ddgRes.status === 200) {
    const resRe = /<a[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    for (const m of ddgRes.html.matchAll(resRe)) {
      const u = unwrapSearchRedirectUrl(m[1]);
      if (!u || seen.has(u) || isBlockedPrivateHost(u) || !isSameSourceHost(u, cleanHost)) continue;
      seen.add(u);
      candidates.push({
        url: u,
        title: stripHtmlToText(m[2] || u),
        snippet: "",
      });
      if (candidates.length >= limit) break;
    }
  }

  return candidates;
}

function extractBalancedJsonFromHtml(text: string, marker: string): Record<string, unknown> | null {
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const start = text.indexOf("{", idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  const limit = Math.min(text.length, start + 1_500_000);
  for (let i = start; i < limit; i++) {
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
          return JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function collectBilibiliSource(
  forum: ForumConfig,
  queries: string[],
  limit: number,
  cookieHeader = ""
): Promise<{ threads: CollectedThread[]; note: string }> {
  const threads: CollectedThread[] = [];
  const seen = new Set<string>();
  const headers: Record<string, string> = {
    "User-Agent": UA,
    Referer: "https://search.bilibili.com/",
    Accept: "application/json",
  };
  if (cookieHeader) headers.Cookie = cookieHeader;

  let hitRateLimit = false;
  let commentEnriched = 0;
  const qList = queries.slice(0, 3);
  const perQueryQuota = Math.max(8, Math.ceil(limit / Math.max(1, qList.length)) + 4);

  const fetchBiliCloudPage = async (q: string, pg: number, quotaForCall: number) => {
    try {
      const api = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(q)}&page=${pg}&page_size=${Math.min(30, Math.max(15, quotaForCall + 4))}`;
      const r = await fetchWithTimeout(api, { headers }, 6500);
      if (r.status === 412) {
        hitRateLimit = true;
        return;
      }
      if (!r.ok) return;
      const data = (await r.json()) as {
        code?: number;
        data?: {
          result?: Array<{
            bvid?: string;
            aid?: number;
            title?: string;
            description?: string;
            author?: string;
            duration?: string;
            play?: number;
            favorites?: number;
            tag?: string;
          }>;
        };
      };
      if (data.code === -412) {
        hitRateLimit = true;
        return;
      }
      const freshItems: NonNullable<NonNullable<typeof data.data>["result"]> = [];
      for (const v of data?.data?.result || []) {
        if (!v.bvid) continue;
        const url = `https://www.bilibili.com/video/${v.bvid}`;
        if (seen.has(url)) continue;
        seen.add(url);
        freshItems.push(v);
        if (freshItems.length >= quotaForCall) break;
      }
      const enriched = await Promise.all(
        freshItems.map(async (v) => {
          const url = `https://www.bilibili.com/video/${v.bvid}`;
          const title = stripHtmlToText(v.title || v.bvid || "");
          const desc = stripHtmlToText(v.description || "");
          const author = String(v.author || "");
          const metaLine = [
            author ? `UP主：${author}` : "",
            v.duration ? `时长：${v.duration}` : "",
            v.play ? `播放：${v.play}` : "",
            v.tag ? `标签：${v.tag}` : "",
          ]
            .filter(Boolean)
            .join(" | ");
          const replies: ThreadReply[] = [
            {
              floor_number: 1,
              floor_label: "视频简介与信息",
              author,
              content: `${metaLine}\n${desc || title}`.slice(0, 2200),
              votes: v.favorites ? `收藏 ${v.favorites}` : "",
              direct_url: url,
            },
          ];
          if (v.aid && commentEnriched < 8) {
            commentEnriched++;
            try {
              const rr = await fetchWithTimeout(
                `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${v.aid}&mode=3&ps=5`,
                { headers },
                4500
              );
              if (rr.ok) {
                const rj = (await rr.json()) as {
                  code?: number;
                  data?: { replies?: Array<{ content?: { message?: string }; member?: { uname?: string }; like?: number }> };
                };
                for (const c of (rj?.data?.replies || []).slice(0, 4)) {
                  const msg = stripHtmlToText(c.content?.message || "");
                  if (msg.length < 10) continue;
                  replies.push({
                    floor_number: replies.length + 1,
                    floor_label: `热评 #${replies.length}`,
                    author: c.member?.uname || "",
                    content: msg.slice(0, 1200),
                    votes: c.like ? `赞 ${c.like}` : "",
                    direct_url: url,
                  });
                }
              }
            } catch {
              // ignore comments failure
            }
          }
          return {
            forum_id: forum.id,
            forum_name: forum.name,
            title,
            url,
            author,
            question_content: desc.slice(0, 800),
            replies,
          } satisfies CollectedThread;
        })
      );
      for (const th of enriched) {
        if (th && threads.length < limit) threads.push(th);
      }
    } catch {
      // ignore page error
    }
  };

  for (const q of qList) {
    if (hitRateLimit || threads.length >= limit) break;
    await fetchBiliCloudPage(q, 1, perQueryQuota);
  }
  if (!hitRateLimit && threads.length < limit) {
    for (const q of qList.slice(0, 2)) {
      if (hitRateLimit || threads.length >= limit) break;
      await fetchBiliCloudPage(q, 2, Math.max(8, limit - threads.length + 4));
    }
  }

  // Cloud fallback when api.bilibili.com rate-limits datacenter IP (-412): discover BV videos across top 2 queries!
  if (threads.length < Math.min(6, limit) && qList.length > 0) {
    for (const q of qList.slice(0, 2)) {
      if (threads.length >= limit) break;
      const hits = await discoverSiteCandidatesViaSearchEngines("bilibili.com/video", q, Math.min(20, limit + 4));
      for (const h of hits) {
        if (threads.length >= limit) break;
        if (seen.has(h.url)) continue;
        seen.add(h.url);
        threads.push({
          forum_id: forum.id,
          forum_name: forum.name,
          title: h.title.replace(/_哔哩哔哩_bilibili$/i, "").trim(),
          url: h.url,
          author: "",
          question_content: "",
          replies: [
            {
              floor_number: 1,
              floor_label: "B站视频摘要",
              author: "",
              content: h.snippet || h.title,
              votes: "",
              direct_url: h.url,
            },
          ],
        });
      }
    }
  }

  return {
    threads,
    note: threads.length
      ? hitRateLimit
        ? "已通过 B站索引兜底命中视频（安装伴侣扩展 v2.0.0 可解锁完整热评区与免风控直连）"
        : ""
      : hitRateLimit
      ? "B站云端接口触发风控(-412)，请安装伴侣扩展 v2.0.0 并在数据源页同步 B 站登录态，由本机浏览器直连检索"
      : "B站暂未命中匹配视频",
  };
}

async function collectYouTubeSource(
  forum: ForumConfig,
  queries: string[],
  limit: number,
  cookieHeader = ""
): Promise<{ threads: CollectedThread[]; note: string }> {
  const threads: CollectedThread[] = [];
  const seen = new Set<string>();
  const headers: Record<string, string> = {
    "User-Agent": UA,
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  };
  if (cookieHeader) headers.Cookie = cookieHeader;

  const ytQueries = queries.slice(0, 3);
  const ytPerQuery = Math.max(8, Math.ceil(limit / Math.max(1, ytQueries.length)) + 3);
  let ytWatchEnriched = 0;

  for (const q of ytQueries) {
    if (threads.length >= limit) break;
    const page = await fetchTextWithEncoding(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
      headers,
      7500
    );
    if (!page || page.status !== 200) continue;
    const initData =
      extractBalancedJsonFromHtml(page.html, "var ytInitialData =") ||
      extractBalancedJsonFromHtml(page.html, "ytInitialData =");
    if (!initData) continue;

    const videos: Array<{ vid: string; title: string; author: string; snippet: string; views: string; length: string }> = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object" || videos.length >= ytPerQuery + 6) return;
      if (Array.isArray(node)) {
        for (const el of node) walk(el);
        return;
      }
      const obj = node as Record<string, unknown>;
      if (obj.videoRenderer && typeof obj.videoRenderer === "object") {
        const vr = obj.videoRenderer as Record<string, unknown>;
        const vid = String(vr.videoId || "");
        const titleRuns = ((vr.title as { runs?: Array<{ text?: string }> } | undefined)?.runs || []).map((r) => r.text || "").join("").trim();
        const author = ((vr.ownerText as { runs?: Array<{ text?: string }> } | undefined)?.runs || []).map((r) => r.text || "").join("").trim();
        const snips = (vr.detailedMetadataSnippets as Array<{ snippetText?: { runs?: Array<{ text?: string }> } }> | undefined)?.[0]?.snippetText?.runs || [];
        const snippet = snips.map((r) => r.text || "").join("").trim();
        const views = String((vr.viewCountText as { simpleText?: string } | undefined)?.simpleText || "");
        const length = String((vr.lengthText as { simpleText?: string } | undefined)?.simpleText || "");
        if (vid && titleRuns) videos.push({ vid, title: titleRuns, author, snippet, views, length });
        return;
      }
      for (const val of Object.values(obj)) {
        if (val && typeof val === "object") walk(val);
      }
    };
    walk(initData);

    const freshYt = videos.filter((v) => !seen.has(`https://www.youtube.com/watch?v=${v.vid}`)).slice(0, ytPerQuery);
    const enriched = await Promise.all(
      freshYt.map(async (v) => {
        const url = `https://www.youtube.com/watch?v=${v.vid}`;
        seen.add(url);
        let fullDesc = v.snippet;
        let transcript = "";
        if (ytWatchEnriched < 6) {
          ytWatchEnriched++;
          try {
            const wPage = await fetchTextWithEncoding(url, headers, 5500);
            if (wPage && wPage.status === 200) {
              const pr =
                extractBalancedJsonFromHtml(wPage.html, "var ytInitialPlayerResponse =") ||
                extractBalancedJsonFromHtml(wPage.html, "ytInitialPlayerResponse =");
              const vd = pr?.videoDetails as { shortDescription?: string } | undefined;
              if (vd?.shortDescription) fullDesc = vd.shortDescription.trim();
              const tracks = (
                pr?.captions as {
                  playerCaptionsTracklistRenderer?: {
                    captionTracks?: Array<{ languageCode?: string; baseUrl?: string }>;
                  };
                } | undefined
              )?.playerCaptionsTracklistRenderer?.captionTracks;
              if (ytWatchEnriched <= 3 && Array.isArray(tracks) && tracks.length > 0) {
                const pref =
                  tracks.find((t) => /^zh/i.test(t.languageCode || "")) ||
                  tracks.find((t) => /^en/i.test(t.languageCode || "")) ||
                  tracks[0];
                if (pref?.baseUrl) {
                  const cap = await fetchTextWithEncoding(pref.baseUrl, headers, 4000);
                  if (cap && cap.status === 200) {
                    transcript = stripHtmlToText(cap.html).slice(0, 2200);
                  }
                }
              }
            }
          } catch {
            // keep search metadata
          }
        }
        const metaLine = [v.author ? `频道：${v.author}` : "", v.length ? `时长：${v.length}` : "", v.views].filter(Boolean).join(" | ");
        const replies: ThreadReply[] = [
          {
            floor_number: 1,
            floor_label: "视频简介",
            author: v.author,
            content: `${metaLine}\n${fullDesc || v.title}`.slice(0, 2200),
            votes: v.views,
            direct_url: url,
          },
        ];
        if (transcript.length >= 40) {
          replies.push({
            floor_number: 2,
            floor_label: "视频字幕文本",
            author: v.author,
            content: transcript,
            votes: "",
            direct_url: url,
          });
        }
        return {
          forum_id: forum.id,
          forum_name: forum.name,
          title: v.title,
          url,
          author: v.author,
          question_content: fullDesc.slice(0, 800),
          replies,
        } satisfies CollectedThread;
      })
    );
    for (const th of enriched) {
      if (th && threads.length < limit) threads.push(th);
    }
  }
  if (threads.length === 0 && queries.length > 0) {
    const hits = await discoverSiteCandidatesViaSearchEngines("youtube.com/watch", queries[0], Math.min(20, limit + 2));
    for (const h of hits) {
      if (threads.length >= limit) break;
      if (seen.has(h.url)) continue;
      seen.add(h.url);
      threads.push({
        forum_id: forum.id,
        forum_name: forum.name,
        title: h.title.replace(/\s*-\s*YouTube$/i, "").trim(),
        url: h.url,
        author: "",
        question_content: "",
        replies: [
          {
            floor_number: 1,
            floor_label: "YouTube 视频摘要",
            author: "",
            content: h.snippet || h.title,
            votes: "",
            direct_url: h.url,
          },
        ],
      });
    }
  }
  return {
    threads,
    note: threads.length ? "" : "YouTube 暂未命中匹配视频",
  };
}

export async function collectGenericWebSource(
  forum: ForumConfig,
  queries: string[],
  overfetchLimit = 8,
  queryPlan?: QueryPlan | null,
  cookieHeader = ""
): Promise<{ threads: CollectedThread[]; note: string }> {
  if (!forum.base_url || isBlockedPrivateHost(forum.base_url)) {
    return { threads: [], note: "自定义数据源网址无效或属于受限内网地址" };
  }

  let parsedBase: URL;
  try {
    parsedBase = new URL(forum.base_url);
  } catch {
    return { threads: [], note: "自定义数据源网址格式无效" };
  }

  const host = parsedBase.hostname.toLowerCase();
  const baseOrigin = parsedBase.origin;
  const cleanQueries = queries.map((q) => q.trim()).filter(Boolean).slice(0, 3);
  if (cleanQueries.length === 0) return { threads: [], note: "未生成有效检索词" };

  const headers: Record<string, string> = {
    "User-Agent": UA,
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  };
  if (cookieHeader) headers.Cookie = cookieHeader;

  // 1. User-supplied explicit search_url_template with {query}
  const tpl = (forum.search_url_template || "").trim();
  if (tpl && tpl.includes("{query}")) {
    const candMap = new Map<string, { url: string; title: string; snippet: string }>();
    const directThreads: CollectedThread[] = [];

    for (const q of cleanQueries) {
      const searchUrl = tpl.replace(/\{query\}/g, encodeURIComponent(q));
      if (isBlockedPrivateHost(searchUrl)) continue;
      const page = await fetchTextWithEncoding(searchUrl, headers, 7500);
      if (!page || page.status !== 200) continue;

      if (page.contentType.includes("json") || page.html.trim().startsWith("{") || page.html.trim().startsWith("[")) {
        try {
          const parsed = JSON.parse(page.html);
          const jsThreads = parseJsonSearchResults(parsed, baseOrigin, forum, overfetchLimit);
          for (const th of jsThreads) {
            if (!directThreads.some((x) => x.url === th.url)) directThreads.push(th);
          }
          continue;
        } catch {
          // treat as HTML
        }
      }

      const linkRe = /<a[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      for (const m of page.html.matchAll(linkRe)) {
        const rawHref = decodeHtmlEntities(m[1]).trim();
        let abs = "";
        try {
          abs = new URL(rawHref, page.url).toString();
        } catch {
          continue;
        }
        if (abs === page.url || isBlockedPrivateHost(abs) || !isSameSourceHost(abs, host)) continue;
        if (/\.(css|js|png|jpg|jpeg|gif|svg|ico|woff|pdf|zip)(\?|$)/i.test(abs)) continue;
        const title = stripHtmlToText(m[2]);
        if (!title || title.length < 6 || !isCandidateTitlePromising(title, queryPlan)) continue;
        if (!candMap.has(abs)) {
          candMap.set(abs, { url: abs, title: title.slice(0, 160), snippet: "" });
        }
        if (candMap.size >= overfetchLimit + 6) break;
      }
    }

    if (directThreads.length > 0) {
      return { threads: directThreads.slice(0, overfetchLimit), note: "" };
    }
    if (candMap.size > 0) {
      const allPicked = Array.from(candMap.values()).slice(0, overfetchLimit);
      const deepPicked = allPicked.slice(0, Math.min(8, allPicked.length));
      const restPicked = allPicked.slice(deepPicked.length);
      const fetched = await Promise.all(
        deepPicked.map(async (c) => {
          const res = await fetchTextWithEncoding(c.url, headers, 6500);
          if (!res || res.status !== 200) return null;
          const body = extractMainArticleText(res.html).slice(0, 3200);
          if (body.length < 40) return null;
          const h1M = res.html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
          const bestTitle = h1M ? stripHtmlToText(h1M[1]) || c.title : c.title;
          return {
            forum_id: forum.id,
            forum_name: forum.name,
            title: bestTitle,
            url: res.url,
            author: "",
            question_content: "",
            replies: [
              {
                floor_number: 1,
                floor_label: "页面正文",
                author: "",
                content: body,
                votes: "",
                direct_url: res.url,
              },
            ],
          } satisfies CollectedThread;
        })
      );
      const valid: CollectedThread[] = fetched.filter((x): x is CollectedThread => Boolean(x));
      for (const rc of restPicked) {
        if (valid.length >= overfetchLimit) break;
        valid.push({
          forum_id: forum.id,
          forum_name: forum.name,
          title: rc.title,
          url: rc.url,
          author: "",
          question_content: "",
          replies: [
            {
              floor_number: 1,
              floor_label: "站内检索条目",
              author: "",
              content: rc.snippet || rc.title,
              votes: "",
              direct_url: rc.url,
            },
          ],
        });
      }
      if (valid.length > 0) return { threads: valid, note: "" };
    }
  }

  // 2. Built-in Zero-Config Open API & Video Platform Adapters
  if (host.includes("bilibili.com")) {
    return collectBilibiliSource(forum, cleanQueries, overfetchLimit, cookieHeader);
  }
  if (host.includes("youtube.com") || host.includes("youtu.be")) {
    return collectYouTubeSource(forum, cleanQueries, overfetchLimit, cookieHeader);
  }
  if (host.endsWith("wikipedia.org")) {
    return collectWikipediaSource(forum, host, cleanQueries, overfetchLimit);
  }
  if (
    host.includes("stackoverflow.com") ||
    host.endsWith("stackexchange.com") ||
    host.includes("serverfault.com") ||
    host.includes("superuser.com") ||
    host.includes("askubuntu.com")
  ) {
    return collectStackExchangeSource(forum, host, cleanQueries, overfetchLimit);
  }
  if (host.includes("news.ycombinator.com")) {
    const out: CollectedThread[] = [];
    const seenHn = new Set<string>();
    for (const q of cleanQueries) {
      if (out.length >= overfetchLimit) break;
      try {
        const r = await fetchWithTimeout(
          `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&tags=story&hitsPerPage=${Math.min(30, overfetchLimit)}`,
          { headers: { "User-Agent": REDDIT_UA } },
          6500
        );
        if (r.ok) {
          for (const th of parseJsonSearchResults(await r.json(), "https://news.ycombinator.com", forum, overfetchLimit)) {
            if (!seenHn.has(th.url)) {
              seenHn.add(th.url);
              out.push(th);
            }
          }
        }
      } catch {
        // continue
      }
    }
    return { threads: out.slice(0, overfetchLimit), note: out.length ? "" : "Hacker News 暂未命中相关讨论" };
  }
  if (host === "github.com" || host === "www.github.com") {
    const out: CollectedThread[] = [];
    const seenGh = new Set<string>();
    for (const q of cleanQueries) {
      if (out.length >= overfetchLimit) break;
      try {
        const r = await fetchWithTimeout(
          `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&per_page=${Math.min(30, overfetchLimit)}`,
          { headers: { "User-Agent": REDDIT_UA, Accept: "application/vnd.github+json" } },
          6500
        );
        if (r.ok) {
          for (const th of parseJsonSearchResults(await r.json(), "https://github.com", forum, overfetchLimit)) {
            if (!seenGh.has(th.url)) {
              seenGh.add(th.url);
              out.push(th);
            }
          }
        }
      } catch {
        // continue
      }
    }
    return { threads: out.slice(0, overfetchLimit), note: out.length ? "" : "GitHub 暂未检索到匹配项目" };
  }
  if (host.includes("arxiv.org")) {
    return collectArxivSource(forum, cleanQueries, overfetchLimit);
  }

  // 3. Universal Any-Domain Site-Scoped Discovery (`site:<host> <query>`) + Direct Page Extraction
  const discovered: Array<{ url: string; title: string; snippet: string }> = [];
  const seenUrls = new Set<string>();
  for (const q of cleanQueries) {
    if (discovered.length >= overfetchLimit + 2) break;
    const hits = await discoverSiteCandidatesViaSearchEngines(host, q, overfetchLimit + 2);
    for (const h of hits) {
      if (!seenUrls.has(h.url) && isCandidateTitlePromising(h.title, queryPlan)) {
        seenUrls.add(h.url);
        discovered.push(h);
      }
    }
  }

  if (discovered.length === 0) {
    return {
      threads: [],
      note: `暂未在 ${host} 发现匹配页面（可在「数据源」中编辑该来源并填写含 {query} 的站内搜索模板以提升命中率）`,
    };
  }

  // Deep-fetch top 5 pages for full article text, and preserve #6..#overfetchLimit with search snippets so large quotas fill completely!
  const toDeepFetch = discovered.slice(0, Math.min(5, overfetchLimit));
  const restDiscovered = discovered.slice(toDeepFetch.length, overfetchLimit);
  const fetched = await Promise.all(
    toDeepFetch.map(async (item) => {
      const page = await fetchTextWithEncoding(item.url, headers, 6500);
      let body = "";
      let finalUrl = item.url;
      let finalTitle = item.title;
      if (page && page.status === 200) {
        finalUrl = page.url || item.url;
        body = extractMainArticleText(page.html).slice(0, 3200);
        const h1M = page.html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
        if (h1M) {
          const h1Txt = stripHtmlToText(h1M[1]);
          if (h1Txt && h1Txt.length >= 4 && h1Txt.length <= 160) finalTitle = h1Txt;
        }
      }
      const effectiveContent = body.length >= 60 ? body : item.snippet;
      if (!effectiveContent || effectiveContent.length < 20) return null;
      return {
        forum_id: forum.id,
        forum_name: forum.name,
        title: finalTitle,
        url: finalUrl,
        author: "",
        question_content: "",
        replies: [
          {
            floor_number: 1,
            floor_label: body.length >= 60 ? "页面正文" : "索引摘要",
            author: "",
            content: effectiveContent,
            votes: "",
            direct_url: finalUrl,
          },
        ],
      } satisfies CollectedThread;
    })
  );

  const threads: CollectedThread[] = fetched.filter((x): x is CollectedThread => Boolean(x));
  for (const item of restDiscovered) {
    if (threads.length >= overfetchLimit) break;
    const snip = item.snippet || item.title;
    if (!snip || snip.length < 16) continue;
    threads.push({
      forum_id: forum.id,
      forum_name: forum.name,
      title: item.title,
      url: item.url,
      author: "",
      question_content: "",
      replies: [
        {
          floor_number: 1,
          floor_label: "索引摘要",
          author: "",
          content: snip,
          votes: "",
          direct_url: item.url,
        },
      ],
    });
  }
  return {
    threads: threads.slice(0, overfetchLimit),
    note: threads.length > 0 ? "" : `已在 ${host} 发现候选链接，但目标站点限制直接抓取（可尝试粘贴该站点 Cookie 或直接粘贴单帖链接入库）`,
  };
}
