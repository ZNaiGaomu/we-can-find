// we-can-find · Self-Hosted Zero-Dependency Visual PDF Export Engine (v5.34)
// Renders structured multi-turn reports, notes, and saved threads onto crisp A4 Canvas pages
// and packs them into standard ISO PDF 1.4 binary bytes (works offline on Desktop, Mobile Web & Android WebView).

(function initWcfPdfExport(globalScope) {
  "use strict";

  const PAGE_W_PX = 1240; // A4 @ 150 DPI
  const PAGE_H_PX = 1754;
  const PAGE_W_PT = 595.28; // Standard A4 in PDF points
  const PAGE_H_PT = 841.89;
  const MARGIN_X = 76;
  const MARGIN_TOP = 68;
  const MARGIN_BOTTOM = 76;
  const CONTENT_W = PAGE_W_PX - MARGIN_X * 2;
  const DEFAULT_MAX_PAGES = 100;

  const SANS_FONT = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Inter", -apple-system, BlinkMacSystemFont, sans-serif';
  const MONO_FONT = '"Cascadia Mono", "Consolas", "SFMono-Regular", "Menlo", monospace';

  const COLORS = {
    bg: "#ffffff",
    ink: "#18181b",
    body: "#27272a",
    muted: "#71717a",
    mutedLight: "#a1a1aa",
    border: "#e4e4e7",
    borderStrong: "#d4d4d8",
    subtle: "#f4f4f5",
    quoteBg: "#f8fafc",
    codeBg: "#f4f4f5",
    codeBorder: "#e4e4e7",
    tableHeadBg: "#f4f4f5",
    tableStripeBg: "#fafafa",
    badgeMainBg: "#f4f4f5",
    badgeMainFg: "#3f3f46",
    badgeTurnBg: "#18181b",
    badgeTurnFg: "#ffffff",
    citeBg: "#f1f5f9",
    citeBorder: "#cbd5e1",
    citeFg: "#0f172a",
    accent: "#18181b",
    link: "#2563eb",
    commentBg: "#fffbeb",
    commentBorder: "#fcd34d",
    commentFg: "#78350f",
  };

  const SUP_MAP = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻" };
  const SUB_MAP = { "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉", "+": "₊", "-": "₋" };

  function mapScriptChars(s, table) {
    return String(s || "").replace(/[0-9+-]/g, (ch) => table[ch] || ch);
  }

  function decodeBasicEntities(str) {
    return String(str || "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&#(\d+);/g, (_, d) => {
        const n = Number(d);
        return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
      });
  }

  function cleanInlineHtml(raw) {
    return decodeBasicEntities(
      String(raw || "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{80,}/g, "[内嵌图片]")
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<sup>([^<]{1,16})<\/sup>/gi, (_, inner) => mapScriptChars(inner, SUP_MAP))
        .replace(/<sub>([^<]{1,16})<\/sub>/gi, (_, inner) => mapScriptChars(inner, SUB_MAP))
        .replace(/<\/?(?:em|strong|b|i|span|mark|font|u|small|del|s)\b[^>]*>/gi, "")
        .replace(/<[^>]+>/g, " ")
    );
  }

  function isTableSeparatorLine(line) {
    const trimmed = String(line || "").trim().replace(/^\|/, "").replace(/\|$/, "");
    if (!trimmed || !trimmed.includes("-")) return false;
    const cells = trimmed.split("|").map((c) => c.trim());
    return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function splitTableRow(line) {
    const raw = String(line || "").trim();
    const inner = raw.replace(/^\|/, "").replace(/\|$/, "");
    const cells = [];
    let cur = "";
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === "\\" && inner[i + 1] === "|") {
        cur += "|";
        i++;
      } else if (inner[i] === "|") {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += inner[i];
      }
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseMarkdownToBlocks(markdown) {
    const src = String(markdown || "").replace(/\r\n?/g, "\n");
    if (!src.trim()) return [];
    const lines = src.split("\n");
    const blocks = [];
    let i = 0;

    const isBlockStart = (idx) => {
      const l = lines[idx] || "";
      const t = l.trim();
      if (!t) return true;
      if (/^```/.test(t)) return true;
      if (/^#{1,6}\s+/.test(t)) return true;
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(t)) return true;
      if (/^>\s?/.test(t)) return true;
      if (/^[-*+•]\s+/.test(t)) return true;
      if (/^\d{1,3}[.)]\s+/.test(t)) return true;
      if (l.includes("|") && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1])) return true;
      return false;
    };

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) {
        i++;
        continue;
      }

      // 1. Fenced code block
      const fenceM = trimmed.match(/^```([a-zA-Z0-9_-]*)/);
      if (fenceM) {
        const lang = fenceM[1] || "";
        i++;
        const codeLines = [];
        while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        blocks.push({ type: "code", lang, text: codeLines.join("\n") });
        continue;
      }

      // 2. Horizontal rule
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        blocks.push({ type: "hr" });
        i++;
        continue;
      }

      // 3. Heading (H1-H6)
      const hM = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (hM) {
        const cleanHText = hM[2].replace(/\s+#+$/, "").trim();
        if (cleanHText) {
          blocks.push({ type: "heading", level: hM[1].length, text: cleanHText });
        }
        i++;
        continue;
      }

      // 4. Table
      if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
        const headers = splitTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length) {
          const rl = lines[i].trim();
          if (!rl || !rl.includes("|") || /^```/.test(rl) || /^#{1,6}\s+/.test(rl)) break;
          const cells = splitTableRow(rl);
          while (cells.length < headers.length) cells.push("");
          rows.push(cells.slice(0, headers.length));
          i++;
        }
        blocks.push({ type: "table", headers, rows });
        continue;
      }

      // 5. Blockquote
      if (/^>\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ""));
          i++;
        }
        const merged = qLines
          .map((x) => x.trim())
          .reduce((acc, cur) => {
            if (!cur) acc.push("");
            else if (acc.length && acc[acc.length - 1] !== "") acc[acc.length - 1] += " " + cur;
            else acc.push(cur);
            return acc;
          }, [])
          .filter((x) => x !== "");
        if (merged.length) blocks.push({ type: "quote", lines: merged });
        continue;
      }

      // 6. Unordered / Ordered list item
      const ulM = line.match(/^(\s*)[-*+•]\s+(.+)$/);
      if (ulM) {
        const indent = Math.min(3, Math.floor((ulM[1] || "").length / 2));
        const parts = [ulM[2].trim()];
        i++;
        while (i < lines.length && lines[i].trim() && !isBlockStart(i)) {
          parts.push(lines[i].trim());
          i++;
        }
        blocks.push({ type: "list", ordered: false, marker: indent > 0 ? "◦" : "•", indent, text: parts.join(" ") });
        continue;
      }
      const olM = line.match(/^(\s*)(\d{1,3})[.)]\s+(.+)$/);
      if (olM) {
        const indent = Math.min(3, Math.floor((olM[1] || "").length / 2));
        const parts = [olM[3].trim()];
        i++;
        while (i < lines.length && lines[i].trim() && !isBlockStart(i)) {
          parts.push(lines[i].trim());
          i++;
        }
        blocks.push({ type: "list", ordered: true, marker: `${olM[2]}.`, indent, text: parts.join(" ") });
        continue;
      }

      // 7. Paragraph
      const pLines = [trimmed];
      i++;
      while (i < lines.length && !isBlockStart(i)) {
        pLines.push(lines[i].trim());
        i++;
      }
      blocks.push({ type: "paragraph", text: pLines.join(" ") });
    }
    return blocks;
  }

  function parseInlineRuns(rawText) {
    const s = cleanInlineHtml(rawText);
    const runs = [];
    let buf = "";
    const flush = () => {
      if (buf) {
        runs.push({ type: "text", text: buf });
        buf = "";
      }
    };

    let i = 0;
    while (i < s.length) {
      // Inline code `...`
      if (s[i] === "`") {
        const end = s.indexOf("`", i + 1);
        if (end > i + 1) {
          flush();
          runs.push({ type: "code", text: s.slice(i + 1, end) });
          i = end + 1;
          continue;
        }
      }
      // Bold **...** or __...__
      if ((s[i] === "*" && s[i + 1] === "*") || (s[i] === "_" && s[i + 1] === "_")) {
        const delim = s.slice(i, i + 2);
        const end = s.indexOf(delim, i + 2);
        if (end > i + 2) {
          flush();
          const inner = s.slice(i + 2, end);
          // Allow [n] citations inside bold text cleanly
          const parts = inner.split(/(\[\d{1,3}\])/g);
          for (const p of parts) {
            if (!p) continue;
            if (/^\[\d{1,3}\]$/.test(p)) runs.push({ type: "cite", text: p });
            else runs.push({ type: "bold", text: p });
          }
          i = end + 2;
          continue;
        }
      }
      // Image ![alt](url) -> render alt label cleanly
      if (s[i] === "!" && s[i + 1] === "[") {
        const closeB = s.indexOf("]", i + 2);
        if (closeB > i + 1 && s[closeB + 1] === "(") {
          const closeP = s.indexOf(")", closeB + 2);
          if (closeP > closeB + 1) {
            flush();
            const alt = s.slice(i + 2, closeB).trim();
            runs.push({ type: "code", text: alt ? `[图: ${alt.slice(0, 32)}]` : "[图片]" });
            i = closeP + 1;
            continue;
          }
        }
      }
      // Link [label](url) OR citation badge [n]
      if (s[i] === "[") {
        const closeB = s.indexOf("]", i + 1);
        if (closeB > i + 1) {
          const inside = s.slice(i + 1, closeB);
          if (s[closeB + 1] === "(") {
            const closeP = s.indexOf(")", closeB + 2);
            if (closeP > closeB + 2) {
              flush();
              runs.push({ type: "link", text: inside, url: s.slice(closeB + 2, closeP) });
              i = closeP + 1;
              continue;
            }
          } else if (/^\d{1,3}$/.test(inside)) {
            flush();
            runs.push({ type: "cite", text: `[${inside}]` });
            i = closeB + 1;
            continue;
          }
        }
      }
      // Single-asterisk italic *...* (only if no leading/trailing space)
      if (s[i] === "*" && s[i + 1] && s[i + 1] !== " " && s[i + 1] !== "*") {
        const end = s.indexOf("*", i + 1);
        if (end > i + 1 && s[end - 1] !== " ") {
          flush();
          runs.push({ type: "italic", text: s.slice(i + 1, end) });
          i = end + 1;
          continue;
        }
      }
      buf += s[i];
      i++;
    }
    flush();
    return runs;
  }

  function tokenizeForWrap(text) {
    // Keep ASCII words/numbers together while allowing Unicode code-point wrapping (never split emoji/surrogate pairs!)
    return String(text || "").match(/[A-Za-z0-9._:/@#%+-]+|\s+|[^\sA-Za-z0-9._:/@#%+-]/gu) || [];
  }

  function wrapRunsToLines(ctx, runs, maxWidth, fontSize, opts = {}) {
    const lineHeight = opts.lineHeight || Math.round(fontSize * 1.62);
    const defaultWeight = opts.weight || 400;
    const defaultColor = opts.color || COLORS.body;
    const lines = [];
    let curSegs = [];
    let curW = 0;

    const pushLine = () => {
      // Trim trailing whitespace on wrapped line
      while (curSegs.length && curSegs[curSegs.length - 1].type === "text" && /^\s+$/.test(curSegs[curSegs.length - 1].text)) {
        curW -= curSegs.pop().width;
      }
      lines.push({ height: lineHeight, segments: curSegs });
      curSegs = [];
      curW = 0;
    };

    const fontFor = (type) => {
      if (type === "bold") return `600 ${fontSize}px ${SANS_FONT}`;
      if (type === "italic") return `italic ${defaultWeight} ${fontSize}px ${SANS_FONT}`;
      if (type === "code") return `500 ${Math.max(12, Math.round(fontSize * 0.88))}px ${MONO_FONT}`;
      if (type === "cite") return `600 ${Math.max(11, Math.round(fontSize * 0.74))}px ${SANS_FONT}`;
      return `${defaultWeight} ${fontSize}px ${SANS_FONT}`;
    };

    const colorFor = (type) => {
      if (type === "bold") return opts.boldColor || COLORS.ink;
      if (type === "link") return COLORS.link;
      if (type === "code") return "#0f172a";
      if (type === "cite") return COLORS.citeFg;
      return defaultColor;
    };

    const addSeg = (seg) => {
      const prev = curSegs[curSegs.length - 1];
      if (
        prev &&
        seg.type !== "cite" &&
        seg.type !== "code" &&
        prev.type === seg.type &&
        prev.font === seg.font &&
        prev.color === seg.color
      ) {
        prev.text += seg.text;
        prev.width += seg.width;
      } else {
        curSegs.push(seg);
      }
      curW += seg.width;
    };

    for (const run of runs || []) {
      if (!run || !run.text) continue;
      const font = fontFor(run.type);
      const color = colorFor(run.type);
      ctx.font = font;

      if (run.type === "cite") {
        const padX = 5;
        const marginX = 2;
        const tw = ctx.measureText(run.text).width;
        const boxW = tw + padX * 2 + marginX * 2;
        if (curSegs.length && curW + boxW > maxWidth) pushLine();
        addSeg({ type: "cite", text: run.text, font, color, width: boxW, textWidth: tw, padX, marginX, fontSize });
        continue;
      }

      if (run.type === "code") {
        const padX = 6;
        const fullW = ctx.measureText(run.text).width + padX * 2 + 4;
        if (fullW <= maxWidth) {
          if (curSegs.length && curW + fullW > maxWidth) pushLine();
          addSeg({ type: "code", text: run.text, font, color, width: fullW, textWidth: fullW - padX * 2 - 4, padX, marginX: 2, fontSize });
          continue;
        }
        // Long inline code: split character-by-character cleanly
        let chunk = "";
        for (const ch of run.text) {
          const next = chunk + ch;
          const nw = ctx.measureText(next).width + padX * 2 + 4;
          if (curW + nw > maxWidth && (chunk || curSegs.length)) {
            if (chunk) {
              const cw = ctx.measureText(chunk).width;
              addSeg({ type: "code", text: chunk, font, color, width: cw + padX * 2 + 4, textWidth: cw, padX, marginX: 2, fontSize });
            }
            pushLine();
            chunk = ch;
          } else {
            chunk = next;
          }
        }
        if (chunk) {
          const cw = ctx.measureText(chunk).width;
          addSeg({ type: "code", text: chunk, font, color, width: cw + padX * 2 + 4, textWidth: cw, padX, marginX: 2, fontSize });
        }
        continue;
      }

      const tokens = tokenizeForWrap(run.text);
      for (const tk of tokens) {
        if (/^\s+$/.test(tk) && curSegs.length === 0) continue;
        const w = ctx.measureText(tk).width;
        if (curW + w <= maxWidth) {
          addSeg({ type: run.type, text: tk, font, color, width: w, fontSize });
        } else if (w <= maxWidth) {
          if (curSegs.length) pushLine();
          if (/^\s+$/.test(tk)) continue;
          addSeg({ type: run.type, text: tk, font, color, width: w, fontSize });
        } else {
          // Very long ASCII word / URL: break by char
          for (const ch of tk) {
            const cw = ctx.measureText(ch).width;
            if (curSegs.length && curW + cw > maxWidth) pushLine();
            addSeg({ type: run.type, text: ch, font, color, width: cw, fontSize });
          }
        }
      }
    }

    if (curSegs.length || lines.length === 0) {
      pushLine();
    }
    return lines;
  }

  function fillRoundRect(ctx, x, y, w, h, r, fillColor, strokeColor, lineWidth = 1) {
    if (!(w > 0) || !(h > 0)) return;
    const rad = Math.max(0, Math.min(r || 0, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
    if (fillColor) {
      ctx.fillStyle = fillColor;
      ctx.fill();
    }
    if (strokeColor) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  }

  function drawWrappedLine(ctx, line, startX, topY, fontSize) {
    let x = startX;
    const baselineY = topY + Math.round((line.height + fontSize * 0.72) / 2);
    ctx.textBaseline = "alphabetic";
    for (const seg of line.segments) {
      if (seg.type === "cite") {
        const bh = Math.round(fontSize * 1.02);
        const bw = seg.textWidth + seg.padX * 2;
        const bx = x + (seg.marginX || 2);
        const by = topY + Math.round((line.height - bh) / 2);
        fillRoundRect(ctx, bx, by, bw, bh, 5, COLORS.citeBg, COLORS.citeBorder, 1);
        ctx.font = seg.font;
        ctx.fillStyle = seg.color;
        ctx.fillText(seg.text, bx + seg.padX, by + Math.round(bh * 0.76));
        x += seg.width;
      } else if (seg.type === "code") {
        const bh = Math.round(fontSize * 1.18);
        const bw = seg.textWidth + seg.padX * 2;
        const bx = x + (seg.marginX || 2);
        const by = topY + Math.round((line.height - bh) / 2);
        fillRoundRect(ctx, bx, by, bw, bh, 5, COLORS.codeBg, COLORS.codeBorder, 1);
        ctx.font = seg.font;
        ctx.fillStyle = seg.color;
        ctx.fillText(seg.text, bx + seg.padX, baselineY - 1);
        x += seg.width;
      } else {
        ctx.font = seg.font;
        ctx.fillStyle = seg.color;
        ctx.fillText(seg.text, x, baselineY);
        if (seg.type === "link") {
          ctx.fillRect(x, baselineY + 2, seg.width, 1);
        }
        x += seg.width;
      }
    }
  }

  function dataUrlToUint8(dataUrl, requireJpeg = false) {
    const raw = String(dataUrl || "");
    if (requireJpeg && !/^data:image\/jpe?g(?:;[^,]*)?;base64,/i.test(raw)) {
      throw new Error("当前浏览器 Canvas 未能输出有效 JPEG 图像（可能内存不足）");
    }
    const comma = raw.indexOf(",");
    const b64 = comma >= 0 ? raw.slice(comma + 1) : raw;
    if (!b64) {
      throw new Error("Canvas 渲染结果为空（可能内存不足）");
    }
    const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    if (requireJpeg && (out.length < 4 || out[0] !== 0xff || out[1] !== 0xd8)) {
      throw new Error("Canvas 输出图像头校验失败（非标准 JPEG）");
    }
    return out;
  }

  function asciiBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
    return out;
  }

  /**
   * Standard ISO PDF 1.4 binary writer packing raw JPEG pages (/Filter /DCTDecode).
   * Zero external dependencies, byte-accurate 10-digit xref offsets.
   */
  function buildPdfFromJpegPages(pages) {
    const safePages = (Array.isArray(pages) ? pages : []).filter(
      (p) => p && p.jpegBytes && p.jpegBytes.length >= 4 && p.jpegBytes[0] === 0xff && p.jpegBytes[1] === 0xd8
    );
    if (!safePages.length) {
      throw new Error("PDF 至少需要 1 个有效 JPEG 页面");
    }

    const chunks = [];
    let byteLen = 0;
    const pushBytes = (u8) => {
      chunks.push(u8);
      byteLen += u8.length;
    };
    const pushStr = (s) => pushBytes(asciiBytes(s));

    // Header + binary marker comment
    pushStr("%PDF-1.4\n");
    pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    const totalObjs = 2 + safePages.length * 3;
    const offsets = new Array(totalObjs + 1).fill(0);

    const startObj = (objNum) => {
      offsets[objNum] = byteLen;
      pushStr(`${objNum} 0 obj\n`);
    };

    // 1: Catalog
    startObj(1);
    pushStr("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    // 2: Pages
    const kidsRefs = safePages.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
    startObj(2);
    pushStr(`<< /Type /Pages /Count ${safePages.length} /Kids [${kidsRefs}] >>\nendobj\n`);

    // Page triples: (Page, Image XObject, Content Stream)
    for (let i = 0; i < safePages.length; i++) {
      const p = safePages[i];
      const pageObj = 3 + i * 3;
      const imgObj = pageObj + 1;
      const contentObj = pageObj + 2;
      const wPt = Number(p.widthPt || PAGE_W_PT).toFixed(2);
      const hPt = Number(p.heightPt || PAGE_H_PT).toFixed(2);
      const wPx = Math.max(1, Math.round(Number(p.widthPx || PAGE_W_PX)));
      const hPx = Math.max(1, Math.round(Number(p.heightPx || PAGE_H_PX)));
      const jpeg = p.jpegBytes instanceof Uint8Array ? p.jpegBytes : new Uint8Array(p.jpegBytes);

      startObj(pageObj);
      pushStr(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] /Resources << /XObject << /Im0 ${imgObj} 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`
      );

      startObj(imgObj);
      pushStr(
        `<< /Type /XObject /Subtype /Image /Width ${wPx} /Height ${hPx} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`
      );
      pushBytes(jpeg);
      pushStr("\nendstream\nendobj\n");

      const streamText = `q\n${wPt} 0 0 ${hPt} 0 0 cm\n/Im0 Do\nQ\n`;
      const streamBytes = asciiBytes(streamText);
      startObj(contentObj);
      pushStr(`<< /Length ${streamBytes.length} >>\nstream\n`);
      pushBytes(streamBytes);
      pushStr("endstream\nendobj\n");
    }

    const xrefOffset = byteLen;
    pushStr(`xref\n0 ${totalObjs + 1}\n`);
    pushStr("0000000000 65535 f \n");
    for (let n = 1; n <= totalObjs; n++) {
      pushStr(`${String(offsets[n]).padStart(10, "0")} 00000 n \n`);
    }
    pushStr(`trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

    const finalPdf = new Uint8Array(byteLen);
    let pos = 0;
    for (const c of chunks) {
      finalPdf.set(c, pos);
      pos += c.length;
    }
    return finalPdf;
  }

  async function runLayoutPass(
    canvas,
    ctx,
    doc,
    { dryRun, totalPagesKnown, maxPages, maxTotalBytes, jpegQuality, physW, physH, renderScale = 1, onProgress }
  ) {
    const pages = [];
    const bottomY = PAGE_H_PX - MARGIN_BOTTOM;
    const footerTitle = String(doc.title || "we-can-find 导出文档").slice(0, 42);
    const brand = String(doc.footerBrand || "we-can-find");
    const outW = Math.max(1, Math.round(physW || PAGE_W_PX));
    const outH = Math.max(1, Math.round(physH || PAGE_H_PX));
    let pageNum = 0;
    let totalJpegBytes = 0;
    let y = MARGIN_TOP;
    let hitPageLimit = false;
    let hitSizeLimit = false;

    const beginPage = () => {
      pageNum++;
      y = MARGIN_TOP;
      if (!dryRun) {
        if (typeof ctx.setTransform === "function") {
          ctx.setTransform(renderScale, 0, 0, renderScale, 0, 0);
        }
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillStyle = COLORS.bg;
        ctx.fillRect(0, 0, PAGE_W_PX, PAGE_H_PX);
        // Subtle top running rule on pages 2+
        if (pageNum > 1) {
          ctx.fillStyle = COLORS.border;
          ctx.fillRect(MARGIN_X, 42, CONTENT_W, 1);
          ctx.font = `500 14px ${SANS_FONT}`;
          ctx.fillStyle = COLORS.mutedLight;
          ctx.textBaseline = "alphabetic";
          ctx.fillText(footerTitle, MARGIN_X, 34);
          ctx.textAlign = "right";
          ctx.fillText(brand, PAGE_W_PX - MARGIN_X, 34);
          ctx.textAlign = "left";
        }
      }
    };

    const flushPage = async () => {
      if (pageNum === 0) return;
      if (!dryRun) {
        const footerY = PAGE_H_PX - 34;
        ctx.fillStyle = COLORS.border;
        ctx.fillRect(MARGIN_X, PAGE_H_PX - 54, CONTENT_W, 1);
        ctx.font = `500 14px ${SANS_FONT}`;
        ctx.fillStyle = COLORS.muted;
        ctx.textBaseline = "alphabetic";
        ctx.fillText(`${brand} · 本地优先多源知识库`, MARGIN_X, footerY);
        ctx.textAlign = "right";
        const label =
          totalPagesKnown && !hitSizeLimit ? `第 ${pageNum} / ${totalPagesKnown} 页` : `第 ${pageNum} 页`;
        ctx.fillText(label, PAGE_W_PX - MARGIN_X, footerY);
        ctx.textAlign = "left";

        const dataUrl = canvas.toDataURL("image/jpeg", jpegQuality);
        const jpegBytes = dataUrlToUint8(dataUrl, true);
        totalJpegBytes += jpegBytes.length;
        pages.push({
          jpegBytes,
          widthPx: outW,
          heightPx: outH,
          widthPt: PAGE_W_PT,
          heightPt: PAGE_H_PT,
        });
        if (maxTotalBytes && totalJpegBytes >= maxTotalBytes) {
          hitSizeLimit = true;
          hitPageLimit = true;
        }
        if (typeof onProgress === "function") {
          onProgress(pageNum, totalPagesKnown || pageNum);
        }
        await new Promise((r) => setTimeout(r, 0));
      }
    };

    const ensureSpace = async (neededH) => {
      if (hitPageLimit) return false;
      if (y + neededH <= bottomY) return true;
      // Never emit an empty blank page if an oversized element starts at the very top of a fresh page
      if (y <= MARGIN_TOP + 2) return true;
      if (pageNum >= maxPages) {
        hitPageLimit = true;
        return false;
      }
      await flushPage();
      if (hitPageLimit) return false;
      beginPage();
      return true;
    };

    beginPage();

    // ===== Cover Header on Page 1 =====
    if (!dryRun) {
      // Brand dot + label
      ctx.beginPath();
      ctx.arc(MARGIN_X + 7, y + 8, 6, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.ink;
      ctx.fill();
      ctx.font = `700 18px ${SANS_FONT}`;
      ctx.fillStyle = COLORS.ink;
      ctx.textBaseline = "alphabetic";
      ctx.fillText(brand, MARGIN_X + 22, y + 14);
    }
    // Right-side timestamp / badge pill
    const badges = (Array.isArray(doc.badges) ? doc.badges : []).filter(Boolean).slice(0, 5);
    if (badges.length) {
      let bx = PAGE_W_PX - MARGIN_X;
      ctx.font = `500 14px ${SANS_FONT}`;
      for (let bi = badges.length - 1; bi >= 0; bi--) {
        const bt = String(badges[bi]).slice(0, 28);
        const bw = ctx.measureText(bt).width + 20;
        bx -= bw;
        if (!dryRun && bx > MARGIN_X + 180) {
          fillRoundRect(ctx, bx, y - 5, bw, 26, 13, COLORS.subtle, COLORS.border, 1);
          ctx.fillStyle = COLORS.muted;
          ctx.fillText(bt, bx + 10, y + 13);
        }
        bx -= 8;
      }
    }
    y += 38;

    // Document Title
    const titleLines = wrapRunsToLines(ctx, [{ type: "bold", text: String(doc.title || "导出文档") }], CONTENT_W, 34, {
      lineHeight: 48,
      weight: 700,
      color: COLORS.ink,
    });
    for (const tl of titleLines) {
      if (!dryRun) drawWrappedLine(ctx, tl, MARGIN_X, y, 34);
      y += tl.height;
    }

    if (doc.subtitle) {
      y += 6;
      const subLines = wrapRunsToLines(ctx, [{ type: "text", text: String(doc.subtitle) }], CONTENT_W, 17, {
        lineHeight: 27,
        color: COLORS.muted,
      });
      for (const sl of subLines) {
        if (!dryRun) drawWrappedLine(ctx, sl, MARGIN_X, y, 17);
        y += sl.height;
      }
    }

    // Thick cover bottom rule
    y += 18;
    if (!dryRun) {
      ctx.fillStyle = COLORS.ink;
      ctx.fillRect(MARGIN_X, y, CONTENT_W, 2.5);
    }
    y += 22;

    // Optional personal comment callout (safely slices across pages if very long)
    if (doc.comment && String(doc.comment).trim()) {
      const cParas = String(doc.comment).replace(/\r\n?/g, "\n").trim().split(/\n+/);
      const cLines = [];
      cParas.forEach((cp, pi) => {
        const prefix = pi === 0 ? "**个人批注**：" : "";
        cLines.push(
          ...wrapRunsToLines(ctx, parseInlineRuns(`${prefix}${cp.trim()}`), CONTENT_W - 36, 18, {
            lineHeight: 29,
            color: COLORS.commentFg,
            boldColor: COLORS.commentFg,
          })
        );
      });
      let cOff = 0;
      while (cOff < cLines.length && !hitPageLimit) {
        if (bottomY - y < 60) {
          if (!(await ensureSpace(72))) break;
        }
        const fit = Math.max(1, Math.floor((bottomY - y - 28) / 29));
        const slice = cLines.slice(cOff, cOff + fit);
        cOff += slice.length;
        const boxH = slice.length * 29 + 22;
        if (!dryRun) {
          fillRoundRect(ctx, MARGIN_X, y, CONTENT_W, boxH, 10, COLORS.commentBg, COLORS.commentBorder, 1.2);
          ctx.fillStyle = "#f59e0b";
          ctx.fillRect(MARGIN_X, y + 6, 5, Math.max(4, boxH - 12));
        }
        let cy = y + 11;
        for (const cl of slice) {
          if (!dryRun) drawWrappedLine(ctx, cl, MARGIN_X + 20, cy, 18);
          cy += cl.height;
        }
        y += boxH + (cOff < cLines.length ? 10 : 20);
      }
    }

    // ===== Helper to render parsed Markdown blocks =====
    const renderMarkdownBlocks = async (mdText, fontScale = 1) => {
      const blocks = parseMarkdownToBlocks(mdText);
      const bodySize = Math.round(19.5 * fontScale);
      const bodyLH = Math.round(bodySize * 1.66);

      for (const blk of blocks) {
        if (hitPageLimit) break;

        if (blk.type === "hr") {
          if (!(await ensureSpace(24))) break;
          y += 10;
          if (!dryRun) {
            ctx.fillStyle = COLORS.border;
            ctx.fillRect(MARGIN_X, y, CONTENT_W, 1.2);
          }
          y += 14;
          continue;
        }

        if (blk.type === "heading") {
          const isH2 = blk.level <= 2;
          const isH3 = blk.level === 3;
          const hSize = isH2 ? Math.round(24 * fontScale) : isH3 ? Math.round(21 * fontScale) : Math.round(19.5 * fontScale);
          const hLH = Math.round(hSize * 1.44);
          const padL = isH2 ? 16 : 0;
          const hLines = wrapRunsToLines(ctx, parseInlineRuns(blk.text), CONTENT_W - padL, hSize, {
            lineHeight: hLH,
            weight: 700,
            color: COLORS.ink,
          });
          const blockH = hLines.length * hLH + (isH2 ? 14 : 6);
          const spaceTop = y > MARGIN_TOP + 20 ? (isH2 ? 22 : 16) : 4;
          // Orphan protection: keep heading with at least 95px of following content
          if (!(await ensureSpace(spaceTop + blockH + 95))) break;
          y += spaceTop;
          if (!dryRun && isH2) {
            ctx.fillStyle = COLORS.accent;
            ctx.fillRect(MARGIN_X, y + 3, 5, hLines.length * hLH - 4);
          }
          for (const hl of hLines) {
            if (!dryRun) drawWrappedLine(ctx, hl, MARGIN_X + padL, y, hSize);
            y += hl.height;
          }
          if (isH2) {
            y += 7;
            if (!dryRun) {
              ctx.fillStyle = COLORS.border;
              ctx.fillRect(MARGIN_X, y, CONTENT_W, 1);
            }
            y += 12;
          } else {
            y += 8;
          }
          continue;
        }

        if (blk.type === "paragraph") {
          const pLines = wrapRunsToLines(ctx, parseInlineRuns(blk.text), CONTENT_W, bodySize, {
            lineHeight: bodyLH,
            color: COLORS.body,
          });
          for (const pl of pLines) {
            if (!(await ensureSpace(pl.height))) break;
            if (!dryRun) drawWrappedLine(ctx, pl, MARGIN_X, y, bodySize);
            y += pl.height;
          }
          y += 11;
          continue;
        }

        if (blk.type === "list") {
          const indentPx = blk.indent * 26;
          const markerColW = blk.ordered ? 32 : 22;
          const textW = CONTENT_W - indentPx - markerColW;
          const lLines = wrapRunsToLines(ctx, parseInlineRuns(blk.text), textW, bodySize, {
            lineHeight: bodyLH,
            color: COLORS.body,
          });
          for (let li = 0; li < lLines.length; li++) {
            const ll = lLines[li];
            if (!(await ensureSpace(ll.height))) break;
            if (!dryRun && li === 0) {
              ctx.font = `600 ${bodySize}px ${SANS_FONT}`;
              ctx.fillStyle = COLORS.ink;
              ctx.textBaseline = "alphabetic";
              const baseY = y + Math.round((ll.height + bodySize * 0.72) / 2);
              ctx.fillText(blk.marker, MARGIN_X + indentPx + 2, baseY);
            }
            if (!dryRun) drawWrappedLine(ctx, ll, MARGIN_X + indentPx + markerColW, y, bodySize);
            y += ll.height;
          }
          y += 7;
          continue;
        }

        if (blk.type === "quote") {
          const qSize = Math.round(18 * fontScale);
          const qLH = Math.round(qSize * 1.62);
          const allQLines = [];
          blk.lines.forEach((ql, qi) => {
            if (qi > 0) allQLines.push({ spacer: true, height: 8 });
            allQLines.push(...wrapRunsToLines(ctx, parseInlineRuns(ql), CONTENT_W - 38, qSize, { lineHeight: qLH, color: COLORS.body }));
          });
          let idx = 0;
          while (idx < allQLines.length && !hitPageLimit) {
            const avail = bottomY - y - 24;
            if (avail < qLH + 12) {
              if (!(await ensureSpace(qLH + 36))) break;
            }
            const slice = [];
            let sliceH = 0;
            const curAvail = bottomY - y - 20;
            while (idx < allQLines.length && (slice.length === 0 || sliceH + allQLines[idx].height <= curAvail)) {
              slice.push(allQLines[idx]);
              sliceH += allQLines[idx].height;
              idx++;
            }
            const boxH = sliceH + 20;
            if (!dryRun) {
              fillRoundRect(ctx, MARGIN_X, y, CONTENT_W, boxH, 8, COLORS.quoteBg, "#e2e8f0", 1);
              ctx.fillStyle = COLORS.accent;
              ctx.fillRect(MARGIN_X, y, 5, boxH);
            }
            let qy = y + 10;
            for (const item of slice) {
              if (!item.spacer && !dryRun) drawWrappedLine(ctx, item, MARGIN_X + 20, qy, qSize);
              qy += item.height;
            }
            y += boxH + 12;
          }
          continue;
        }

        if (blk.type === "code") {
          const cSize = Math.round(15.5 * fontScale);
          const cLH = Math.round(cSize * 1.5);
          const codeMaxW = CONTENT_W - 32;
          const rawCodeLines = String(blk.text || "").split("\n");
          const wrapped = [];
          ctx.font = `400 ${cSize}px ${MONO_FONT}`;
          for (const rl of rawCodeLines) {
            if (!rl) {
              wrapped.push("");
              continue;
            }
            let cur = "";
            for (const ch of rl) {
              if (cur && ctx.measureText(cur + ch).width > codeMaxW) {
                wrapped.push(cur);
                cur = ch;
              } else {
                cur += ch;
              }
            }
            wrapped.push(cur);
          }
          let idx = 0;
          while (idx < wrapped.length && !hitPageLimit) {
            if (bottomY - y < cLH + 32) {
              if (!(await ensureSpace(cLH + 36))) break;
            }
            const maxLinesHere = Math.max(1, Math.floor((bottomY - y - 24) / cLH));
            const chunk = wrapped.slice(idx, idx + maxLinesHere);
            idx += chunk.length;
            const boxH = chunk.length * cLH + 22;
            if (!dryRun) {
              fillRoundRect(ctx, MARGIN_X, y, CONTENT_W, boxH, 9, COLORS.codeBg, COLORS.codeBorder, 1);
              ctx.font = `400 ${cSize}px ${MONO_FONT}`;
              ctx.fillStyle = "#0f172a";
              ctx.textBaseline = "alphabetic";
              let cy = y + 11;
              for (const cl of chunk) {
                ctx.fillText(cl, MARGIN_X + 16, cy + Math.round((cLH + cSize * 0.7) / 2));
                cy += cLH;
              }
            }
            y += boxH + 14;
          }
          continue;
        }

        if (blk.type === "table") {
          const colCount = Math.max(1, blk.headers.length);
          const tSize = Math.round((colCount >= 6 ? 14 : colCount >= 4 ? 15.5 : 17) * fontScale);
          const tLH = Math.round(tSize * 1.5);
          const padX = colCount >= 5 ? 9 : 13;
          const padY = 10;

          // Compute proportional column widths bounded by readable minimum
          const weights = blk.headers.map((h, ci) => {
            let len = Math.max(4, String(h || "").length * 1.15);
            const sample = blk.rows.slice(0, 12);
            for (const r of sample) {
              len = Math.max(len, Math.min(34, String(r[ci] || "").length * 0.85));
            }
            return len;
          });
          const sumW = weights.reduce((a, b) => a + b, 0) || colCount;
          const safeFloor = Math.max(12, Math.floor(CONTENT_W / Math.max(1, colCount) * 0.55));
          const minCol = Math.min(110, Math.floor(CONTENT_W / colCount));
          const rawWidths = weights.map((w) => Math.max(minCol, (w / sumW) * CONTENT_W));
          const totalAlloc = rawWidths.reduce((a, b) => a + b, 0) || CONTENT_W;
          const colWidths = rawWidths.map((w) => Math.max(safeFloor, Math.floor((w / totalAlloc) * CONTENT_W)));
          let allocated = colWidths.reduce((a, b) => a + b, 0);
          // Rebalance smoothly so every column is strictly positive and total equals CONTENT_W exactly
          let safety = colCount * 4;
          while (allocated > CONTENT_W && safety-- > 0) {
            let maxIdx = 0;
            for (let ci = 1; ci < colCount; ci++) {
              if (colWidths[ci] > colWidths[maxIdx]) maxIdx = ci;
            }
            if (colWidths[maxIdx] <= 8) break;
            const take = Math.min(allocated - CONTENT_W, Math.max(1, colWidths[maxIdx] - safeFloor));
            colWidths[maxIdx] -= take;
            allocated -= take;
          }
          if (allocated < CONTENT_W) {
            colWidths[colCount - 1] += CONTENT_W - allocated;
          }

          const layoutRow = (cells, isHead) => {
            const wrappedCols = cells.map((cell, ci) =>
              wrapRunsToLines(ctx, parseInlineRuns(cell || ""), Math.max(16, colWidths[ci] - padX * 2), tSize, {
                lineHeight: tLH,
                weight: isHead ? 700 : 400,
                color: isHead ? COLORS.ink : COLORS.body,
              })
            );
            const maxLines = wrappedCols.reduce((m, c) => Math.max(m, c.length), 1);
            return { wrappedCols, height: maxLines * tLH + padY * 2 };
          };

          const drawRow = (rowLayout, bgColor, isHead) => {
            if (dryRun) return;
            ctx.fillStyle = bgColor;
            ctx.fillRect(MARGIN_X, y, CONTENT_W, rowLayout.height);
            ctx.strokeStyle = isHead ? COLORS.borderStrong : COLORS.border;
            ctx.lineWidth = 1;
            ctx.strokeRect(MARGIN_X, y, CONTENT_W, rowLayout.height);
            let cx = MARGIN_X;
            for (let ci = 0; ci < colCount; ci++) {
              if (ci > 0) {
                ctx.beginPath();
                ctx.moveTo(cx, y);
                ctx.lineTo(cx, y + rowLayout.height);
                ctx.strokeStyle = COLORS.border;
                ctx.stroke();
              }
              let ly = y + padY;
              for (const ln of rowLayout.wrappedCols[ci]) {
                drawWrappedLine(ctx, ln, cx + padX, ly, tSize);
                ly += ln.height;
              }
              cx += colWidths[ci];
            }
          };

          const headLayout = layoutRow(blk.headers, true);
          const firstRowLayout = blk.rows.length ? layoutRow(blk.rows[0], false) : null;
          const minStartH = headLayout.height + Math.min(180, firstRowLayout ? firstRowLayout.height : 0);
          if (!(await ensureSpace(minStartH + 12))) break;
          y += 6;
          drawRow(headLayout, COLORS.tableHeadBg, true);
          y += headLayout.height;

          const canRepeatHeader = headLayout.height <= (bottomY - MARGIN_TOP) * 0.35;
          for (let ri = 0; ri < blk.rows.length; ri++) {
            if (hitPageLimit) break;
            const rLayout = ri === 0 && firstRowLayout ? firstRowLayout : layoutRow(blk.rows[ri], false);
            const repeatH = canRepeatHeader ? headLayout.height : 0;
            const maxSinglePageRow = Math.max(tLH * 2, bottomY - MARGIN_TOP - repeatH - 16);
            if (y + rLayout.height > bottomY) {
              if (rLayout.height <= maxSinglePageRow) {
                if (!(await ensureSpace(repeatH + rLayout.height + 6))) break;
                if (canRepeatHeader && y <= MARGIN_TOP + 4) {
                  drawRow(headLayout, COLORS.tableHeadBg, true);
                  y += headLayout.height;
                }
                drawRow(rLayout, ri % 2 === 1 ? COLORS.tableStripeBg : COLORS.bg, false);
                y += rLayout.height;
              } else {
                // Ultra-tall cell: slice line-by-line safely across pages
                const totalL = rLayout.wrappedCols.reduce((m, c) => Math.max(m, c.length), 1);
                let lOff = 0;
                while (lOff < totalL && !hitPageLimit) {
                  const fitL = Math.max(1, Math.floor((bottomY - y - padY * 2) / tLH));
                  if (fitL < 2 && y > MARGIN_TOP + repeatH + 20) {
                    if (!(await ensureSpace(repeatH + tLH * 3))) break;
                    if (canRepeatHeader && y <= MARGIN_TOP + 4) {
                      drawRow(headLayout, COLORS.tableHeadBg, true);
                      y += headLayout.height;
                    }
                    continue;
                  }
                  const sliceCols = rLayout.wrappedCols.map((col) => col.slice(lOff, lOff + fitL));
                  const sliceMax = sliceCols.reduce((m, c) => Math.max(m, c.length), 1);
                  const sliceLayout = { wrappedCols: sliceCols, height: sliceMax * tLH + padY * 2 };
                  drawRow(sliceLayout, ri % 2 === 1 ? COLORS.tableStripeBg : COLORS.bg, false);
                  y += sliceLayout.height;
                  lOff += fitL;
                  if (lOff < totalL) {
                    if (!(await ensureSpace(repeatH + tLH * 3))) break;
                    if (canRepeatHeader && y <= MARGIN_TOP + 4) {
                      drawRow(headLayout, COLORS.tableHeadBg, true);
                      y += headLayout.height;
                    }
                  }
                }
              }
            } else {
              drawRow(rLayout, ri % 2 === 1 ? COLORS.tableStripeBg : COLORS.bg, false);
              y += rLayout.height;
            }
          }
          y += 16;
        }
      }
    };

    // ===== Document Sections / Multi-Turn Rounds =====
    const sections = Array.isArray(doc.sections) ? doc.sections : [];
    for (let si = 0; si < sections.length; si++) {
      if (hitPageLimit) break;
      const sec = sections[si];
      if (!sec) continue;

      if (si > 0) {
        if (!(await ensureSpace(135))) break;
        y += 10;
        if (!dryRun) {
          ctx.fillStyle = COLORS.borderStrong;
          ctx.fillRect(MARGIN_X, y, CONTENT_W, 1.5);
        }
        y += 22;
      }

      if (sec.badge || sec.heading || sec.meta) {
        const headingLines = sec.heading
          ? wrapRunsToLines(ctx, [{ type: "bold", text: String(sec.heading) }], CONTENT_W, 25, {
              lineHeight: 36,
              weight: 700,
              color: COLORS.ink,
            })
          : [];
        const needH = (sec.badge ? 34 : 0) + headingLines.length * 36 + (sec.meta ? 24 : 0) + 90;
        if (!(await ensureSpace(needH))) break;

        if (sec.badge) {
          const bTxt = String(sec.badge);
          ctx.font = `700 14.5px ${SANS_FONT}`;
          const bw = ctx.measureText(bTxt).width + 20;
          if (!dryRun) {
            fillRoundRect(
              ctx,
              MARGIN_X,
              y,
              bw,
              26,
              13,
              sec.isMain ? COLORS.badgeMainBg : COLORS.badgeTurnBg,
              sec.isMain ? COLORS.border : null,
              1
            );
            ctx.fillStyle = sec.isMain ? COLORS.badgeMainFg : COLORS.badgeTurnFg;
            ctx.textBaseline = "alphabetic";
            ctx.fillText(bTxt, MARGIN_X + 10, y + 18);
            if (sec.time) {
              ctx.font = `400 14px ${SANS_FONT}`;
              ctx.fillStyle = COLORS.mutedLight;
              ctx.fillText(String(sec.time), MARGIN_X + bw + 12, y + 18);
            }
          }
          y += 34;
        }

        for (const hl of headingLines) {
          if (!dryRun) drawWrappedLine(ctx, hl, MARGIN_X, y, 25);
          y += hl.height;
        }

        if (sec.meta) {
          y += 2;
          const mLines = wrapRunsToLines(ctx, [{ type: "text", text: String(sec.meta) }], CONTENT_W, 15, {
            lineHeight: 23,
            color: COLORS.muted,
          });
          for (const ml of mLines) {
            if (!dryRun) drawWrappedLine(ctx, ml, MARGIN_X, y, 15);
            y += ml.height;
          }
        }
        y += 14;
      }

      if (sec.markdown) {
        await renderMarkdownBlocks(sec.markdown, 1);
      }
    }

    // ===== Optional Citations Appendix =====
    const cites = (Array.isArray(doc.citations) ? doc.citations : []).filter(Boolean);
    if (cites.length > 0 && !hitPageLimit) {
      if (await ensureSpace(130)) {
        y += 14;
        if (!dryRun) {
          ctx.fillStyle = COLORS.ink;
          ctx.fillRect(MARGIN_X, y, CONTENT_W, 2);
        }
        y += 22;
        if (!dryRun) {
          ctx.font = `700 22px ${SANS_FONT}`;
          ctx.fillStyle = COLORS.ink;
          ctx.textBaseline = "alphabetic";
          ctx.fillText(`溯源原文清单（共 ${cites.length} 篇）`, MARGIN_X, y + 22);
        }
        y += 40;

        for (let ci = 0; ci < cites.length; ci++) {
          if (hitPageLimit) break;
          const c = cites[ci];
          const num = c.index || ci + 1;
          const src = cleanInlineHtml(c.forum_name || "来源").split("·")[0].trim();
          const author = cleanInlineHtml(c.reply_author || "").trim();
          const title = cleanInlineHtml(c.thread_title || "未命名原帖").trim();
          const url = String(c.direct_url || c.thread_url || "").trim();
          const snippetRaw = cleanInlineHtml(c.reply_content || "").replace(/\s+/g, " ").trim();
          const snippet = snippetRaw.length > 180 ? snippetRaw.slice(0, 180) + "…" : snippetRaw;

          const headLine = wrapRunsToLines(
            ctx,
            [{ type: "cite", text: `[${num}]` }, { type: "bold", text: ` ${title}` }],
            CONTENT_W - 28,
            16.5,
            { lineHeight: 25, color: COLORS.ink }
          );
          const metaStr = [src, c.floor_label, author ? `@${author}` : "", url].filter(Boolean).join(" · ");
          const metaLines = wrapRunsToLines(ctx, [{ type: "text", text: metaStr }], CONTENT_W - 28, 13.5, {
            lineHeight: 20,
            color: COLORS.muted,
          });
          const snipLines = snippet
            ? wrapRunsToLines(ctx, [{ type: "text", text: snippet }], CONTENT_W - 28, 14.5, {
                lineHeight: 22,
                color: COLORS.body,
              })
            : [];
          const cardH = headLine.length * 25 + metaLines.length * 20 + snipLines.length * 22 + 20;
          if (!(await ensureSpace(cardH + 10))) break;

          if (!dryRun) {
            fillRoundRect(ctx, MARGIN_X, y, CONTENT_W, cardH, 8, COLORS.tableStripeBg, COLORS.border, 1);
          }
          let cy = y + 10;
          for (const hl of headLine) {
            if (!dryRun) drawWrappedLine(ctx, hl, MARGIN_X + 14, cy, 16.5);
            cy += hl.height;
          }
          for (const ml of metaLines) {
            if (!dryRun) drawWrappedLine(ctx, ml, MARGIN_X + 14, cy, 13.5);
            cy += ml.height;
          }
          for (const sl of snipLines) {
            if (!dryRun) drawWrappedLine(ctx, sl, MARGIN_X + 14, cy, 14.5);
            cy += sl.height;
          }
          y += cardH + 9;
        }
      }
    }

    // Notice banner if capped at maxPages (skip flushing a second time if already stopped mid-flush by hitSizeLimit)
    if (hitPageLimit && !hitSizeLimit && !dryRun) {
      const noteY = Math.min(bottomY - 26, y + 8);
      ctx.font = `500 14px ${SANS_FONT}`;
      ctx.fillStyle = "#92400e";
      ctx.fillText(`（已达单份 PDF ${maxPages} 页上限，完整超长内容建议分批勾选或导出 Markdown 文档）`, MARGIN_X, noteY);
    }

    if (!hitSizeLimit) {
      await flushPage();
    }
    return { pageCount: pageNum, pages, hitPageLimit, hitSizeLimit };
  }

  let _exportBusy = false;

  async function renderDocumentToPdfBytes(doc, opts = {}) {
    const isAndroid = Boolean(opts.isAndroid);
    const maxPages = Math.max(1, Math.min(200, Number(opts.maxPages || (isAndroid ? 60 : DEFAULT_MAX_PAGES))));
    const maxTotalBytes = Number(opts.maxTotalBytes || (isAndroid ? 14 * 1024 * 1024 : 38 * 1024 * 1024));
    const createCanvas =
      opts.createCanvas ||
      (() => {
        if (typeof document === "undefined" || typeof document.createElement !== "function") {
          throw new Error("当前环境不支持 Canvas 渲染");
        }
        const c = document.createElement("canvas");
        c.width = PAGE_W_PX;
        c.height = PAGE_H_PX;
        return c;
      });
    const canvas = createCanvas(PAGE_W_PX, PAGE_H_PX);
    const ctx = canvas && typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (!ctx) throw new Error("无法初始化 Canvas 2D 渲染上下文");

    try {
      // Pass 1: Fast dry-run pagination in logical 1240x1754 coordinates to determine exact total page count
      const dry = await runLayoutPass(canvas, ctx, doc, {
        dryRun: true,
        totalPagesKnown: 0,
        maxPages,
        jpegQuality: 0.88,
      });
      const totalPages = Math.max(1, dry.pageCount);
      const jpegQuality = totalPages > 45 ? 0.68 : totalPages > 25 ? 0.78 : totalPages > 12 ? 0.84 : 0.88;

      // Adaptive DPI scaling on very long docs / Android WebView (cuts binary/RAM ~45-55% with identical pagination!)
      const supportsTransform = typeof ctx.setTransform === "function";
      const renderScale = supportsTransform
        ? totalPages > 45
          ? 0.72
          : isAndroid && totalPages > 18
          ? 0.8
          : 1
        : 1;
      const physW = Math.round(PAGE_W_PX * renderScale);
      const physH = Math.round(PAGE_H_PX * renderScale);
      if (renderScale !== 1) {
        canvas.width = physW;
        canvas.height = physH;
      }

      // Pass 2: Render crisp A4 JPEG pages sequentially (reusing single canvas)
      const rendered = await runLayoutPass(canvas, ctx, doc, {
        dryRun: false,
        totalPagesKnown: totalPages,
        maxPages,
        maxTotalBytes,
        jpegQuality,
        physW,
        physH,
        renderScale,
        onProgress: opts.onProgress,
      });

      const pdfBytes = buildPdfFromJpegPages(rendered.pages);
      return {
        bytes: pdfBytes,
        pageCount: rendered.pages.length,
        byteLength: pdfBytes.length,
        hitPageLimit: Boolean(rendered.hitPageLimit || dry.hitPageLimit),
        hitSizeLimit: Boolean(rendered.hitSizeLimit),
        renderScale,
      };
    } finally {
      // Immediately release backing-store GPU/RAM (~8.7 MB) for mobile/Android WebView stability
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch (_e) {}
    }
  }

  function sanitizePdfFilename(raw) {
    const cleaned = String(raw || "we-can-find导出")
      .replace(/[\\/:*?"<>|\r\n\t]+/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 72);
    const base = cleaned || "we-can-find导出";
    return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`;
  }

  function openDesktopPrintFallback(doc) {
    if (typeof window === "undefined" || typeof window.open !== "function") return false;
    const w = window.open("", "_blank");
    if (!w) return false;
    const esc = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const bodyHtml = (doc.sections || [])
      .map(
        (s) =>
          `<section style="margin:20px 0;padding-top:14px;border-top:1px solid #e4e4e7;">` +
          (s.badge ? `<div style="font-size:12px;color:#52525b;font-weight:700;">${esc(s.badge)} ${esc(s.time || "")}</div>` : "") +
          (s.heading ? `<h2 style="margin:6px 0 10px;font-size:19px;">${esc(s.heading)}</h2>` : "") +
          `<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.7;font-size:14px;">${esc(s.markdown || "")}</pre></section>`
      )
      .join("");
    w.document.write(
      `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>${esc(doc.title || "导出")}</title>` +
        `<style>body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;max-width:820px;margin:28px auto;padding:0 20px;color:#18181b;}</style>` +
        `</head><body><h1>${esc(doc.title || "导出文档")}</h1>${bodyHtml}</body></html>`
    );
    w.document.close();
    setTimeout(() => { try { w.print(); } catch (_e) {} }, 250);
    return true;
  }

  async function exportPdfFile(filename, doc, opts = {}) {
    if (_exportBusy) {
      if (typeof opts.onToast === "function") opts.onToast("正在生成上一份 PDF，请稍候...");
      return { ok: false, busy: true };
    }
    _exportBusy = true;
    const safeName = sanitizePdfFilename(filename);
    try {
      if (typeof opts.onStart === "function") opts.onStart(safeName);
      const result = await renderDocumentToPdfBytes(doc, opts);
      if (typeof opts.onDownload === "function") {
        opts.onDownload(safeName, result.bytes);
      }
      if (typeof opts.onDone === "function") opts.onDone(safeName, result);
      return { ok: true, filename: safeName, ...result };
    } catch (err) {
      if (!opts.disablePrintFallback && openDesktopPrintFallback(doc)) {
        if (typeof opts.onToast === "function") opts.onToast("已切换系统打印视图，请选择「另存为 PDF」");
        return { ok: true, fallback: "print", filename: safeName };
      }
      if (typeof opts.onError === "function") opts.onError(err);
      throw err;
    } finally {
      _exportBusy = false;
    }
  }

  globalScope.WcfPdfExport = {
    isBusy: () => _exportBusy,
    parseMarkdownToBlocks,
    parseInlineRuns,
    tokenizeForWrap,
    buildPdfFromJpegPages,
    renderDocumentToPdfBytes,
    exportPdfFile,
    sanitizePdfFilename,
    PAGE_W_PX,
    PAGE_H_PX,
  };
})(typeof window !== "undefined" ? window : globalThis);
