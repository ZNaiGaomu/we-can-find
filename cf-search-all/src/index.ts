import {
  authenticateUser,
  changeUserPasswords,
  extractBearerUser,
  extractJwtPayload,
  registerUser,
  verifyUserSecondPassword,
} from "./auth";
import {
  analyzeAndRewriteQueries,
  analyzeUploadedMedia,
  buildHeuristicQueryPlan,
  fetchUpstreamModels,
  filterAndRankThreads,
  invokeModelOnce,
  locateConversationTurns,
  normalizeLocateScope,
  normalizeStatelessSettings,
  resolveRoleModels,
  streamBatterySynthesis,
} from "./ai_engine";
import {
  aggregateThreadIntoCard,
  collectGenericWebSource,
  collectMuchongFast,
  collectSingleThreadUrl,
  collectZhihuHttpFallback,
  normalizeCanonicalThreadUrl,
  normalizeScientificText,
  pickPlatformCookies,
  searchRedditForum,
} from "./collector";
import type {
  AttachmentItem,
  CitationCard,
  CollectedThread,
  ConversationTurn,
  Env,
  ForumConfig,
  ModelProfile,
  QueryPlan,
  SourceReceipt,
} from "./types";

const WEB_APP_VERSION = "5.36";

const SEC_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  ...SEC_HEADERS,
};

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function errResp(detail: string, status = 400): Response {
  return jsonResp({ detail, error: detail }, status);
}

async function parseJsonBody<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// ---------------------------------------------------------------------------
// SSE Real-Time Research Pipeline (/api/ask/stream)
// ---------------------------------------------------------------------------

interface AskRequestBody {
  question?: string;
  live_collect?: boolean;
  forum_ids?: number[];
  previous_context?: string;
  conversation_history?: ConversationTurn[];
  reuse_citations?: CitationCard[];
  attachments?: AttachmentItem[];
  is_followup?: boolean;
  parent_qa_id?: number | null;
  stateless?: boolean;
  user_settings?: unknown;
  user_forums?: ForumConfig[];
  user_cookies?: Record<string, unknown>;
  client_collected_threads?: CollectedThread[];
  precomputed_plan?: QueryPlan | null;
  companion_meta?: {
    installed?: boolean;
    version?: string;
    notes?: Record<string, string>;
  };
}

