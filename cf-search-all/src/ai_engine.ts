import type {
  AttachmentItem,
  CitationCard,
  CollectedThread,
  ConversationTurn,
  ModelProfile,
  NormalizedSettings,
  QueryPlan,
} from "./types";
import { cleanText, isBlockedPrivateHost, normalizeScientificChunk, scoreThreadRelevanceAndQuality } from "./collector";

// ---------------------------------------------------------------------------
// Settings & Multi-Model Resolution
// ---------------------------------------------------------------------------

export function normalizeStatelessSettings(raw: unknown): NormalizedSettings {
  const out: NormalizedSettings = {
    llm_provider: "openai_compatible",
    llm_base_url: "",
    llm_api_key: "",
    llm_model: "",
    collab_mode: "0",
    models_json: "[]",
  };
  if (!raw || typeof raw !== "object") return out;
  const obj = raw as Record<string, unknown>;
  for (const k of ["llm_provider", "llm_base_url", "llm_api_key", "llm_model", "collab_mode"] as const) {
    if (obj[k] !== undefined && obj[k] !== null) out[k] = String(obj[k]);
  }
  if (Array.isArray(obj.models_json)) {
    out.models_json = JSON.stringify(obj.models_json);
  } else if (typeof obj.models_json === "string" && obj.models_json.trim()) {
    out.models_json = obj.models_json;
  } else if (Array.isArray(obj.profiles)) {
    out.models_json = JSON.stringify(obj.profiles);
  }

  try {
    const arr = JSON.parse(out.models_json);
    if (Array.isArray(arr) && arr.length > 0) {
      const prim = arr.find((x: ModelProfile) => x && x.is_primary) || arr[0];
      if (prim && typeof prim === "object") {
        out.llm_provider = String(prim.provider || out.llm_provider || "openai_compatible");
        out.llm_base_url = String(prim.base_url || out.llm_base_url);
        out.llm_api_key = String(prim.api_key || out.llm_api_key);
        out.llm_model = String(prim.model || out.llm_model);
      }
    }
  } catch {
    // ignore invalid models_json
  }
  return out;
}

export function parseModelProfiles(settings: NormalizedSettings): ModelProfile[] {
  let arr: ModelProfile[] = [];
  try {
    const parsed = JSON.parse(settings.models_json || "[]");
    if (Array.isArray(parsed)) {
      arr = parsed.filter(
        (m): m is ModelProfile =>
          Boolean(m && typeof m === "object" && m.model && (m.provider === "ollama" || m.api_key))
      );
    }
  } catch {
    arr = [];
  }
  if (arr.length === 0 && settings.llm_model && (settings.llm_provider === "ollama" || settings.llm_api_key)) {
    arr.push({
      id: "primary",
      name: settings.llm_model,
      provider: settings.llm_provider || "openai_compatible",
      base_url: settings.llm_base_url,
      api_key: settings.llm_api_key,
      model: settings.llm_model,
      role_text: true,
      role_vision: settings.llm_provider === "gemini",
      is_primary: true,
    });
  }
  return arr;
}

export function resolveRoleModels(settings: NormalizedSettings): {
  textProfile: ModelProfile | null;
  visionProfile: ModelProfile | null;
  extraTextModels: ModelProfile[];
} {
  const profiles = parseModelProfiles(settings);
  if (profiles.length === 0) return { textProfile: null, visionProfile: null, extraTextModels: [] };
  const primary = profiles.find((p) => p.is_primary) || profiles[0];
  const textCandidates = profiles.filter((p) => p.role_text !== false);
  const textProfile = textCandidates.find((p) => p.is_primary) || textCandidates[0] || primary;
  const visionProfile =
    profiles.find((p) => p.role_vision && p.collab_enabled !== false) ||
    profiles.find((p) => p.role_vision) ||
    (primary.provider === "gemini" ? primary : null);
  const extraTextModels = textCandidates.filter((p) => p !== textProfile && p.collab_enabled !== false);
  return { textProfile, visionProfile, extraTextModels };
}

export async function fetchUpstreamModels(
  provider: string,
  baseUrl: string,
  apiKey: string
): Promise<Array<{ id: string; owned_by?: string }>> {
  const prov = (provider || "openai_compatible").trim().toLowerCase();
  const key = (apiKey || "").trim();
  const rawBase = (baseUrl || "").trim().replace(/\/+$/, "");

  if (prov === "ollama") {
    throw new Error("云端 Cloudflare Worker 无法直接访问本机 127.0.0.1 Ollama，请在本地 Python 版使用或手动填写模型 ID");
  }
  if (!key) {
    throw new Error("请先填写 API Key 再拉取模型列表");
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15000);
  try {
    if (prov === "gemini") {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=100`;
      const resp = await fetch(url, { signal: ac.signal });
      if (!resp.ok) {
        throw new Error(`Gemini 接口返回 HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
      }
      const data = (await resp.json()) as {
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      };
      const items: Array<{ id: string; owned_by?: string }> = [];
      const seen = new Set<string>();
      for (const m of data?.models || []) {
        const methods = m.supportedGenerationMethods;
        if (Array.isArray(methods) && methods.length > 0 && !methods.includes("generateContent")) continue;
        const id = String(m.name || "").replace(/^models\//, "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        items.push({ id, owned_by: "google" });
      }
      return items.sort((a, b) => a.id.localeCompare(b.id));
    }

    // OpenAI-compatible upstream (supports bare domain, /v1, or custom base path)
    let effectiveBase = rawBase || "https://api.deepseek.com/v1";
    if (!/^https?:\/\//i.test(effectiveBase)) {
      effectiveBase = `https://${effectiveBase}`;
    }
    if (isBlockedPrivateHost(effectiveBase)) {
      throw new Error("云端版不支持访问内网或 localhost 模型地址，请填写公网 HTTPS API Base URL");
    }

    const isBareRoot = /^https?:\/\/[^/]+$/i.test(effectiveBase);
    const hasV1 = /\/v1$/i.test(effectiveBase);
    const candidateUrls = isBareRoot
      ? [`${effectiveBase}/v1/models`, `${effectiveBase}/models`]
      : hasV1
      ? [`${effectiveBase}/models`, `${effectiveBase.replace(/\/v1$/i, "")}/models`]
      : [`${effectiveBase}/models`, `${effectiveBase}/v1/models`];

    let lastErr = "上游接口未返回有效模型列表";
    for (const targetUrl of candidateUrls) {
      const resp = await fetch(targetUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
        },
        signal: ac.signal,
      });
      if (!resp.ok) {
        const errTxt = (await resp.text()).slice(0, 220);
        lastErr = `上游接口 (${resp.status}): ${errTxt || resp.statusText}`;
        if (resp.status === 401 || resp.status === 403) break;
        continue;
      }
      let parsed: unknown;
      try {
        parsed = await resp.json();
      } catch {
        lastErr = "上游返回内容不是有效 JSON";
        continue;
      }
      const rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { data?: unknown[] })?.data)
        ? (parsed as { data: unknown[] }).data
        : Array.isArray((parsed as { models?: unknown[] })?.models)
        ? (parsed as { models: unknown[] }).models
        : [];
      const out: Array<{ id: string; owned_by?: string }> = [];
      const seen = new Set<string>();
      for (const entry of rawList) {
        if (typeof entry === "string") {
          const id = entry.trim();
          if (id && !seen.has(id)) {
            seen.add(id);
            out.push({ id });
          }
        } else if (entry && typeof entry === "object") {
          const obj = entry as Record<string, unknown>;
          const id = String(obj.id || obj.name || obj.model || "").trim();
          if (id && !seen.has(id)) {
            seen.add(id);
            out.push({ id, owned_by: obj.owned_by ? String(obj.owned_by) : undefined });
          }
        }
      }
      if (out.length > 0) {
        return out.sort((a, b) => a.id.localeCompare(b.id));
      }
      lastErr = "上游接口已连接，但返回的模型列表为空";
    }
    throw new Error(lastErr);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Thinking / Scratchpad Guard & Raw Provider Streaming
// ---------------------------------------------------------------------------