function handleAskStream(req: Request, ctx: ExecutionContext): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  let streamClosed = false;

  const sendEvent = async (ev: Record<string, unknown>) => {
    if (streamClosed) return;
    try {
      await writer.write(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
    } catch {
      streamClosed = true;
    }
  };

  // Periodic SSE comment ping every 8s keeps long reasoning streams alive across edge proxies & NATs
  const pingTimer = setInterval(() => {
    if (streamClosed) return;
    writer.write(encoder.encode(`: ping\n\n`)).catch(() => {
      streamClosed = true;
    });
  }, 8000);

  const runPromise = (async () => {
    const tStart = Date.now();
    try {
      const body = await parseJsonBody<AskRequestBody>(req);
      let question = String(body.question || "").trim();
      const attachments = Array.isArray(body.attachments) ? body.attachments : [];
      if (!question && attachments.length === 0) {
        await sendEvent({ type: "delta", text: "请输入问题或上传附件。" });
        await sendEvent({ type: "done", id: Date.now(), stateless: true, citations_count: 0, source_receipts: [] });
        return;
      }
      if (!question && attachments.length > 0) {
        question = "请分析我上传的图片/文档内容，并检索总结相关信息与经验。";
      }

      const settings = normalizeStatelessSettings(body.user_settings);
      const { visionProfile } = resolveRoleModels(settings);
      const liveCollect = body.live_collect !== false;
      const isFollowup = Boolean(body.is_followup);

      // Stage 1: Inline Multimodal Attachments
      let mediaSummary = "";
      let visionImages: Array<{ mime: string; b64: string }> = [];
      if (attachments.length > 0) {
        await sendEvent({ type: "status", message: `正在解析上传的 ${attachments.length} 个附件...` });
        const med = await analyzeUploadedMedia(question, attachments, visionProfile);
        mediaSummary = med.mediaSummary;
        visionImages = med.visionImages;
      }

      // Stage 2: Query Rewriting
      let plan: QueryPlan;
      if (body.precomputed_plan && Array.isArray(body.precomputed_plan.zh_queries) && body.precomputed_plan.zh_queries.length > 0) {
        plan = body.precomputed_plan;
      } else if (liveCollect) {
        await sendEvent({ type: "status", message: "正在深度剖析问题并定制各来源检索式..." });
        plan = await analyzeAndRewriteQueries(question, settings, isFollowup ? body.previous_context || "" : "", mediaSummary);
      } else {
        plan = buildHeuristicQueryPlan(question);
      }

      const zhQueries = plan.zh_queries;
      const enQueries = plan.en_queries?.length ? plan.en_queries : [plan.en_query];

      if (liveCollect) {
        await sendEvent({
          type: "keywords",
          keywords_zh: zhQueries.join(" / "),
          keywords_en: plan.en_query,
          intent: plan.intent_summary || "",
        });
      }

      const allCitations: CitationCard[] = [];
      const collectedThreadsForClient: CollectedThread[] = [];
      const seenUrls = new Set<string>();
      let newlyCollected = 0;

      if (Array.isArray(body.reuse_citations)) {
        for (const pc of body.reuse_citations) {
          const cu = normalizeCanonicalThreadUrl(pc.thread_url || pc.direct_url || "");
          if (cu) {
            seenUrls.add(cu);
          } else if (pc.forum_name || pc.thread_title) {
            seenUrls.add(`title:${pc.forum_name || ""}:${pc.thread_title || ""}`);
          }
          allCitations.push(pc);
        }
      }

      let nextCitationIndex = allCitations.reduce(
        (maxIdx, c) => Math.max(maxIdx, Number(c.index || 0)),
        allCitations.length
      );

      const registerCitation = (th: CollectedThread): CitationCard | null => {
        const previewCard = aggregateThreadIntoCard(th, nextCitationIndex + 1);
        if (!previewCard) return null;
        const canonUrl = normalizeCanonicalThreadUrl(previewCard.thread_url || previewCard.direct_url);
        const dedupKey = canonUrl || `title:${previewCard.forum_name}:${previewCard.thread_title}`;
        if (seenUrls.has(dedupKey)) return null;
        nextCitationIndex += 1;
        previewCard.index = nextCitationIndex;
        seenUrls.add(dedupKey);
        allCitations.push(previewCard);
        return previewCard;
      };

      const sourceReceiptsFinal: SourceReceipt[] = [];

      // Stage 3: Multi-Source Concurrent Retrieval
      if (liveCollect) {
        const rawForums = Array.isArray(body.user_forums) ? body.user_forums : [];
        const allowedSet = Array.isArray(body.forum_ids) ? new Set(body.forum_ids.map(Number)) : null;
        const enabledForums = rawForums.filter(
          (f) => f && Boolean(f.enabled) && (!allowedSet || allowedSet.has(Number(f.id)))
        );

        // Index companion-extension co-collected threads by forum_id or host
        const clientByFid = new Map<number, CollectedThread[]>();
        const clientXhs: CollectedThread[] = [];
        const clientZhihu: CollectedThread[] = [];
        for (const cth of body.client_collected_threads || []) {
          if (!cth || typeof cth !== "object") continue;
          if (cth.forum_id !== undefined && cth.forum_id !== null) {
            const k = Number(cth.forum_id);
            const arr = clientByFid.get(k) || [];
            arr.push(cth);
            clientByFid.set(k, arr);
          }
          const uLow = String(cth.url || "").toLowerCase();
          const fnLow = String(cth.forum_name || "").toLowerCase();
          if (uLow.includes("xiaohongshu.com") || fnLow.includes("小红书")) clientXhs.push(cth);
          else if (uLow.includes("zhihu.com") || fnLow.includes("知乎")) clientZhihu.push(cth);
        }

        if (enabledForums.length > 0) {
          const namesStr = enabledForums
            .slice(0, 6)
            .map((f) => f.name.split("·")[0].trim())
            .join("、");
          await sendEvent({ type: "status", message: `正在并发检索：${namesStr} ...` });
          await sendEvent({
            type: "source_init",
            sources: enabledForums.map((f) => ({
              forum_id: Number(f.id),
              forum_name: f.name,
              target: Math.max(1, Number(f.max_results || 5)),
            })),
          });

          // Run all enabled sources concurrently and stream citations & receipts as each completes!
          await Promise.all(
            enabledForums.map(async (f) => {
              const fid = Number(f.id);
              const fMax = Math.max(1, Number(f.max_results || 5));
              let hostLow = "";
              try {
                hostLow = new URL(f.base_url).hostname.toLowerCase();
              } catch {
                hostLow = (f.base_url || "").toLowerCase();
              }
              const srcType = f.source_type || "web_forum";

              let rawCands: CollectedThread[] = [];
              let note = "";

              const pre =
                clientByFid.get(fid) ||
                (hostLow.includes("xiaohongshu.com") && clientXhs.length ? clientXhs : null) ||
                (hostLow.includes("zhihu.com") && clientZhihu.length ? clientZhihu : null);

              if (pre && pre.length > 0) {
                rawCands = pre.map((it) => ({ ...it, forum_id: fid, forum_name: it.forum_name || f.name }));
                note = "由本机浏览器伴侣实采并经 AI 相关性筛选";
              } else if (srcType === "notebooklm" || hostLow.includes("notebooklm.google.com")) {
                rawCands = [];
                note = "云端多用户无状态模式严格隔离，不共享站长笔记本（本地个人版支持 NotebookLM MCP 桥接）";
              } else if (hostLow.includes("muchong.com")) {
                const mc = await collectMuchongFast(
                  f,
                  zhQueries,
                  Math.min(45, Math.max(fMax + 8, Math.ceil(fMax * 1.5))),
                  plan,
                  pickPlatformCookies(body.user_cookies, hostLow)
                );
                rawCands = mc.threads;
                note = mc.note;
              } else if (hostLow.includes("reddit.com")) {
                const rd = await searchRedditForum(
                  f,
                  enQueries,
                  Math.min(40, Math.max(fMax + 6, Math.ceil(fMax * 1.5))),
                  plan
                );
                rawCands = rd.threads;
                note = rd.note;
              } else if (hostLow.includes("zhihu.com")) {
                const zh = await collectZhihuHttpFallback(
                  f,
                  zhQueries,
                  Math.min(40, Math.max(fMax + 8, Math.ceil(fMax * 1.6))),
                  plan,
                  pickPlatformCookies(body.user_cookies, hostLow)
                );
                rawCands = zh.threads;
                const compZhNote = body.companion_meta?.notes?.zhihu || "";
                note =
                  rawCands.length > 0
                    ? zh.note
                    : compZhNote ||
                      (body.companion_meta?.installed
                        ? "本机伴侣扩展已运行，但本次未从知乎检索到匹配结果（可确认知乎是否需要刷新登录或验证）"
                        : zh.note);
              } else if (hostLow.includes("xiaohongshu.com")) {
                rawCands = [];
                const compXhsNote = body.companion_meta?.notes?.xiaohongshu || "";
                note =
                  compXhsNote ||
                  (body.companion_meta?.installed
                    ? "本机伴侣扩展已运行，但本次未从小红书检索到匹配笔记（可确认浏览器内小红书是否已登录或触发安全验证）"
                    : "请在「数据源」页下载并启用浏览器伴侣扩展 v2.1.0，即可使用您自己的小红书登录态在后台静默采帖");
              } else {
                const isEnHost = /(?:^|\.)(?:en\.wikipedia\.org|stackoverflow\.com|stackexchange\.com|arxiv\.org|news\.ycombinator\.com|github\.com)$/.test(hostLow);
                const useEn = (f.lang || "").toLowerCase() === "en" || isEnHost;
                const genericQs = useEn ? (enQueries.length ? enQueries : zhQueries) : zhQueries;
                const gen = await collectGenericWebSource(
                  f,
                  genericQs,
                  Math.min(50, Math.max(fMax + 10, Math.ceil(fMax * 2.2))),
                  plan,
                  pickPlatformCookies(body.user_cookies, hostLow)
                );
                rawCands = gen.threads;
                const compCustomNote = body.companion_meta?.notes?.[String(fid)] || "";
                note = rawCands.length > 0 ? gen.note : compCustomNote || gen.note;
              }

              // Deduplicate candidates strictly by canonical URL (only use title fallback when URL is missing!)
              const uniqueRawCands: CollectedThread[] = [];
              const localSeen = new Set<string>();
              let skippedExisting = 0;
              for (const rc of rawCands) {
                const canonUrl = normalizeCanonicalThreadUrl(rc.url || "");
                const dedupKey = canonUrl || `title:${rc.forum_name || f.name}:${rc.title}`;
                if (localSeen.has(dedupKey)) continue;
                localSeen.add(dedupKey);
                if (seenUrls.has(dedupKey)) {
                  skippedExisting++;
                  continue;
                }
                uniqueRawCands.push(rc);
              }

              // Request extra ranked cushion so registration always fulfills exact fMax quota when legitimate candidates exist!
              const rankQuota = Math.max(fMax + 6, Math.ceil(fMax * 1.25));
              const curated =
                uniqueRawCands.length > 0
                  ? await filterAndRankThreads(question, uniqueRawCands, rankQuota, plan, settings)
                  : [];
              let cnt = 0;
              for (const cth of curated) {
                if (cnt >= fMax) break;
                cth.forum_id = fid;
                cth.forum_name = cth.forum_name || f.name;
                const added = registerCitation(cth);
                if (!added) continue;
                cnt++;
                newlyCollected++;
                collectedThreadsForClient.push({
                  ...cth,
                  title: normalizeScientificText(cth.title || cth.url),
                  question_content: normalizeScientificText(cth.question_content || ""),
                  tags: zhQueries[0],
                });
                await sendEvent({ type: "citation", citation: added });
              }

              let finalNote = note.trim();
              if (finalNote && /(登录|验证|过期|伴侣)/.test(finalNote)) {
                await sendEvent({ type: "warning", message: finalNote });
              }
              if (cnt === 0) {
                if (uniqueRawCands.length === 0 && skippedExisting > 0) {
                  finalNote = `本轮检索到的 ${skippedExisting} 篇候选均已在前序轮次中收录（无重复新增）`;
                } else if (rawCands.length > 0) {
                  finalNote = `共检索 ${rawCands.length} 篇候选帖，均不符合本问题相关性要求（已自动筛除无关噪音）`;
                } else if (!finalNote) {
                  finalNote = "未检索到与当前问题匹配的原帖";
                }
              } else if (uniqueRawCands.length > cnt) {
                finalNote = `深度多检 ${rawCands.length} 篇候选帖${skippedExisting > 0 ? `（跳过 ${skippedExisting} 篇前轮已收）` : ""}，精选新增 ${cnt} 篇高匹配度原帖`;
              } else if (cnt > 0 && skippedExisting > 0) {
                finalNote = `新增 ${cnt} 篇高匹配度原帖（另有 ${skippedExisting} 篇已在前序轮次中收录）`;
              } else if (cnt > 0 && cnt < fMax && !finalNote) {
                finalNote = `共匹配到 ${cnt} 篇高质量相关结果（已全部展示）`;
              }

              const rec: SourceReceipt = {
                forum_id: fid,
                forum_name: f.name,
                count: cnt,
                target: fMax,
                raw_fetched: rawCands.length,
                note: finalNote,
              };
              sourceReceiptsFinal.push(rec);
              await sendEvent({ type: "source_receipt", receipt: rec });
            })
          );
        }
      } else if (!body.reuse_citations && Array.isArray(body.client_collected_threads)) {
        // Local-only mode (`live_collect === false`): render visitor's own local-vault threads
        for (const lth of body.client_collected_threads.slice(0, 16)) {
          const added = registerCitation(lth);
          if (added) await sendEvent({ type: "citation", citation: added });
        }
      }

      // Stage 4: Stream 4-Section Authoritative Synthesis (micro-batch deltas to cut Worker CPU by 15x!)
      await sendEvent({
        type: "status",
        message: isFollowup
          ? `正在承接上文并综合 ${allCitations.length} 条溯源记录深度解答追问...`
          : `正在综合 ${allCitations.length} 条溯源记录撰写解答...`,
      });
      const answerParts: string[] = [];
      let pendingDelta = "";
      let lastFlushAt = Date.now();
      let wasTruncated = false;
      let truncateReason = "";
      const flushDelta = async () => {
        if (!pendingDelta) return;
        const toSend = pendingDelta;
        pendingDelta = "";
        lastFlushAt = Date.now();
        await sendEvent({ type: "delta", text: toSend });
      };

      for await (const delta of streamBatterySynthesis(question, allCitations, settings, {
        previousContext: body.previous_context || "",
        conversationHistory: Array.isArray(body.conversation_history) ? body.conversation_history : undefined,
        mediaSummary,
        visionImages,
        onStatus: async (msg) => {
          await flushDelta();
          await sendEvent({ type: "status", message: msg });
        },
        onTruncated: (info) => {
          wasTruncated = true;
          truncateReason = info.reason || "truncated";
        },
      })) {
        if (streamClosed) break;
        answerParts.push(delta);
        pendingDelta += delta;
        if (pendingDelta.length >= 48 || Date.now() - lastFlushAt >= 55) {
          await flushDelta();
        }
      }
      await flushDelta();

      const durationSec = Math.round(((Date.now() - tStart) / 1000) * 100) / 100;
      console.log(
        JSON.stringify({
          event: "ask_stream_done",
          is_followup: isFollowup,
          citations: allCitations.length,
          duration_sec: durationSec,
          truncated: wasTruncated,
          truncate_reason: truncateReason || undefined,
          sources: sourceReceiptsFinal.map((r) => ({ name: r.forum_name, count: r.count })),
        })
      );

      await sendEvent({
        type: "done",
        id: body.parent_qa_id || Date.now(),
        stateless: true,
        answer: normalizeScientificText(answerParts.join("")),
        citations: allCitations,
        collected_threads: collectedThreadsForClient,
        keywords_zh: zhQueries.join(" / "),
        keywords_en: plan.en_query,
        duration_sec: durationSec,
        newly_collected_threads: newlyCollected,
        citations_count: allCitations.length,
        source_receipts: sourceReceiptsFinal,
        truncated: wasTruncated,
        truncate_reason: truncateReason,
      });
    } catch (err) {
      await sendEvent({
        type: "delta",
        text: `\n\n> 检索执行异常：${String(err instanceof Error ? err.message : err)}`,
      });
      await sendEvent({ type: "done", id: Date.now(), stateless: true, citations_count: 0, source_receipts: [] });
    } finally {
      clearInterval(pingTimer);
      if (!streamClosed) {
        streamClosed = true;
        try {
          await writer.close();
        } catch {
          // ignore already-closed stream
        }
      }
    }
  })();

  ctx.waitUntil(runPromise);

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      ...CORS_HEADERS,
    },
  });
}

// ---------------------------------------------------------------------------
// Worker Main Fetch Router
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Auth Endpoints (Cloudflare D1 — password hashes only!)
    if (path === "/api/auth/register" && request.method === "POST") {
      const b = await parseJsonBody<{ username?: string; password?: string; second_password?: string }>(request);
      const res = await registerUser(env, b.username || "", b.password || "", b.second_password || "");
      if (res.error || !res.user) return errResp(res.error || "注册失败", 400);
      return jsonResp({ ok: true, user: res.user, token: res.user.token });
    }

    if (path === "/api/auth/login" && request.method === "POST") {
      const b = await parseJsonBody<{ username?: string; password?: string; second_password?: string }>(request);
      const res = await authenticateUser(env, b.username || "", b.password || "", b.second_password);
      if (res.error || !res.user) return errResp(res.error || "登录失败", 401);
      return jsonResp({ ok: true, user: res.user, token: res.user.token });
    }

    if (path === "/api/auth/me" && request.method === "GET") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("登录状态已过期，请重新登录", 401);
      return jsonResp({ ok: true, user });
    }

    if (path === "/api/auth/verify-second" && request.method === "POST") {
      // Single D1 query: verify signed JWT cryptographically (0.1ms) then verify second password directly
      const payload = await extractJwtPayload(env, request);
      if (!payload) return errResp("请先登录账号", 401);
      const b = await parseJsonBody<{ second_password?: string }>(request);
      const ok = await verifyUserSecondPassword(env, Number(payload.sub), b.second_password || "");
      if (!ok) return errResp("二次密码不正确，无法解锁本地加密存档", 403);
      return jsonResp({ ok: true, username: payload.username });
    }

    if (path === "/api/auth/change-passwords" && request.method === "POST") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("请先登录账号", 401);
      const b = await parseJsonBody<{
        old_password?: string;
        old_second_password?: string;
        new_password?: string | null;
        new_second_password?: string | null;
      }>(request);
      const res = await changeUserPasswords(
        env,
        user.id,
        b.old_password || "",
        b.old_second_password || "",
        b.new_password,
        b.new_second_password
      );
      if (!res.ok) return errResp(res.error || "修改密码失败", 400);
      return jsonResp({ ok: true });
    }

    // 2. Companion Extension Download (served straight from Workers Static Assets!)
    if (path === "/api/companion/download" && request.method === "GET") {
      const assetReq = new Request(new URL("/we-can-find-companion.zip", url.origin));
      const assetResp = await env.ASSETS.fetch(assetReq);
      if (!assetResp.ok) return errResp("伴侣扩展包暂未就绪", 404);
      const hdrs = new Headers(assetResp.headers);
      hdrs.set("Content-Type", "application/zip");
      hdrs.set("Content-Disposition", 'attachment; filename="we-can-find-companion.zip"');
      hdrs.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return new Response(assetResp.body, { status: 200, headers: hdrs });
    }

    // 3. Legacy Export Notice (Cloud version has no host experience.db)
    if (path === "/api/legacy-export" && request.method === "GET") {
      return errResp("「旧本地库一键迁移」仅适用于本机 Python 版迁移旧 experience.db；云端版请直接点击「选择本地存档文件夹」绑定您电脑上的本地文件夹即可立即互通！", 400);
    }

    // 4. Stateless Model Connectivity Test (requires logged-in JWT to prevent open-proxy abuse)
    if (path === "/api/settings/test-profile" && request.method === "POST") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("请先登录后再测试模型接口", 401);
      const prof = await parseJsonBody<ModelProfile>(request);
      try {
        const reply = await invokeModelOnce(
          prof,
          "你是 we-can-find 智能检索助手，请用几个字简短回复「连接正常」。",
          "测试连接",
          { temperature: 0.1, maxTokens: 300, timeoutMs: 20000 }
        );
        return jsonResp({ ok: true, reply });
      } catch (err) {
        return jsonResp({ ok: false, error: String(err instanceof Error ? err.message : err) });
      }
    }

    // 4b. Stateless Upstream Model List Fetch (requires logged-in JWT + SSRF protected)
    if (path === "/api/settings/fetch-models" && request.method === "POST") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("请先登录后再拉取上游模型列表", 401);
      const b = await parseJsonBody<{ provider?: string; base_url?: string; api_key?: string }>(request);
      try {
        const models = await fetchUpstreamModels(b.provider || "openai_compatible", b.base_url || "", b.api_key || "");
        return jsonResp({ ok: true, count: models.length, models });
      } catch (err) {
        return jsonResp({ ok: false, error: String(err instanceof Error ? err.message : err), models: [] });
      }
    }

    // 5. Stateless Query Rewrite (requires logged-in JWT)
    if (path === "/api/query-rewrite" && request.method === "POST") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("请先登录后再发起检索", 401);
      const b = await parseJsonBody<{
        question?: string;
        user_settings?: unknown;
        previous_context?: string;
        media_summary?: string;
        is_followup?: boolean;
      }>(request);
      const q = String(b.question || "").trim();
      if (!q) return errResp("问题不能为空", 400);
      const settings = normalizeStatelessSettings(b.user_settings);
      const plan = await analyzeAndRewriteQueries(
        q,
        settings,
        b.is_followup ? b.previous_context || "" : "",
        b.media_summary || ""
      );
      return jsonResp({ ok: true, plan });
    }

    // 5b. Stateless AI Semantic Turn Locator for Follow-Up Directory (requires logged-in JWT)
    if (path === "/api/locate-turn" && request.method === "POST") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("请先登录后再使用 AI 追问定位", 401);
      const b = await parseJsonBody<{
        query?: string;
        turns?: Array<{ index: number; question: string; headings?: string[]; excerpt?: string }>;
        scope?: string;
        user_settings?: unknown;
      }>(request);
      const q = String(b.query || "").trim();
      const turns = Array.isArray(b.turns) ? b.turns : [];
      const scope = normalizeLocateScope(b.scope);
      if (!q) return errResp("请输入要定位的描述或关键词", 400);
      if (!turns.length) return jsonResp({ ok: true, mode: "local_fallback", matches: [] });
      const settings = normalizeStatelessSettings(b.user_settings);
      const result = await locateConversationTurns(q, turns, settings, scope);
      return jsonResp({ ok: true, ...result });
    }

    // 6. Zero-Disk Cloud Attachment Reader (Images -> inline base64, Text/CSV/MD/JSON -> inline text)
    if (path === "/api/upload" && request.method === "POST") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("请先登录后再上传附件", 401);
      try {
        const form = await request.formData();
        const files = form.getAll("files");
        const saved: AttachmentItem[] = [];
        for (const entry of files) {
          if (!(entry instanceof File)) continue;
          const name = entry.name || "attachment";
          const ext = name.toLowerCase().slice(name.lastIndexOf("."));
          const isImg = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext);
          const isVid = [".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext);
          if (isVid) {
            return errResp("云端免费版支持图片与文本/CSV/MD/JSON 文档直接分析；大视频抽帧请在本地 Python 版运行", 400);
          }
          if (isImg) {
            if (entry.size > 4 * 1024 * 1024) {
              return errResp(`图片「${name}」超过 4 MB，请压缩后上传`, 400);
            }
            const bytes = new Uint8Array(await entry.arrayBuffer());
            saved.push({
              id: crypto.randomUUID().slice(0, 10),
              filename: name,
              size: entry.size,
              kind: "image",
              mime: entry.type || "image/jpeg",
              b64: bytesToBase64(bytes),
            });
          } else {
            if (entry.size > 300 * 1024) {
              return errResp(`文档「${name}」超过 300 KB，云端版建议直接粘贴关键文本或拆分为小型 CSV/MD/TXT`, 400);
            }
            const text = await entry.text();
            saved.push({
              id: crypto.randomUUID().slice(0, 10),
              filename: name,
              size: entry.size,
              kind: "doc",
              text: text.slice(0, 15000),
            });
          }
        }
        return jsonResp({ ok: true, files: saved });
      } catch (err) {
        return errResp(`读取附件失败: ${String(err)}`, 400);
      }
    }

    // 7. Stateless Single-URL Extractor (requires logged-in JWT + SSRF protected)
    if (path === "/api/collect-url" && request.method === "POST") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("请先登录后再提取单帖", 401);
      const b = await parseJsonBody<{ url?: string; forum_name?: string; user_cookies?: Record<string, unknown> }>(
        request
      );
      const targetUrl = String(b.url || "").trim();
      if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
        return errResp("请输入完整的 http:// 或 https:// 帖子网址", 400);
      }
      let hostLow = "";
      try {
        hostLow = new URL(targetUrl).hostname.toLowerCase();
      } catch {
        return errResp("网址格式无效", 400);
      }
      const ck = pickPlatformCookies(b.user_cookies, hostLow);
      const res = await collectSingleThreadUrl(targetUrl, String(b.forum_name || "").trim(), ck);
      if (res.error || !res.thread) return errResp(res.error || "未能解析该帖子", 422);
      return jsonResp({
        ok: true,
        stateless: true,
        title: res.thread.title,
        replies_count: res.thread.replies.length,
        thread: res.thread,
      });
    }

    // 8. Stateless Real-Time Research SSE Stream (requires logged-in JWT)
    if (path === "/api/ask/stream" && request.method === "POST") {
      const user = await extractBearerUser(env, request);
      if (!user) return errResp("请先登录后再发起检索", 401);
      return handleAskStream(request, ctx);
    }

    // 9. Health check (also exposes live frontend version for mobile/App update detection)
    if (path === "/api/health") {
      return new Response(
        JSON.stringify({
          ok: true,
          service: "we-can-find",
          runtime: "cloudflare-workers",
          web_version: WEB_APP_VERSION,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-cache, no-store, must-revalidate",
            Pragma: "no-cache",
            ...CORS_HEADERS,
          },
        }
      );
    }

    // 10. Static Frontend Assets Fallback (force fresh index.html so normal F5 / WebView always gets latest JS/CSS!)
    const assetResp = await env.ASSETS.fetch(request);
    if (path === "/" || path === "/index.html") {
      const freshHdrs = new Headers(assetResp.headers);
      freshHdrs.set("Cache-Control", "no-cache, no-store, must-revalidate");
      freshHdrs.set("Pragma", "no-cache");
      for (const [k, v] of Object.entries(SEC_HEADERS)) freshHdrs.set(k, v);
      return new Response(assetResp.body, { status: assetResp.status, headers: freshHdrs });
    }
    return assetResp;
  },
};