function hasScratchpadMarkers(text: string): boolean {
  if (!text) return false;
  if (/(?:^|\n)\s*(?:Need\s*["'“]|Then\s*$|Table with rows:|Let's\s|Wait,|First,|Okay,|Checking\s)/m.test(text)) {
    return true;
  }
  if (/```[\s\S]{0,120}\.\.\./.test(text)) return true;
  if (/(?:^|\n)>\s*\d+\.\s*[^\n]{1,12}\.\.\.\s*$/m.test(text)) return true;
  return false;
}

function looksLikeScratchpadLead(text: string): boolean {
  const s = String(text || "").trimStart();
  if (!s) return true;
  if (s.includes("<think>") || hasScratchpadMarkers(s)) return true;
  if (/^(?:The user|User(?:'s)?\s|Thinking|Thought|Step\s*\d|Let\s+me|I\s+(?:need|should|will|must)|Analysis|Plan\s*:|Okay\b|Alright\b|First\b|Now\s+let|Wait\b)/i.test(s)) {
    return true;
  }
  return false;
}

export function detectTruncatedMarkdown(
  text: string,
  opts: { finishReason?: string; sawStreamEnd?: boolean; isFourSec?: boolean; isFollowup?: boolean } = {}
): { truncated: boolean; reason: string; midLine: boolean; missingFrom?: string } {
  const s = String(text || "").trimEnd();
  if (s.length < 40) return { truncated: false, reason: "", midLine: false };

  const fr = String(opts.finishReason || "").trim().toLowerCase();
  const isLengthLimit = fr === "length" || fr === "max_tokens" || fr.includes("max_tokens");

  const lines = s.split(/\r?\n/);
  const lastNonEmpty = [...lines].reverse().find((l) => l.trim().length > 0) || "";
  const trimmedLast = lastNonEmpty.trim();

  // 1a. Unclosed fenced code block
  const fenceCount = (s.match(/^\s*```/gm) || []).length;
  if (fenceCount % 2 === 1) {
    return { truncated: true, reason: "unclosed_code_fence", midLine: !s.endsWith("\n") };
  }

  // 1b. Truncated inside a Markdown table (e.g., "| Pin 住" or header separator with 0 rows or incomplete columns)
  if (trimmedLast.startsWith("|") && !trimmedLast.endsWith("|")) {
    return { truncated: true, reason: "mid_table_row", midLine: true };
  }
  if (/^\|[\s:\-|]+\|$/.test(trimmedLast) && trimmedLast.includes("---")) {
    return { truncated: true, reason: "table_header_only", midLine: false };
  }
  if (trimmedLast.startsWith("|") && trimmedLast.endsWith("|")) {
    let sepIdx = -1;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 50); i--) {
      const t = lines[i].trim();
      if (!t.startsWith("|")) break;
      if (/^\|[\s:\-|]+\|$/.test(t) && t.includes("---")) {
        sepIdx = i;
        break;
      }
    }
    if (sepIdx >= 0) {
      const expectedCols = lines[sepIdx].trim().split("|").filter((x) => x.trim().length > 0).length;
      const lastCols = trimmedLast.split("|").filter((x) => x.trim().length > 0).length;
      if (expectedCols >= 2 && lastCols < expectedCols) {
        return { truncated: true, reason: "incomplete_table_cols", midLine: true };
      }
    }
  }

  // 1c. Explicit upstream length / MAX_TOKENS stop signal
  if (isLengthLimit) {
    const endsClean = /[。！？.!?」”"）)\]》】…|]$/.test(trimmedLast);
    return { truncated: true, reason: `finish_reason:${fr}`, midLine: !endsClean };
  }

  // 1d. Bare heading or mid-clause punctuation at end
  if (/^#{2,6}\s+/.test(trimmedLast)) {
    return { truncated: true, reason: "dangling_heading", midLine: false };
  }
  if (/[，,、；;：（(\[「“《【+\-*/=]$/.test(trimmedLast)) {
    return { truncated: true, reason: "mid_clause_punct", midLine: true };
  }

  // 1e. Unclosed bold marker or abrupt mid-paragraph termination
  if (s.length >= 200) {
    const endsClean =
      (trimmedLast.startsWith("|") && trimmedLast.endsWith("|")) ||
      /```$/.test(trimmedLast) ||
      /[。！？.!?」”"）)\]》】…]$/.test(trimmedLast);
    if (!endsClean && opts.sawStreamEnd === false) {
      return { truncated: true, reason: "premature_stream_eof", midLine: true };
    }
    const boldMarks = (trimmedLast.match(/\*\*/g) || []).length;
    if (boldMarks % 2 === 1) {
      return { truncated: true, reason: "unclosed_bold", midLine: true };
    }
    const isShortBullet = /^(?:[-*+]|\d+\.)\s+[^\n]{1,42}$/.test(trimmedLast);
    if (!endsClean && !isShortBullet && !trimmedLast.endsWith(":") && !trimmedLast.endsWith("：") && trimmedLast.length >= 35) {
      return { truncated: true, reason: "unterminated_paragraph", midLine: true };
    }
  }

  // 2. Four-section initial report completeness check
  if (opts.isFourSec && s.length < 18000 && (!s.includes("## 二、") || !s.includes("## 四、"))) {
    const missingFrom = !s.includes("## 二、")
      ? "## 二、关键对比与深度解析"
      : !s.includes("## 三、")
      ? "## 三、多源实证与一线经验"
      : "## 四、可执行建议与避坑指南";
    return { truncated: true, reason: "missing_report_section", midLine: false, missingFrom };
  }

  return { truncated: false, reason: "", midLine: false };
}

export function trimContinuationOverlap(existingText: string, nextChunk: string): string {
  const prev = String(existingText || "");
  let cont = String(nextChunk || "");
  if (!prev || !cont) return cont;
  const tail = prev.slice(-120);
  const lastLine = tail.split(/\r?\n/).pop() || "";
  const contTrim = cont.trimStart();

  // Exact repeated incomplete line (e.g. model echoed "| Pin 住" at start of continuation)
  if (lastLine.trim().length >= 3 && contTrim.startsWith(lastLine.trim())) {
    return contTrim.slice(lastLine.trim().length);
  }
  // Suffix-prefix overlap scan (longest match >= 4 chars)
  const maxCheck = Math.min(80, tail.length, contTrim.length);
  for (let len = maxCheck; len >= 4; len--) {
    if (tail.endsWith(contTrim.slice(0, len))) {
      return contTrim.slice(len);
    }
  }
  return cont;
}

// ---------------------------------------------------------------------------
// Dynamic Model Context Window & Multi-Turn Memory Budget
// ---------------------------------------------------------------------------

export function estimateModelContextTokens(profile: ModelProfile): number {
  const manual = Number(profile.context_window || 0);
  if (Number.isFinite(manual) && manual >= 8000) {
    return Math.max(8000, Math.min(2000000, Math.round(manual)));
  }
  const prov = (profile.provider || "").trim().toLowerCase();
  const m = (profile.model || "").trim().toLowerCase();
  if (prov === "gemini" || /\bgemini[-_\s]?(1\.5|2|2\.0|2\.5|3)/.test(m)) return 1000000;
  if (/gpt-4\.1|gpt-5|llama-4|grok-4|qwen3.*1m/.test(m)) return 400000;
  if (/claude|o3|o4|grok-3|kimi|moonshot-v1-128k|glm-4-long|qwen-long|step-2-16k/.test(m)) {
    if (m.includes("16k")) return 16000;
    return 200000;
  }
  if (
    /deepseek|gpt-4o|gpt-4-turbo|o1|qwen2\.5|qwen-max|qwen-plus|qwen3|glm-4|doubao|minimax|mistral-large|yi-lightning/.test(m)
  ) {
    if (/distill|7b|8b|9b|14b/.test(m)) return 32000;
    return 128000;
  }
  if (/gpt-3\.5|8k|16k/.test(m)) return 16000;
  if (/32k|32b/.test(m)) return 32000;
  return 64000;
}

export function computeContextCharBudgets(
  profile: ModelProfile,
  scale = 1.0
): {
  contextTokens: number;
  historyChars: number;
  evidenceChars: number;
  maxCitations: number;
  perCardMax: number;
} {
  const contextTokens = estimateModelContextTokens(profile);
  let baseHistory = 28000;
  let baseEvidence = 28000;
  let maxCitations = 50;
  let perCardMax = 1200;

  if (contextTokens <= 20000) {
    baseHistory = 8000;
    baseEvidence = 10000;
    maxCitations = 20;
    perCardMax = 750;
  } else if (contextTokens <= 36000) {
    baseHistory = 14000;
    baseEvidence = 15000;
    maxCitations = 30;
    perCardMax = 800;
  } else if (contextTokens <= 72000) {
    baseHistory = 32000;
    baseEvidence = 20000;
    maxCitations = 40;
    perCardMax = 850;
  } else if (contextTokens <= 140000) {
    baseHistory = 64000;
    baseEvidence = 24000;
    maxCitations = 45;
    perCardMax = 900;
  } else if (contextTokens <= 260000) {
    baseHistory = 100000;
    baseEvidence = 26000;
    maxCitations = 50;
    perCardMax = 950;
  } else {
    // 400K - 1M+ (e.g. Gemini 2.5, GPT-4.1/5): keep massive history memory, keep evidence crisp so reasoning never stalls!
    baseHistory = 140000;
    baseEvidence = 28000;
    maxCitations = 55;
    perCardMax = 1000;
  }

  return {
    contextTokens,
    historyChars: Math.max(4000, Math.floor(baseHistory * scale)),
    evidenceChars: Math.max(8000, Math.floor(baseEvidence * scale)),
    maxCitations: Math.max(12, Math.floor(maxCitations * Math.max(0.5, scale))),
    perCardMax: Math.max(550, Math.floor(perCardMax * Math.max(0.55, scale))),
  };
}

export function isContextOverflowError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err || "").toLowerCase();
  return (
    msg.includes("context_length") ||
    msg.includes("maximum context") ||
    msg.includes("too many tokens") ||
    msg.includes("token limit") ||
    msg.includes("tokens exceed") ||
    msg.includes("exceeds the maximum") ||
    msg.includes("prompt is too long") ||
    msg.includes("input is too long") ||
    msg.includes("input length") ||
    msg.includes("context window") ||
    msg.includes("max_prompt_tokens") ||
    msg.includes("request entity too large") ||
    msg.includes("payload too large") ||
    msg.includes("reduce the length of the messages") ||
    msg.includes("input_tokens") ||
    msg.includes("(413)")
  );
}

function fitLegacyPreviousContext(prev: string, maxChars: number): string {
  const s = (prev || "").trim();
  if (!s || s.length <= maxChars) return s;
  const headLen = Math.floor(maxChars * 0.28);
  const tailLen = Math.max(1000, maxChars - headLen - 60);
  return `${s.slice(0, headLen)}\n\n...(前序较早内容已按上下文预算智能压缩)...\n\n${s.slice(-tailLen)}`;
}

function fitConversationHistory(
  turns: ConversationTurn[],
  maxChars: number
): Array<{ role: "user" | "assistant"; content: string }> {
  const clean = (turns || [])
    .map((t) => ({
      question: String(t?.question || "").trim(),
      answer: String(t?.answer || "").trim(),
    }))
    .filter((t) => t.question && t.answer);
  if (clean.length === 0) return [];

  const totalLen = clean.reduce((acc, t) => acc + t.question.length + t.answer.length, 0);
  if (totalLen <= maxChars) {
    const out: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (let i = 0; i < clean.length; i++) {
      out.push({ role: "user", content: clean[i].question });
      out.push({ role: "assistant", content: clean[i].answer });
    }
    return out;
  }

  // Over budget: protect Turn 1 (base note / initial question) + as many recent turns as possible in full
  const firstBudget = Math.min(clean[0].question.length + clean[0].answer.length, Math.floor(maxChars * 0.3));
  let remaining = Math.max(1200, maxChars - firstBudget);

  const selectedTail: ConversationTurn[] = [];
  for (let i = clean.length - 1; i >= 1; i--) {
    const t = clean[i];
    const tLen = t.question.length + t.answer.length;
    if (tLen <= remaining) {
      selectedTail.unshift(t);
      remaining -= tLen;
    } else if (remaining >= 1400) {
      const qKeep = t.question.slice(0, Math.min(t.question.length, 500));
      const aBudget = Math.max(600, remaining - qKeep.length - 40);
      selectedTail.unshift({
        question: qKeep,
        answer: `${t.answer.slice(0, Math.floor(aBudget * 0.4))}\n...(已压缩)...\n${t.answer.slice(-Math.floor(aBudget * 0.55))}`,
      });
      remaining = 0;
      break;
    } else {
      break;
    }
  }

  // Give any leftover remaining budget back to Turn 1
  const actualFirstBudget = firstBudget + remaining;
  const t0 = clean[0];
  const q0 = t0.question.slice(0, Math.min(t0.question.length, 1200));
  const a0Budget = Math.max(800, actualFirstBudget - q0.length);
  const a0 =
    t0.answer.length <= a0Budget
      ? t0.answer
      : `${t0.answer.slice(0, Math.floor(a0Budget * 0.65))}\n\n...(首轮较长细节已按上下文预算压缩)...\n\n${t0.answer.slice(-Math.floor(a0Budget * 0.3))}`;

  const out: Array<{ role: "user" | "assistant"; content: string }> = [
    { role: "user", content: q0 },
    { role: "assistant", content: a0 },
  ];
  for (const t of selectedTail) {
    out.push({ role: "user", content: t.question });
    out.push({ role: "assistant", content: t.answer });
  }
  return out;
}

async function* rawProviderStream(
  profile: ModelProfile,
  systemPrompt: string,
  userText: string,
  images: Array<{ mime: string; b64: string }> | null,
  temperature: number,
  maxTokens: number,
  options: {
    idleTimeoutMs?: number;
    totalTimeoutMs?: number;
    reasoningEffort?: "low" | "medium" | "high";
    historyMessages?: Array<{ role: "user" | "assistant"; content: string }>;
    onReasoningProgress?: (msg: string) => Promise<void> | void;
    onStreamMeta?: (meta: { finishReason?: string; sawStreamEnd?: boolean }) => void;
  } = {}
): AsyncGenerator<string> {
  const provider = (profile.provider || "openai_compatible").trim();
  const apiKey = (profile.api_key || "").trim();
  const baseUrl = (profile.base_url || "").trim().replace(/\/+$/, "");
  const model = (profile.model || "").trim();

  const idleTimeoutMs = options.idleTimeoutMs ?? 55000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 240000;

  const ac = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(), idleTimeoutMs);
  };
  resetIdle();
  totalTimer = setTimeout(() => ac.abort(), totalTimeoutMs);

  let reasoningChars = 0;
  let lastReasoningNotified = 0;

  try {
    if (provider === "gemini") {
      if (!apiKey) throw new Error("尚未配置 Gemini API Key");
      const mName = model || "gemini-2.5-flash";
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mName)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
      const userParts: Array<Record<string, unknown>> = [];
      for (const im of images || []) {
        userParts.push({ inline_data: { mime_type: im.mime || "image/jpeg", data: im.b64 } });
      }
      userParts.push({ text: userText });

      const geminiContents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
      for (const hm of options.historyMessages || []) {
        if (!hm.content) continue;
        geminiContents.push({
          role: hm.role === "assistant" ? "model" : "user",
          parts: [{ text: hm.content }],
        });
      }
      geminiContents.push({ role: "user", parts: userParts });

      const genCfg: Record<string, unknown> = { temperature, maxOutputTokens: maxTokens };
      if (/gemini-2\.5|gemini-3/i.test(mName) && options.reasoningEffort) {
        genCfg.thinkingConfig = {
          thinkingBudget: options.reasoningEffort === "low" ? 512 : options.reasoningEffort === "medium" ? 2048 : 4096,
        };
      }
      let resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: geminiContents,
          generationConfig: genCfg,
        }),
      });
      resetIdle();
      if (resp.status === 400 && (genCfg.thinkingConfig || genCfg.maxOutputTokens)) {
        if (genCfg.thinkingConfig) delete genCfg.thinkingConfig;
        else delete genCfg.maxOutputTokens;
        resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: ac.signal,
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemPrompt }] },
            contents: geminiContents,
            generationConfig: genCfg,
          }),
        });
        resetIdle();
        if (resp.status === 400 && genCfg.maxOutputTokens) {
          delete genCfg.maxOutputTokens;
          resp = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: ac.signal,
            body: JSON.stringify({
              system_instruction: { parts: [{ text: systemPrompt }] },
              contents: geminiContents,
              generationConfig: genCfg,
            }),
          });
          resetIdle();
        }
      }
      if (!resp.ok || !resp.body) {
        throw new Error(`Gemini 接口错误 (${resp.status}): ${(await resp.text()).slice(0, 260)}`);
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";
      let geminiFinishReason = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdle();
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const ds = line.slice(5).trim();
          if (!ds || ds === "[DONE]") continue;
          try {
            const obj = JSON.parse(ds) as {
              candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
            };
            const cand = obj.candidates?.[0];
            if (cand?.finishReason) geminiFinishReason = cand.finishReason;
            const parts = cand?.content?.parts || [];
            for (const p of parts) {
              if (p.text && p.thought) {
                reasoningChars += p.text.length;
                if (options.onReasoningProgress && reasoningChars - lastReasoningNotified >= 350) {
                  lastReasoningNotified = reasoningChars;
                  await options.onReasoningProgress(`模型正在深度推演与交叉核验（已推演 ${reasoningChars} 字）...`);
                }
              } else if (p.text && !p.thought) {
                yield p.text;
              }
            }
          } catch {
            // ignore malformed chunk
          }
        }
      }
      if (buf.trim().startsWith("data:")) {
        const ds = buf.trim().slice(5).trim();
        if (ds && ds !== "[DONE]") {
          try {
            const obj = JSON.parse(ds) as {
              candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
            };
            const cand = obj.candidates?.[0];
            if (cand?.finishReason) geminiFinishReason = cand.finishReason;
            for (const p of cand?.content?.parts || []) {
              if (p.text && !p.thought) yield p.text;
            }
          } catch { /* ignore */ }
        }
      }
      if (options.onStreamMeta) {
        options.onStreamMeta({ finishReason: geminiFinishReason, sawStreamEnd: Boolean(geminiFinishReason) });
      }
      return;
    }

    if (provider === "ollama") {
      throw new Error("云端 Cloudflare Worker 无法直接访问您电脑的 127.0.0.1 Ollama，请配置公网 API 接口或使用本地 Python 版");
    }
    if (!apiKey) throw new Error("尚未配置模型 API Key");

    const effectiveBase = baseUrl || "https://api.deepseek.com/v1";
    if (isBlockedPrivateHost(effectiveBase)) {
      throw new Error("云端版不支持访问内网或 localhost 模型地址，请填写公网 HTTPS API Base URL");
    }
    const isBareRoot = /^https?:\/\/[^/]+$/.test(effectiveBase);
    const primaryUrl = isBareRoot ? `${effectiveBase}/v1/chat/completions` : `${effectiveBase}/chat/completions`;
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    };

    let contentPayload: unknown = userText;
    if (images && images.length > 0) {
      contentPayload = [
        { type: "text", text: userText },
        ...images.slice(0, 8).map((im) => ({
          type: "image_url",
          image_url: { url: `data:${im.mime || "image/jpeg"};base64,${im.b64}` },
        })),
      ];
    }

    const messagesPayload: Array<{ role: string; content: unknown }> = [
      { role: "system", content: systemPrompt },
    ];
    for (const hm of options.historyMessages || []) {
      if (!hm.content) continue;
      messagesPayload.push({ role: hm.role, content: hm.content });
    }
    messagesPayload.push({ role: "user", content: contentPayload });

    const isOpenAiNewReasoning = /(?:^|\/)(?:gpt-5|o1|o3|o4)\b/i.test(model || "");
    const payload: Record<string, unknown> = {
      model: model || "deepseek-chat",
      messages: messagesPayload,
      temperature,
      ...(isOpenAiNewReasoning ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      stream: true,
    };
    const isLikelyReasoningModel = /gpt-5|o1|o3|o4|gemini-2\.5|gemini-3|thinking|reasoner|deepseek-r1|claude-.*(3\.7|4)/i.test(
      model || ""
    );
    if (options.reasoningEffort && isLikelyReasoningModel) {
      payload.reasoning_effort = options.reasoningEffort;
    }

    let resp = await fetch(primaryUrl, { method: "POST", headers, signal: ac.signal, body: JSON.stringify(payload) });
    resetIdle();
    if ([400, 404, 422].includes(resp.status)) {
      const fbPayload = { ...payload };
      delete fbPayload.reasoning_effort;
      if ("max_tokens" in fbPayload) {
        delete fbPayload.max_tokens;
        fbPayload.max_completion_tokens = maxTokens;
      } else if ("max_completion_tokens" in fbPayload) {
        delete fbPayload.max_completion_tokens;
        fbPayload.max_tokens = maxTokens;
      }
      const fbUrl = resp.status === 404 ? `${effectiveBase}/chat/completions` : primaryUrl;
      resp = await fetch(fbUrl, { method: "POST", headers, signal: ac.signal, body: JSON.stringify(fbPayload) });
      resetIdle();
      if ([400, 422].includes(resp.status)) {
        const fbPayload2 = { ...fbPayload };
        delete fbPayload2.max_tokens;
        delete fbPayload2.max_completion_tokens;
        delete fbPayload2.temperature;
        resp = await fetch(fbUrl, { method: "POST", headers, signal: ac.signal, body: JSON.stringify(fbPayload2) });
        resetIdle();
      }
    }
    if (!resp.ok || !resp.body) {
      throw new Error(`模型 [${model}] 返回错误 (${resp.status}): ${(await resp.text()).slice(0, 260)}`);
    }

    // Handle OpenAI-compatible proxies that ignore `stream: true` and return plain JSON
    const ctype = (resp.headers.get("content-type") || "").toLowerCase();
    if (ctype.includes("application/json")) {
      const j = (await resp.json()) as { choices?: Array<{ finish_reason?: string; message?: { content?: string } }> };
      const fullContent = j.choices?.[0]?.message?.content || "";
      if (options.onStreamMeta) {
        options.onStreamMeta({ finishReason: j.choices?.[0]?.finish_reason || "stop", sawStreamEnd: true });
      }
      if (fullContent) yield fullContent;
      return;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let finishReason = "";
    let sawDoneSentinel = false;
    const parseSseLine = (rawLine: string): { content: string; reasoning: string } => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return { content: "", reasoning: "" };
      const ds = line.slice(5).trim();
      if (!ds) return { content: "", reasoning: "" };
      if (ds === "[DONE]") {
        sawDoneSentinel = true;
        return { content: "", reasoning: "" };
      }
      try {
        const chunk = JSON.parse(ds) as {
          choices?: Array<{ finish_reason?: string | null; delta?: { content?: string; reasoning_content?: string; reasoning?: string } }>;
        };
        const ch = chunk.choices?.[0];
        if (ch?.finish_reason) finishReason = ch.finish_reason;
        const d = ch?.delta;
        return {
          content: d?.content || "",
          reasoning: d?.reasoning_content || d?.reasoning || "",
        };
      } catch {
        return { content: "", reasoning: "" };
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      resetIdle();
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const rawLine of lines) {
        const { content, reasoning } = parseSseLine(rawLine);
        if (reasoning) {
          reasoningChars += reasoning.length;
          if (options.onReasoningProgress && reasoningChars - lastReasoningNotified >= 350) {
            lastReasoningNotified = reasoningChars;
            await options.onReasoningProgress(`模型正在深度推演与交叉核验（已推演 ${reasoningChars} 字）...`);
          }
        }
        if (content) yield content;
      }
    }
    if (buf.trim()) {
      const { content } = parseSseLine(buf);
      if (content) yield content;
    }
    if (options.onStreamMeta) {
      options.onStreamMeta({ finishReason, sawStreamEnd: sawDoneSentinel || Boolean(finishReason) });
    }
  } finally {
    if (idleTimer !== null) clearTimeout(idleTimer);
    if (totalTimer !== null) clearTimeout(totalTimer);
  }
}

export async function invokeModelOnce(
  profile: ModelProfile,
  systemPrompt: string,
  userText: string,
  options: {
    images?: Array<{ mime: string; b64: string }> | null;
    temperature?: number;
    maxTokens?: number;
    timeoutMs?: number;
    reasoningEffort?: "low" | "medium" | "high";
  } = {}
): Promise<string> {
  const parts: string[] = [];
  const tMs = options.timeoutMs ?? 45000;
  for await (const tok of rawProviderStream(
    profile,
    systemPrompt,
    userText,
    options.images || null,
    options.temperature ?? 0.2,
    options.maxTokens ?? 3600,
    {
      idleTimeoutMs: tMs,
      totalTimeoutMs: Math.max(75000, tMs + 30000),
      reasoningEffort: options.reasoningEffort ?? "low",
    }
  )) {
    parts.push(tok);
  }
  let full = parts.join("");
  if (full.includes("</think>")) {
    full = full.split("</think>").pop() || "";
  }
  full = full.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  return full;
}

export async function* streamModelProfile(
  profile: ModelProfile,
  systemPrompt: string,
  userText: string,
  options: {
    images?: Array<{ mime: string; b64: string }> | null;
    temperature?: number;
    maxTokens?: number;
    requireReportHeading?: boolean;
    isFollowup?: boolean;
    historyMessages?: Array<{ role: "user" | "assistant"; content: string }>;
    onThinkingProgress?: (msg: string) => Promise<void> | void;
    onTruncated?: (info: { reason: string }) => void;
  } = {}
): AsyncGenerator<string> {
  const maxTokens = options.maxTokens ?? 16384;
  const temperature = options.temperature ?? 0.25;

  if (!options.requireReportHeading) {
    const out = await invokeModelOnce(profile, systemPrompt, userText, {
      images: options.images,
      temperature,
      maxTokens,
    });
    if (out) yield out;
    return;
  }

  let formalStarted = false;
  let decidedIsThinking = false;
  let preBuf = "";
  let lastNotifiedLen = 0;
  let formalChars = 0;
  let lastFormalNotified = 0;
  const emittedParts: string[] = [];
  let streamFinishReason = "";
  let sawStreamEnd = true;

  const notifyFormalStart = async () => {
    if (options.onThinkingProgress) {
      await options.onThinkingProgress(options.isFollowup ? "推演完成，正在实时输出追问解答..." : "推演完成，正在实时撰写正式报告...");
    }
  };

  for await (const tok of rawProviderStream(profile, systemPrompt, userText, options.images || null, temperature, maxTokens, {
    idleTimeoutMs: 65000,
    totalTimeoutMs: 260000,
    reasoningEffort: "medium",
    historyMessages: options.historyMessages,
    onReasoningProgress: options.onThinkingProgress,
    onStreamMeta: (m) => {
      if (m.finishReason) streamFinishReason = m.finishReason;
      if (typeof m.sawStreamEnd === "boolean") sawStreamEnd = m.sawStreamEnd;
    },
  })) {
    if (formalStarted) {
      emittedParts.push(tok);
      formalChars += tok.length;
      if (options.onThinkingProgress && formalChars - lastFormalNotified >= 800) {
        lastFormalNotified = formalChars;
        await options.onThinkingProgress(
          options.isFollowup
            ? `正在实时输出追问解答（已输出 ${formalChars} 字）...`
            : `正在实时撰写正式解答（已输出 ${formalChars} 字）...`
        );
      }
      yield tok;
      continue;
    }

    preBuf += tok;
    if (preBuf.includes("</think>")) {
      const afterThink = (preBuf.split("</think>").pop() || "").replace(/^[\r\n ]+/, "");
      if (afterThink.length >= 4) {
        formalStarted = true;
        emittedParts.push(afterThink);
        formalChars += afterThink.length;
        await notifyFormalStart();
        yield afterThink;
        preBuf = "";
      }
      continue;
    }

    const leadThreshold = options.isFollowup ? 90 : 140;
    if (!decidedIsThinking && preBuf.length >= leadThreshold) {
      const lead = preBuf.trimStart();
      const validHeadingStart = options.isFollowup
        ? !looksLikeScratchpadLead(lead) && (lead.startsWith("## ") || lead.startsWith("### ") || /^[\u4e00-\u9fff>0-9\*\-\[]/.test(lead))
        : lead.startsWith("## ") && !looksLikeScratchpadLead(lead);
      if (validHeadingStart) {
        formalStarted = true;
        emittedParts.push(lead);
        formalChars += lead.length;
        await notifyFormalStart();
        yield lead;
        preBuf = "";
        continue;
      } else {
        decidedIsThinking = true;
      }
    } else if (decidedIsThinking && !preBuf.includes("<think>")) {
      // Catch models that emit a short non-XML preamble before jumping into `## 追问深度解答` / `## 一、`
      const hm = preBuf.match(/(?:^|\n)(##\s+[\u4e00-\u9fff][^\n]{1,40}\n[\s\S]{30,})/);
      if (hm && !hasScratchpadMarkers(hm[1])) {
        const cleanStart = hm[1].replace(/^[\r\n ]+/, "");
        formalStarted = true;
        emittedParts.push(cleanStart);
        formalChars += cleanStart.length;
        await notifyFormalStart();
        yield cleanStart;
        preBuf = "";
        continue;
      }
    }

    if (options.onThinkingProgress && preBuf.length - lastNotifiedLen >= 350) {
      lastNotifiedLen = preBuf.length;
      await options.onThinkingProgress(`模型正在深度推演与交叉核验（已推演 ${preBuf.length} 字）...`);
    }
  }

  if (!formalStarted && preBuf.trim()) {
    const lead = preBuf.trimStart();
    if (!looksLikeScratchpadLead(lead) && (lead.startsWith("## ") || (options.isFollowup && lead.length >= 60))) {
      emittedParts.push(lead);
      yield lead;
      formalStarted = true;
    } else {
      const hMatches = Array.from(preBuf.matchAll(/(?:^|\n)(##\s+[^\n]+)/g));
      for (let i = hMatches.length - 1; i >= 0; i--) {
        const m = hMatches[i];
        const candBody = preBuf.slice(m.index || 0).replace(/^[\r\n ]+/, "");
        if (candBody.length >= 300 && !hasScratchpadMarkers(candBody)) {
          emittedParts.push(candBody);
          yield candBody;
          formalStarted = true;
          break;
        }
      }
    }

    if (!formalStarted) {
      if (options.onThinkingProgress) {
        await options.onThinkingProgress(options.isFollowup ? "正在整理追问解答..." : "正在将分析结论排版为正式检索报告...");
      }
      const rescueSys = options.isFollowup
        ? "【极简成文模式：思考不得超过50字】请根据下方分析要点，直接输出承接上文的中文追问深度解答。\n" +
          "要求：\n" +
          "1. 第一行必须是 `## 追问深度解答`，随后用清晰的 `### ` 小节、加粗要点和必要的 Markdown 表格直接回答追问核心；\n" +
          "2. 严禁输出英文草稿或省略号大纲，保留真实的 `[n]` 引用角标。"
        : "【极简成文模式：思考不得超过50字】请根据下方分析要点，直接输出完整、严谨、结构清晰的正式中文 Markdown 报告。\n" +
          "要求：\n" +
          "1. 第一行必须是 `## 一、核心结论速览`，依次完整写出 `## 二、关键对比与深度解析`（含标准 Markdown 表格）、`## 三、多源实证与一线经验`、`## 四、可执行建议与避坑指南`；\n" +
          "2. 严禁输出任何英文草稿（禁止出现 Need、Then、Table with rows 等字样）和省略号大纲；保留真实的 `[n]` 引用角标。";
      let rStarted = false;
      let rBuf = "";
      streamFinishReason = "";
      sawStreamEnd = true;
      for await (const rTok of rawProviderStream(profile, rescueSys, preBuf.slice(-5500), null, 0.15, 12288, {
        idleTimeoutMs: 55000,
        totalTimeoutMs: 180000,
        reasoningEffort: "low",
        onStreamMeta: (m) => {
          if (m.finishReason) streamFinishReason = m.finishReason;
          if (typeof m.sawStreamEnd === "boolean") sawStreamEnd = m.sawStreamEnd;
        },
      })) {
        if (rStarted) {
          emittedParts.push(rTok);
          yield rTok;
          continue;
        }
        rBuf += rTok;
        if (rBuf.includes("</think>")) {
          const afterR = (rBuf.split("</think>").pop() || "").replace(/^[\r\n ]+/, "");
          if (afterR) {
            rStarted = true;
            emittedParts.push(afterR);
            yield afterR;
            rBuf = "";
          }
        } else if (rBuf.length >= 120 && !looksLikeScratchpadLead(rBuf) && (rBuf.trimStart().startsWith("## ") || options.isFollowup)) {
          rStarted = true;
          const cleanLead = rBuf.trimStart();
          emittedParts.push(cleanLead);
          yield cleanLead;
          rBuf = "";
        }
      }
      if (!rStarted && rBuf.trim()) {
        const cleaned = (rBuf.split("</think>").pop() || "").trimStart();
        emittedParts.push(cleaned);
        yield cleaned;
      }
    }
  }

  // Universal Automatic Truncation Continuation Guard (works for BOTH initial reports AND follow-ups, up to 2 passes!)
  const isFourSec = systemPrompt.includes("## 二、关键对比与深度解析");
  let lastMeta = { finishReason: streamFinishReason, sawStreamEnd };
  let finalCheck = detectTruncatedMarkdown(emittedParts.join(""), {
    finishReason: lastMeta.finishReason,
    sawStreamEnd: lastMeta.sawStreamEnd,
    isFourSec,
    isFollowup: Boolean(options.isFollowup),
  });

  for (let contPass = 1; contPass <= 2 && finalCheck.truncated; contPass++) {
    const emittedSoFar = emittedParts.join("");
    if (emittedSoFar.length >= 24000) break;

    const lastLine = emittedSoFar.trimEnd().split(/\r?\n/).pop() || "";
    if (options.onThinkingProgress) {
      const hint =
        finalCheck.reason.includes("table")
          ? `检测到表格在「${lastLine.slice(0, 18)}」处被截断，正在自动无缝补全（第 ${contPass} 次续写）...`
          : `检测到回答尚未写完，正在自动无缝补全后续内容（第 ${contPass} 次续写）...`;
      await options.onThinkingProgress(hint);
    }

    const contSys = finalCheck.midLine
      ? "【极简思考（30字内），直接从中断字符处无缝续写】你是 we-can-find 多源信息分析专家。\n" +
        `刚才的回答因输出长度或连接限制，恰好中断在未写完的一行末尾：\`${lastLine.slice(-120)}\`。\n` +
        "【硬性要求】：\n" +
        "1. 直接从该中断处的下一个字符开始紧接着补写（先补齐当前未写完的表格行/句子，再写完剩余全部小节与总结）；\n" +
        "2. 严禁重复已输出的任何文字或表头，严禁重新输出开场白，保留真实 `[n]` 引用角标。"
      : "【极简思考（30字内），直接续写正式中文正文】你是 we-can-find 多源信息分析专家。刚才的回答尚未写完即中断。\n" +
        (finalCheck.missingFrom
          ? `请直接从刚才中断的位置无缝补完，完整写出至 \`## 四、可执行建议与避坑指南\` 结束（衔接 \`${finalCheck.missingFrom}\`）。\n`
          : "请直接从刚才中断的位置无缝补齐剩余表格行、小节与总结，确保逻辑闭环完整。\n") +
        "严禁重复已经输出的内容，保留真实 `[n]` 引用角标。";

    const contUser = `【已输出的前半部分末尾（切勿重复）】\n${emittedSoFar.slice(-2800)}\n\n【本轮原始提问与核心证据参考】\n${userText.slice(0, 5500)}`;

    let cStarted = false;
    let cBuf = "";
    let cFinishReason = "";
    let cSawEnd = true;
    let contCharsThisPass = 0;

    const emitContinuationStart = (rawStart: string): string => {
      let deduped = trimContinuationOverlap(emittedSoFar, rawStart);
      if (!deduped) return "";
      if (finalCheck.midLine) {
        // Stitch directly onto the incomplete line (e.g. "| Pin 住" + " | ...") without breaking the table!
        if (deduped.startsWith("\n") && lastLine.trim().startsWith("|") && !lastLine.trim().endsWith("|")) {
          deduped = deduped.replace(/^\r?\n+/, "");
        }
        return deduped;
      }
      if (finalCheck.reason === "table_header_only") {
        const clean = deduped.replace(/^\r?\n+/, "");
        return (emittedSoFar.endsWith("\n") ? "" : "\n") + clean;
      }
      const sep = emittedSoFar.endsWith("\n\n") ? "" : emittedSoFar.endsWith("\n") ? "\n" : "\n\n";
      return sep + deduped.replace(/^\r?\n+/, "");
    };

    try {
      for await (const cTok of rawProviderStream(profile, contSys, contUser, null, 0.2, 10240, {
        idleTimeoutMs: 55000,
        totalTimeoutMs: 160000,
        reasoningEffort: "low",
        onStreamMeta: (m) => {
          if (m.finishReason) cFinishReason = m.finishReason;
          if (typeof m.sawStreamEnd === "boolean") cSawEnd = m.sawStreamEnd;
        },
      })) {
        if (cStarted) {
          emittedParts.push(cTok);
          contCharsThisPass += cTok.length;
          formalChars += cTok.length;
          if (options.onThinkingProgress && formalChars - lastFormalNotified >= 800) {
            lastFormalNotified = formalChars;
            await options.onThinkingProgress(`正在自动无缝续写剩余内容（累计已输出 ${formalChars} 字）...`);
          }
          yield cTok;
          continue;
        }
        cBuf += cTok;
        if (cBuf.includes("</think>")) {
          const afterC = (cBuf.split("</think>").pop() || "").replace(/^[\r\n ]+/, "");
          if (afterC.length >= 2) {
            cStarted = true;
            const toYield = emitContinuationStart(afterC);
            if (toYield) {
              emittedParts.push(toYield);
              contCharsThisPass += toYield.length;
              formalChars += toYield.length;
              yield toYield;
            }
            cBuf = "";
          }
        } else if (cBuf.length >= (finalCheck.midLine ? 24 : 80) && !looksLikeScratchpadLead(cBuf)) {
          cStarted = true;
          const toYield = emitContinuationStart(cBuf);
          if (toYield) {
            emittedParts.push(toYield);
            contCharsThisPass += toYield.length;
            formalChars += toYield.length;
            yield toYield;
          }
          cBuf = "";
        }
      }
      if (!cStarted && cBuf.trim()) {
        const cleaned = (cBuf.split("</think>").pop() || "");
        const toYield = emitContinuationStart(cleaned);
        if (toYield) {
          emittedParts.push(toYield);
          contCharsThisPass += toYield.length;
          yield toYield;
        }
      }
    } catch {
      break;
    }

    if (contCharsThisPass < 10) break;
    lastMeta = { finishReason: cFinishReason, sawStreamEnd: cSawEnd };
    finalCheck = detectTruncatedMarkdown(emittedParts.join(""), {
      finishReason: lastMeta.finishReason,
      sawStreamEnd: lastMeta.sawStreamEnd,
      isFourSec,
      isFollowup: Boolean(options.isFollowup),
    });
  }

  if (finalCheck.truncated && options.onTruncated) {
    options.onTruncated({ reason: finalCheck.reason });
  }
}

// ---------------------------------------------------------------------------
// Query Rewriter & Dual-Layer Thread Screener
// ---------------------------------------------------------------------------

function flattenStrList(val: unknown): string[] {
  const out: string[] = [];
  if (!val) return out;
  if (typeof val === "string") {
    const s = val.replace(/^[\[\(\s'"]+|[\]\)\s'"]+$/g, "").trim();
    if (s) out.push(s);
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      if (Array.isArray(item)) {
        const j = item
          .map((x) => String(x || "").trim())
          .filter(Boolean)
          .join(" ")
          .replace(/^[\[\(\s'"]+|[\]\)\s'"]+$/g, "")
          .trim();
        if (j) out.push(j);
      } else {
        const s = String(item || "").replace(/^[\[\(\s'"]+|[\]\)\s'"]+$/g, "").trim();
        if (s) out.push(s);
      }
    }
  }
  return out;
}

function sanitizeLabSearchQuery(q: string, _forXhs = false): string {
  const s = String(q || "").replace(/[\[\]'"]+/g, " ").trim();
  if (!s) return "";
  const filler = new Set([
    "原因", "怎么办", "为什么", "请问", "求助", "什么", "如何", "怎么", "老是", "经常", "关于", "请问一下",
  ]);
  const words = s.split(/\s+/).filter((w) => w && !filler.has(w));
  return (words.length ? words.join(" ") : s).trim();
}

function buildPrioritizedQueries(rawQueries: string[], forXhs = false, limit = 4): string[] {
  const primary: string[] = [];
  const secondary: string[] = [];
  const push = (bucket: string[], val: string) => {
    const clean = sanitizeLabSearchQuery(val, forXhs);
    if (clean && !primary.includes(clean) && !secondary.includes(clean)) {
      bucket.push(clean);
    }
  };
  for (const raw of rawQueries) {
    const c = sanitizeLabSearchQuery(raw, forXhs);
    if (!c) continue;
    const words = c.split(/\s+/).filter(Boolean);
    // Preserve full 2-3 word core queries FIRST so critical symptom/topic keywords are NEVER chopped off!
    if (words.length <= 3) {
      push(primary, c);
    } else {
      push(primary, words.slice(0, 3).join(" "));
      push(secondary, words.slice(0, 2).join(" "));
    }
  }
  return [...primary, ...secondary].slice(0, limit);
}

export function buildHeuristicQueryPlan(question: string): QueryPlan {
  const q = String(question || "").trim();
  const enTokens = q.match(/[A-Za-z0-9][A-Za-z0-9._+-]{1,}/g) || [];
  const zhWords = (q.match(/[\u4e00-\u9fff]{2,}/g) || []).filter(
    (w) => !/^(请问|为什么|怎么办|什么原因|如何解决|有什么|哪里|怎么)$/.test(w)
  );
  const core = Array.from(new Set([...zhWords, ...enTokens])).slice(0, 6);
  const baseZh = sanitizeLabSearchQuery(core.slice(0, 3).join(" ") || q.slice(0, 20), false) || q.slice(0, 20);
  const baseXhs = sanitizeLabSearchQuery(baseZh, true) || baseZh;
  const enQ = enTokens.length > 0 ? enTokens.slice(0, 4).join(" ") : baseZh;

  return {
    intent_summary: q.slice(0, 80),
    zh_queries: [baseZh, sanitizeLabSearchQuery(core.slice(0, 2).join(" "), false)].filter(Boolean),
    xhs_queries: [baseXhs],
    en_queries: [enQ],
    en_query: enQ,
    core_tokens: core,
    subject_anchors: core.slice(0, 4),
    topic_anchors: core.slice(1, 6).length ? core.slice(1, 6) : core.slice(0, 4),
    exclude_terms: [],
    must_match_any: core.slice(0, 6),
  };
}

export async function analyzeAndRewriteQueries(
  question: string,
  settings: NormalizedSettings,
  previousContext = "",
  mediaSummary = ""
): Promise<QueryPlan> {
  const plan = buildHeuristicQueryPlan(question);
  const { textProfile } = resolveRoleModels(settings);
  if (!textProfile) return plan;

  const sysPrompt =
    "【请保持极简思考（120字内），直接输出JSON】你是顶尖多源信息检索架构师（we-can-find）。\n" +
    "请深度剖析用户在任意领域的提问，生成**分平台高命中检索词**与**精准筛选锚点**：\n" +
    "1. `zh_queries`（知乎/论坛/中文知识源）优先用 2~3 个核心实词组合，去掉“请问/怎么办/为什么”等冗余口语词。\n" +
    "2. `xhs_queries`（小红书等社区）贴合真实用户的简短搜索词习惯（每条 2~3 个核心词，避免冗长句子）。\n" +
    "3. `en_queries`（Reddit 及英文数据源）提供精准自然的英文核心检索短语。\n" +
    "严格只输出 JSON（各数组元素必须为纯字符串）：\n" +
    '{"intent_summary":"...","zh_queries":["..."],"xhs_queries":["..."],"en_queries":["..."],"subject_anchors":["..."],"topic_anchors":["..."],"exclude_terms":["..."]}';

  const userPrompt = [
    previousContext
      ? `【前序对话与笔记背景】${previousContext.length > 3200 ? `${previousContext.slice(0, 900)}\n...\n${previousContext.slice(-2200)}` : previousContext}`
      : "",
    mediaSummary ? `【附件识别】${mediaSummary.slice(0, 800)}` : "",
    `【当前提问】${question}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const raw = await invokeModelOnce(textProfile, sysPrompt, userPrompt, { temperature: 0.1, maxTokens: 2400 });
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return plan;
    const obj = JSON.parse(m[0]) as Record<string, unknown>;
    const zhQs = buildPrioritizedQueries(flattenStrList(obj.zh_queries), false, 4);
    const xhsQs = buildPrioritizedQueries(
      flattenStrList(obj.xhs_queries).length ? flattenStrList(obj.xhs_queries) : flattenStrList(obj.zh_queries),
      true,
      4
    );
    const enQs = Array.from(new Set(flattenStrList(obj.en_queries).filter(Boolean))).slice(0, 3);
    const subj = flattenStrList(obj.subject_anchors);
    const topic = flattenStrList(obj.topic_anchors);
    const excl = flattenStrList(obj.exclude_terms);

    return {
      intent_summary: String(obj.intent_summary || plan.intent_summary),
      zh_queries: zhQs.length ? zhQs : plan.zh_queries,
      xhs_queries: xhsQs.length ? xhsQs : zhQs.length ? zhQs : plan.xhs_queries,
      en_queries: enQs.length ? enQs : plan.en_queries,
      en_query: enQs[0] || plan.en_query,
      core_tokens: Array.from(new Set([...subj, ...topic, ...plan.core_tokens])).slice(0, 8),
      subject_anchors: subj.length ? subj : plan.subject_anchors,
      topic_anchors: topic.length ? topic : plan.topic_anchors,
      exclude_terms: excl,
      must_match_any: Array.from(new Set([...subj, ...topic])).slice(0, 8),
    };
  } catch {
    return plan;
  }
}

export async function filterAndRankThreads(
  question: string,
  candidates: CollectedThread[],
  targetMax: number,
  queryPlan: QueryPlan,
  settings: NormalizedSettings
): Promise<CollectedThread[]> {
  if (!candidates || candidates.length === 0) return [];
  const heurMap = new Map<CollectedThread, number>();
  const rawScored = candidates
    .map((th) => {
      const sc = scoreThreadRelevanceAndQuality(th, queryPlan);
      heurMap.set(th, sc);
      return { sc, th };
    })
    .sort((a, b) => b.sc - a.sc);

  // Never silently discard valid non-noise candidates before the LLM judge sees them!
  const desiredPool = Math.min(54, Math.max(targetMax + 14, Math.ceil(targetMax * 2.2)));
  const nonNoise = rawScored.filter((x) => x.sc > -50);
  const pool = (nonNoise.length > 0 ? nonNoise : rawScored).slice(0, desiredPool).map((x) => x.th);
  if (pool.length === 0) return [];

  const { textProfile } = resolveRoleModels(settings);
  if (!textProfile) return pool.slice(0, targetMax);

  const judgeSys =
    "【极简思考（120字内），直接输出JSON】你是多源信息相关性审稿助手。\n" +
    "请逐条评估候选内容对回答用户【当前提问】的相关性与实用信息价值（0~10分）：\n" +
    "- 8~10分：高度切题！直接包含核心答案、一线实操经验、数据对比或高质量评论交流。\n" +
    "- 5.5~7.5分：有明确参考价值！涵盖相关背景、常见避坑、组装/工艺细节或相近问题排查方案。\n" +
    "- 3.5~5分：部分相关或属于同一细分领域（可作为补充参考）。\n" +
    "- 2~3分：弱相关但仍属同领域正常帖子/短预览笔记。\n" +
    "- 0~1.5分（硬淘汰）：纯软文广告、营销引流、标题党或与提问完全无关的话题。\n" +
    "重要说明：小红书图文笔记、B站/YouTube/抖音视频、Reddit 帖子等搜索预览文字天然简短，只要标题、标签或评论与用户问题领域/场景相关（包含简称如同义词“扣电/OCV”等），请给出合理的 4.5~8.5 分，切勿因预览字数短而误判为水帖淘汰！\n" +
    '严格只输出 JSON（id 必须与候选列表中的 [数字] 完全一致）：`{"scores": [{"id": 0, "score": 8.5}, {"id": 1, "score": 3.0}]}`';

  // Judge in parallel batches of 18 using local 0-based IDs (prevents Batch 1 from ever overwriting Batch 0's IDs!)
  const BATCH_SIZE = 18;
  const batches: Array<{ offset: number; items: CollectedThread[] }> = [];
  for (let i = 0; i < pool.length; i += BATCH_SIZE) {
    batches.push({ offset: i, items: pool.slice(i, i + BATCH_SIZE) });
  }

  const scoreMap = new Map<number, number>();
  await Promise.all(
    batches.map(async (b) => {
      const digest = b.items.map((th, localIdx) => {
        const repSnip = (th.replies || [])
          .slice(0, 4)
          .map((r) => (r.content || "").slice(0, 150).replace(/\n/g, " "))
          .join(" | ");
        const qSnip = (th.question_content || "").slice(0, 100).replace(/\n/g, " ");
        return `[${localIdx}] 标题：《${th.title}》\n内容与评论摘录：${qSnip} ${repSnip}`.slice(0, 420);
      });
      const judgeUser = `【用户提问】${question}\n【核心问题界定】${queryPlan.intent_summary || question}\n\n【候选内容列表】\n${digest.join("\n\n")}`;
      try {
        const raw = await invokeModelOnce(textProfile, judgeSys, judgeUser, { temperature: 0, maxTokens: 3200, timeoutMs: 45000 });
        const m = raw.match(/\{[^{}]*"scores"\s*:\s*\[[\s\S]*?\]\s*\}/);
        if (m) {
          const parsed = JSON.parse(m[0]) as { scores?: Array<{ id: number; score: number }> };
          for (const e of parsed.scores || []) {
            if (typeof e.id === "number" && typeof e.score === "number" && e.id >= 0 && e.id < b.items.length) {
              scoreMap.set(b.offset + e.id, e.score);
            }
          }
        }
      } catch {
        // ignore batch failure; fallback score applied below
      }
    })
  );

  if (scoreMap.size > 0) {
    const ranked = pool
      .map((th, idx) => ({
        llm: scoreMap.get(idx) ?? 6.0,
        heur: heurMap.get(th) ?? 0,
        th,
      }))
      .sort((a, b) => b.llm - a.llm || b.heur - a.heur);

    // Strictly exclude only true spam/completely off-topic garbage (llm <= 1.0 or heur <= -50),
    // then expand monotonically down quality tiers (5.5 -> 3.5 -> 2.0 -> >1.0) so top-quality items ALWAYS rank first
    // AND exact user quota is reliably fulfilled whenever legitimate non-spam candidates exist!
    const nonSpam = ranked.filter((x) => x.llm > 1.0 && x.heur > -50);
    let picked = nonSpam.filter((x) => x.llm >= 5.5);
    if (picked.length < targetMax) picked = nonSpam.filter((x) => x.llm >= 3.5);
    if (picked.length < targetMax) picked = nonSpam.filter((x) => x.llm >= 2.0);
    if (picked.length < targetMax) picked = nonSpam;
    return picked.slice(0, targetMax).map((x) => x.th);
  }
  return pool.slice(0, targetMax);
}

// ---------------------------------------------------------------------------
// Cloud Inline Multimodal Analysis & 4-Section Synthesis
// ---------------------------------------------------------------------------

export async function analyzeUploadedMedia(
  question: string,
  attachments: AttachmentItem[],
  visionProfile: ModelProfile | null
): Promise<{ mediaSummary: string; visionImages: Array<{ mime: string; b64: string }> }> {
  const docParts: string[] = [];
  const visionImages: Array<{ mime: string; b64: string }> = [];

  for (const att of attachments || []) {
    if (att.kind === "image" && att.b64) {
      visionImages.push({ mime: att.mime || "image/jpeg", b64: att.b64 });
    } else if (att.text) {
      docParts.push(`【文档附件：${att.filename}】\n${att.text.slice(0, 3000)}`);
    }
  }
  const docText = docParts.join("\n\n");
  if (visionImages.length === 0 || !visionProfile) {
    return { mediaSummary: docText, visionImages };
  }

  const sysP =
    "你是多模态图片与文档信息识别专家。请结合用户提问，简明精准地提取图片中的关键文字、图表数据、细节特征与核心线索（300字内）。";
  const uP = `用户提问：${question}\n共附带 ${visionImages.length} 张图像附件。\n${docText.slice(0, 2500)}`;
  try {
    const vis = await invokeModelOnce(visionProfile, sysP, uP, { images: visionImages, temperature: 0.15, maxTokens: 1600 });
    return {
      mediaSummary: `【视觉模型 (${visionProfile.name || visionProfile.model}) 识图结果】\n${vis}${docText ? "\n\n" + docText : ""}`,
      visionImages,
    };
  } catch (err) {
    return {
      mediaSummary: `[视觉解析提示: ${String(err)}]${docText ? "\n\n" + docText : ""}`,
      visionImages,
    };
  }
}

export async function* streamBatterySynthesis(
  question: string,
  citations: CitationCard[],
  settings: NormalizedSettings,
  options: {
    previousContext?: string;
    conversationHistory?: ConversationTurn[];
    mediaSummary?: string;
    visionImages?: Array<{ mime: string; b64: string }>;
    onStatus?: (msg: string) => Promise<void> | void;
    onTruncated?: (info: { reason: string }) => void;
  } = {}
): AsyncGenerator<string> {
  const { textProfile, extraTextModels } = resolveRoleModels(settings);
  if (!textProfile) {
    if (citations.length === 0) {
      yield "### 尚未配置 AI 模型接口\n\n请点击右上角 **「配置我的模型」** 添加您自己的模型 API Key（加密保存在您的本地文件夹中）。";
      return;
    }
    yield `### 原文聚合摘要（共搜集到 ${citations.length} 条记录）\n\n`;
    for (const c of citations.slice(0, 10)) {
      const snip = cleanText(c.reply_content).replace(/\n/g, " ").slice(0, 160);
      yield `- **[${c.index}] 《${c.thread_title}》**（${c.forum_name}）：${snip}…\n`;
    }
    return;
  }

  const rawHistoryTurns = Array.isArray(options.conversationHistory)
    ? options.conversationHistory.filter((t) => t && String(t.question || "").trim() && String(t.answer || "").trim())
    : [];
  const isFollowup = Boolean((options.previousContext || "").trim() || rawHistoryTurns.length > 0);

  let collabPeerOpinion = "";
  if (settings.collab_mode === "1" && extraTextModels.length > 0) {
    const activePeers = extraTextModels.slice(0, 3);
    const peerNames = activePeers.map((p) => p.name || p.model).join("、");
    if (options.onStatus) {
      await options.onStatus(`协同模式：正在并发汇集 ${activePeers.length} 个协同模型（${peerNames}）交叉分析意见...`);
    }
    const evShort = citations
      .slice(0, 8)
      .map((c) => `[${c.index}] ${c.thread_title}: ${c.reply_content.slice(0, 320)}`)
      .join("\n");
    const peerHistSource =
      rawHistoryTurns.length > 0
        ? rawHistoryTurns
            .slice(-2)
            .map((t, i) => `【前序轮次${i + 1}】问：${t.question.slice(0, 300)}\n答：${t.answer.slice(0, 800)}`)
            .join("\n\n")
        : (options.previousContext || "").trim();
    const peerHistNote = peerHistSource
      ? `前序背景摘要：${fitLegacyPreviousContext(peerHistSource, 2200)}\n`
      : "";
    const peerSys = isFollowup
      ? "你是 we-can-find 多模型协同评审专家。当前为承接前序对话/笔记的深入追问，请用350字以内给出最关键的追问解答要点、核心依据与易漏细节。"
      : "你是 we-can-find 多模型协同评审专家。请针对问题与多源证据，用350字以内给出最关键的结论要点、核心依据与易漏细节。";
    const peerResults = await Promise.all(
      activePeers.map(async (peer) => {
        try {
          const op = await invokeModelOnce(
            peer,
            peerSys,
            `${peerHistNote}问题：${question}\n${(options.mediaSummary || "").slice(0, 1200)}\n证据摘录：\n${evShort}`,
            { temperature: 0.2, maxTokens: 1600, timeoutMs: 35000 }
          );
          return op ? `### 协同参谋：${peer.name || peer.model}\n${op.trim()}` : "";
        } catch {
          return "";
        }
      })
    );
    collabPeerOpinion = peerResults.filter(Boolean).join("\n\n");
  }
  const structureSpec = isFollowup
    ? "本轮为承接上文的**深入追问**，正文第一行必须以 `## 追问深度解答` 开头，随后使用清晰的 `### ` 小节、加粗要点及必要的 Markdown 表格直接回答本轮追问核心。"
    : "正文必须严格采用以下**四段式结构化报告架构**：\n\n" +
      "## 一、核心结论速览\n> 用引用块给出 2~4 条结论明确的直接答案、核心判断与首选建议。\n\n" +
      "## 二、关键对比与深度解析\n- 使用**标准 Markdown 表格**直观对比核心维度/方案/原因（维度或方案 | 核心原理与特点 | 关键条件与参考指标 | 注意事项或局限 | 证据溯源）；\n- 配合简明分点（`### 1. ...`）阐明深层逻辑与关键细节。\n\n" +
      "## 三、多源实证与一线经验\n- 提炼检索到的各来源真实案例、用户实测反馈、具体参数与避坑细节，句末精准标注引用编号如 `[2]`、`[5]`。\n\n" +
      "## 四、可执行建议与避坑指南\n- 按实际执行先后顺序，给出清晰可落地的分步操作建议与检查要点。";

  const sysPrompt =
    "你是 we-can-find 多源信息检索与综合分析专家（添加任何来源，搜索任何信息）。\n" +
    "请充分融合用户所选数据源检索到的多源证据与专业知识，直接撰写一份**逻辑严密、层次分明、排版优美的正式中文 Markdown 报告**。\n\n" +
    `${structureSpec}\n\n` +
    "**铁律要求**：\n" +
    "1. **【高效推演纪律】**：内部思考必须极度精炼（**严格控制在 400 字以内**，严禁逐条复述证据或预写大纲草稿，避免耗时过长导致连接超时），尽快开始输出完整深入的正式中文正文！\n" +
    "2. **【纯净排版】**：正式输出第一行必须直接是 `## ` 二级标题，通篇使用地道严谨的中文（禁止夹杂 Need/Then/Table with rows 等英文草稿词或 `...` 占位符）。\n" +
    "3. 凡引用证据中的具体经验、观点或数据，在句末标注 `[n]` 角标；**严禁把参考原帖作者的个人情况误当成提问者本人的描述**；证据未覆盖的维度请自然补齐说明。\n" +
    "4. 涉及公式、符号或单位时请保持干净易读的纯文本/Markdown 格式，禁止输出多余的 `\\mathrm{}` 或 `\\( ... \\)`。";

  const passImgs = options.visionImages && options.visionImages.length > 0 && textProfile.role_vision ? options.visionImages : null;

  // Dynamic context scaling + silent context-overflow fallback retry (100% -> 55% -> 25%)
  const scaleTiers = [1.0, 0.55, 0.25];
  let yieldedAny = false;
  let lastErr: unknown = null;

  for (let tierIdx = 0; tierIdx < scaleTiers.length; tierIdx++) {
    const scale = scaleTiers[tierIdx];
    const budgets = computeContextCharBudgets(textProfile, scale);
    const promptCites = citations.slice(0, budgets.maxCitations);
    const perCardChars = Math.max(
      550,
      Math.min(budgets.perCardMax, Math.floor(budgets.evidenceChars / Math.max(1, promptCites.length)))
    );
    const evidenceText =
      promptCites.length > 0
        ? promptCites
            .map(
              (c) =>
                `[${c.index}] 来源：${c.forum_name} | 标题：《${c.thread_title}》\n位置：${c.floor_label} ${c.reply_author || ""}\n摘录：\n${c.reply_content.slice(0, perCardChars)}`
            )
            .join("\n\n---\n\n")
        : "（当前未检索到直接匹配的外部原帖，请依据可靠知识积累作答，不加虚构角标。）";

    // Native multi-turn messages array (maximizes memory accuracy & hits upstream Prompt Caching!)
    const historyMessages =
      rawHistoryTurns.length > 0 ? fitConversationHistory(rawHistoryTurns, budgets.historyChars) : [];

    const uParts = [
      // Fallback for legacy clients that only send previousContext without conversationHistory
      historyMessages.length === 0 && options.previousContext
        ? `【前序问答 / 笔记背景】\n${fitLegacyPreviousContext(options.previousContext, budgets.historyChars)}`
        : "",
      options.mediaSummary ? options.mediaSummary.slice(0, Math.floor(6000 * scale)) : "",
      collabPeerOpinion ? `【协同模型交叉意见】\n${collabPeerOpinion.slice(0, 2800)}` : "",
      `【${isFollowup ? "本轮追问" : "用户提问"}】\n${question}`,
      `【检索到的多源证据】\n${evidenceText}`,
    ].filter(Boolean);

    const tierMaxTokens = tierIdx === 0 ? 16384 : tierIdx === 1 ? 8192 : 4096;
    try {
      for await (const delta of streamModelProfile(textProfile, sysPrompt, uParts.join("\n\n"), {
        images: passImgs,
        temperature: 0.25,
        maxTokens: tierMaxTokens,
        requireReportHeading: true,
        isFollowup,
        historyMessages,
        onThinkingProgress: options.onStatus,
        onTruncated: options.onTruncated,
      })) {
        yieldedAny = true;
        yield normalizeScientificChunk(delta);
      }
      return;
    } catch (err) {
      lastErr = err;
      if (!yieldedAny && tierIdx < scaleTiers.length - 1 && isContextOverflowError(err)) {
        const nextPct = Math.round(scaleTiers[tierIdx + 1] * 100);
        if (options.onStatus) {
          await options.onStatus(`检测到上游通道上下文窗口限制，已自动压缩记忆至 ${nextPct}% 无感重试...`);
        }
        continue;
      }
      break;
    }
  }

  if (lastErr) {
    if (options.onTruncated) {
      options.onTruncated({ reason: String(lastErr instanceof Error ? lastErr.message : lastErr).slice(0, 120) });
    }
    yield `\n\n> 生成中断：\`${String(lastErr instanceof Error ? lastErr.message : lastErr)}\`。右侧已保留搜集到的全部原文卡片。`;
  }
}

// ---------------------------------------------------------------------------
// Semantic Turn Locator (Locate which follow-up turn matches a user's vague description)
// ---------------------------------------------------------------------------

export interface TurnDigestInput {
  index: number;
  question: string;
  headings?: string[];
  excerpt?: string;
}

export interface TurnLocateMatch {
  index: number;
  confidence: "high" | "medium" | "low";
  reason: string;
}

export type LocateScope = "turns" | "note" | "sources" | "threads";

export function normalizeLocateScope(raw: unknown): LocateScope {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "sources" || s === "note" || s === "threads") return s;
  return "turns";
}

export function scoreTurnsLocally(
  query: string,
  digests: TurnDigestInput[],
  maxMatches = 4,
  scope: LocateScope = "turns"
): TurnLocateMatch[] {
  const q = String(query || "").trim().toLowerCase();
  if (!q || !Array.isArray(digests) || digests.length === 0) return [];

  const idxMatch = q.match(/^(?:#|第|追问\s*#?)?\s*(\d{1,3})\s*(?:次|轮|条)?$/);
  const directIdx = idxMatch ? Number(idxMatch[1]) : -1;

  const tokens = Array.from(
    new Set(
      q
        .split(/[\s,，。！？、;；:：/|]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 1)
    )
  );
  const cjk = q.replace(/[^\u4e00-\u9fff]/g, "");
  const bigrams: string[] = [];
  for (let i = 0; i < cjk.length - 1; i++) {
    bigrams.push(cjk.slice(i, i + 2));
  }
  const uniqueBigrams = Array.from(new Set(bigrams));

  const scored: Array<{ index: number; score: number; hitInQ: boolean; hitInH: boolean }> = [];
  for (const d of digests) {
    const idx = Number(d.index);
    if (!Number.isInteger(idx) || idx < 0) continue;
    const qLow = String(d.question || "").toLowerCase();
    const hLow = (Array.isArray(d.headings) ? d.headings.join(" ") : "").toLowerCase();
    const eLow = String(d.excerpt || "").toLowerCase();

    let score = 0;
    let hitInQ = false;
    let hitInH = false;

    if (directIdx >= 0 && idx === directIdx) {
      score += 100;
      hitInQ = true;
    }
    if (qLow.includes(q)) {
      score += 24;
      hitInQ = true;
    }
    if (hLow.includes(q)) {
      score += 18;
      hitInH = true;
    }
    if (eLow.includes(q)) {
      score += 12;
    }
    for (const tk of tokens) {
      if (tk.length < 2 && tokens.length > 1) continue;
      if (qLow.includes(tk)) {
        score += 6;
        hitInQ = true;
      }
      if (hLow.includes(tk)) {
        score += 4;
        hitInH = true;
      }
      if (eLow.includes(tk)) {
        score += 2.5;
      }
    }
    for (const bg of uniqueBigrams) {
      if (qLow.includes(bg)) {
        score += 3;
        hitInQ = true;
      }
      if (hLow.includes(bg)) {
        score += 2;
        hitInH = true;
      }
      if (eLow.includes(bg)) {
        score += 1.2;
      }
    }
    if (score > 0) {
      scored.push({ index: idx, score, hitInQ, hitInH });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const isSourceLike = scope === "sources" || scope === "threads";
  return scored.slice(0, Math.max(1, maxMatches)).map((item, rank) => ({
    index: item.index,
    confidence: item.score >= 16 || (rank === 0 && item.score >= 8) ? "high" : item.score >= 6 ? "medium" : "low",
    reason:
      directIdx >= 0 && item.index === directIdx
        ? isSourceLike
          ? `按编号直达该条原帖`
          : `按序号直达第 ${item.index} 轮`
        : item.hitInQ
        ? isSourceLike
          ? "原帖标题或来源与描述高度相关"
          : "提问内容与描述高度相关"
        : item.hitInH
        ? isSourceLike
          ? "原帖关键标签/楼层与描述相关"
          : "该轮解答小节标题命中相关主题"
        : isSourceLike
        ? "原帖正文或热评包含相关观点与细节"
        : "该轮解答正文包含相关细节",
  }));
}

export function parseLocateTurnsJson(rawText: string, validIndices: Set<number>, maxMatches = 4): TurnLocateMatch[] {
  const s = String(rawText || "").trim();
  if (!s) return [];
  const candidates: string[] = [];
  const fenceMatch = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) candidates.push(fenceMatch[1].trim());
  const objMatch = s.match(/\{[\s\S]*\}/);
  if (objMatch) candidates.push(objMatch[0]);
  const arrMatch = s.match(/\[[\s\S]*\]/);
  if (arrMatch) candidates.push(arrMatch[0]);

  let parsed: unknown = null;
  for (const c of candidates) {
    try {
      parsed = JSON.parse(c);
      break;
    } catch {
      // try next slice
    }
  }
  if (!parsed) return [];

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { matches?: unknown }).matches)
    ? ((parsed as { matches: unknown[] }).matches)
    : [];

  const seen = new Set<number>();
  const out: TurnLocateMatch[] = [];
  for (const rawItem of list) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const rec = rawItem as Record<string, unknown>;
    const idx = Number(rec.index);
    if (!Number.isInteger(idx) || !validIndices.has(idx) || seen.has(idx)) continue;
    seen.add(idx);
    const confRaw = String(rec.confidence || "medium").toLowerCase();
    const confidence: "high" | "medium" | "low" =
      confRaw === "high" || confRaw === "low" ? confRaw : "medium";
    const reason = String(rec.reason || "与您的描述语义匹配").replace(/\s+/g, " ").trim().slice(0, 120);
    out.push({ index: idx, confidence, reason });
    if (out.length >= Math.max(1, maxMatches)) break;
  }
  return out;
}

export function buildLocatePrompt(
  query: string,
  safeDigests: TurnDigestInput[],
  scope: LocateScope = "turns"
): { sysPrompt: string; userText: string; maxMatches: number } {
  const isSourceLike = scope === "sources" || scope === "threads";
  const maxMatches = isSourceLike ? 5 : 4;
  const excerptBudget = isSourceLike ? 520 : 420;

  const catalog = safeDigests
    .map((d) => {
      if (isSourceLike) {
        const hStr =
          Array.isArray(d.headings) && d.headings.length
            ? `\n  元信息：${d.headings.slice(0, 6).join(" · ").slice(0, 180)}`
            : "";
        const eStr = d.excerpt ? `\n  正文与评论摘要：${String(d.excerpt).replace(/\s+/g, " ").slice(0, excerptBudget)}` : "";
        return `[原帖候选 index=${d.index}]\n  标题：${String(d.question || "").slice(0, 200)}${hStr}${eStr}`;
      }
      const lbl =
        scope === "note"
          ? `笔记段落 (index=${d.index})`
          : Number(d.index) === 0
          ? "主报告 (index=0)"
          : `追问 #${d.index} (index=${d.index})`;
      const hStr =
        Array.isArray(d.headings) && d.headings.length
          ? `\n  小节：${d.headings.slice(0, 10).join(" / ").slice(0, 220)}`
          : "";
      const eStr = d.excerpt ? `\n  摘要：${String(d.excerpt).replace(/\s+/g, " ").slice(0, excerptBudget)}` : "";
      return `[${lbl}]\n  ${scope === "note" ? "标题" : "问题"}：${String(d.question || "").slice(0, 180)}${hStr}${eStr}`;
    })
    .join("\n\n");

  const sysPrompt = isSourceLike
    ? "你是 we-can-find 原帖与评论语义检索助手。用户正在检索多篇原帖正文与评论楼层。\n" +
      "请根据用户的关键词或模糊描述，从下方候选原帖中找出最匹配的 1~5 篇（按相关度从高到低排序），并在 reason 中一句话点明是原帖正文还是哪条评论/观点命中。\n" +
      "【严格输出要求】：只输出一个合法 JSON 对象，禁止输出任何 Markdown 解释文字：\n" +
      '{"matches":[{"index":0,"confidence":"high","reason":"一句话说明命中的正文或评论要点（40字以内）"}]}\n' +
      '规则：index 必须严格来自候选列表中的真实整数；若完全无关返回 {"matches":[]}。'
    : scope === "note"
    ? "你是 we-can-find 笔记目录精准定位助手。用户正在长笔记的多轮问答或章节中回找特定内容。\n" +
      "请根据用户的模糊描述，从下方候选目录中找出最匹配的 1~3 处（按相关度从高到低排序）。\n" +
      "【严格输出要求】：只输出一个合法 JSON 对象，禁止输出任何 Markdown 解释文字：\n" +
      '{"matches":[{"index":1,"confidence":"high","reason":"一句话说明命中的轮次或小节（35字以内）"}]}\n' +
      '规则：index 必须严格来自候选列表中的真实整数；若完全无关返回 {"matches":[]}。'
    : "你是 we-can-find 对话目录精准定位助手。用户正在回找某次多轮追问中的特定轮次。\n" +
      "请根据用户的模糊描述，从下方候选轮次目录中找出最匹配的 1~3 个轮次（按相关度从高到低排序）。\n" +
      "【严格输出要求】：只输出一个合法 JSON 对象，禁止输出任何 Markdown 解释文字：\n" +
      '{"matches":[{"index":1,"confidence":"high","reason":"一句话说明为何匹配（35字以内）"}]}\n' +
      '规则：index 必须严格来自候选列表中的真实整数；若完全无关返回 {"matches":[]}。';

  const headingLabel = isSourceLike
    ? "【候选原帖与评论目录】"
    : scope === "note"
    ? "【本篇笔记目录】"
    : "【本次对话全部轮次目录】";
  const userText = `【用户想找的内容描述】\n${query.slice(0, 300)}\n\n${headingLabel}\n${catalog}`;
  return { sysPrompt, userText, maxMatches };
}

export async function locateConversationTurns(
  query: string,
  digests: TurnDigestInput[],
  settings: NormalizedSettings,
  scope: LocateScope = "turns"
): Promise<{ mode: "ai" | "local_fallback"; model?: string; matches: TurnLocateMatch[]; note?: string }> {
  const q = String(query || "").trim();
  const safeScope = normalizeLocateScope(scope);
  const safeDigests = (Array.isArray(digests) ? digests : [])
    .filter((d) => d && Number.isInteger(Number(d.index)) && Number(d.index) >= 0)
    .slice(0, 50);
  if (!q || safeDigests.length === 0) {
    return { mode: "local_fallback", matches: [] };
  }

  const validIndices = new Set(safeDigests.map((d) => Number(d.index)));
  const { sysPrompt, userText, maxMatches } = buildLocatePrompt(q, safeDigests, safeScope);
  const { rewriteProfile, textProfile } = resolveRoleModels(settings);
  const targetProfile = rewriteProfile || textProfile;
  if (!targetProfile) {
    return {
      mode: "local_fallback",
      matches: scoreTurnsLocally(q, safeDigests, maxMatches, safeScope),
      note: "尚未配置 AI 模型，已使用本地智能匹配",
    };
  }

  try {
    const raw = await invokeModelOnce(targetProfile, sysPrompt, userText, {
      temperature: 0,
      maxTokens: 700,
      timeoutMs: 18000,
      reasoningEffort: "low",
    });
    const aiMatches = parseLocateTurnsJson(raw, validIndices, maxMatches);
    if (aiMatches.length > 0) {
      return { mode: "ai", model: targetProfile.name || targetProfile.model, matches: aiMatches };
    }
    const localHits = scoreTurnsLocally(q, safeDigests, maxMatches, safeScope);
    const emptyMsg =
      safeScope === "sources" || safeScope === "threads"
        ? "未找到与该描述明显相关的原帖或评论"
        : "未找到与该描述明显相关的内容";
    return {
      mode: "ai",
      model: targetProfile.name || targetProfile.model,
      matches: localHits,
      note: localHits.length ? "已结合语义与关键词为您匹配" : emptyMsg,
    };
  } catch {
    return {
      mode: "local_fallback",
      matches: scoreTurnsLocally(q, safeDigests, maxMatches, safeScope),
      note: "AI 定位通道暂不可用，已自动切换本地智能匹配",
    };
  }
}
