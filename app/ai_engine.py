import base64
import io
import json
import mimetypes
import re
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple

import httpx
import jieba

# Domain-aware Battery & Electrochemistry Lexicon (including Recycling, Doping, Synthesis & Characterization)
BATTERY_BILINGUAL_MAP: List[Tuple[str, str]] = [
    ("掺杂", "doping element doped Mn Mg V Ti"),
    ("异价掺杂", "aliovalent doping"),
    ("共掺杂", "co-doping"),
    ("包覆", "carbon coating surface modification"),
    ("升级再生", "upcycling direct regeneration"),
    ("直接再生", "direct regeneration relithiation"),
    ("补锂", "relithiation lithium replenishment"),
    ("黑粉", "black mass spent battery"),
    ("废旧磷酸铁锂", "spent LiFePO4 LFP recycling"),
    ("废旧电池", "spent lithium battery recycling"),
    ("水热修复", "hydrothermal relithiation"),
    ("固相烧结", "solid-state sintering calcination"),
    ("反位缺陷", "antisite defect Fe-Li"),
    ("纽扣电池", "coin cell CR2032"),
    ("扣式电池", "coin cell CR2032"),
    ("扣电", "coin cell"),
    ("短路", "short circuit micro-short"),
    ("半电池", "half cell"),
    ("全电池", "full cell"),
    ("对称电池", "symmetric cell Li-Li"),
    ("三电极", "three-electrode reference"),
    ("软包电池", "pouch cell"),
    ("圆柱电池", "cylindrical cell"),
    ("固态电池", "solid state battery ASSB"),
    ("固态电解质", "solid electrolyte LLZO LPSCl"),
    ("钠离子电池", "sodium ion battery"),
    ("锂硫电池", "Li-S polysulfide shuttle"),
    ("水系锌电", "aqueous zinc ion battery"),
    ("库伦效率", "coulombic efficiency CE"),
    ("首效", "initial coulombic efficiency ICE"),
    ("开路电压", "open circuit voltage OCV"),
    ("交流阻抗", "EIS electrochemical impedance"),
    ("高频半圆", "high frequency semicircle Rsei contact resistance"),
    ("中频半圆", "charge transfer resistance Rct semicircle"),
    ("拟合", "equivalent circuit fitting Nyquist"),
    ("阻抗", "impedance EIS"),
    ("循环伏安", "cyclic voltammetry CV"),
    ("恒流间歇滴定", "GITT diffusion coefficient"),
    ("微分容量", "dQ/dV incremental capacity"),
    ("倍率性能", "rate capability C-rate"),
    ("循环寿命", "cycle life capacity retention"),
    ("容量衰减", "capacity fade degradation"),
    ("跳水", "sudden capacity drop rollover"),
    ("自放电", "self-discharge K-value"),
    ("析锂", "lithium plating"),
    ("锂枝晶", "lithium dendrite"),
    ("死锂", "dead lithium"),
    ("产气", "gassing gas evolution"),
    ("鼓包", "pouch swelling gassing"),
    ("极化", "overpotential polarization"),
    ("欧姆阻抗", "ohmic resistance Rs"),
    ("电荷转移", "charge transfer Rct"),
    ("界面膜", "SEI CEI interphase"),
    ("电解液", "electrolyte"),
    ("添加剂", "additive FEC VC LiDFOB"),
    ("浸润", "electrolyte wetting"),
    ("注液", "electrolyte filling"),
    ("化成", "formation cycle SEI"),
    ("浆料", "electrode slurry"),
    ("匀浆", "slurry mixing dispersion"),
    ("涂布", "coating blade"),
    ("果冻", "slurry gelation PVDF NMP"),
    ("掉粉", "delamination cracking adhesion"),
    ("辊压", "calendering press density"),
    ("压实密度", "press density porosity"),
    ("隔膜", "separator Celgard PP PE"),
    ("三元", "NCM NMC cathode"),
    ("高镍", "high-nickel NCM811"),
    ("磷酸铁锂", "LFP LiFePO4"),
    ("硅碳", "Si-C silicon carbon anode"),
    ("硬碳", "hard carbon anode"),
    ("石墨负极", "graphite anode"),
    ("粘结剂", "binder PVDF CMC SBR PAA"),
    ("导电剂", "conductive carbon Super P CNT"),
    ("手套箱", "glovebox H2O O2 moisture"),
]

STOPWORDS = {
    "请问", "大家", "什么", "原因", "怎么", "如何", "解决", "为什么", "有没有", "哪些",
    "求助", "问题", "出现", "导致", "一般", "多少", "可以", "是不是", "大佬", "常见",
    "经验", "分享", "讨论", "电池", "研究", "实验", "测试", "一下", "这个", "那个",
    "请问一下", "怎么办", "改善", "优化", "分析", "排查", "更好", "比较好", "元素",
    "what", "why", "how", "does", "when", "with", "from", "have", "issue", "problem", "better",
}

SYNONYM_GROUPS = [
    {"eis", "交流阻抗", "交流阻抗谱", "电化学阻抗", "阻抗谱"},
    {"cv", "循环伏安", "循环伏安法"},
    {"ocv", "开路电压"},
    {"ice", "首效", "首次库伦效率"},
    {"ce", "库伦效率"},
    {"sei", "sei膜", "界面膜"},
    {"ncm", "nmc", "三元", "三元正极"},
    {"lfp", "lifepo4", "磷酸铁锂"},
    {"assb", "固态电池", "全固态电池"},
    {"扣电", "扣式电池", "cr2032", "半电池"},
]


MONOLOGUE_PREFIXES = (
    "我们需要回答",
    "需要回答用户",
    "用户问",
    "用户提问",
    "让我们分析",
    "先分析用户",
    "首先分析",
    "根据提供的证据",
    "需要结合证据",
    "we need to answer",
    "the user is asking",
    "let's analyze",
    "thinking process:",
)


def strip_leaked_monologue(text: str) -> str:
    """
    Cleans any leaked Chain-of-Thought monologue (even when a third-party relay API strips
    `<think>` tags and merges `reasoning_content` directly into `content`!).
    """
    if not text:
        return ""
    s = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    if "</think>" in s:
        s = s.split("</think>", 1)[1]

    stripped = s.lstrip()
    # If text starts with internal planning monologue and later contains a formal Markdown heading `## `, slice from `## `!
    if not stripped.startswith("#"):
        m_heading = re.search(r"(?:^|\n)(#{1,3}\s+\S+)", s)
        if m_heading:
            prefix_chunk = s[: m_heading.start()].strip()
            if any(prefix_chunk.lower().startswith(mp) for mp in MONOLOGUE_PREFIXES) or len(prefix_chunk) > 180:
                s = s[m_heading.start() :].lstrip("\r\n")
    return s.strip()
def normalize_scientific_text(raw: str) -> str:
    """Cleans garbled control chars, HTML entities, leaked reasoning monologue, and double-escaped LaTeX."""
    if not raw:
        return ""
    import html as _html

    s = _html.unescape(str(raw))
    s = strip_leaked_monologue(s)
    s = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\u200b-\u200f\ufeff\ufffd]", "", s)
    s = s.replace("\\\\(", "\\(").replace("\\\\)", "\\)").replace("\\\\[", "\\[").replace("\\\\]", "\\]")
    s = re.sub(r"\\\\(text|mathrm|mathbf|mathit|Omega|omega|Delta|mu|pm|times|cdot|approx|le|ge)", r"\\\1", s)
    for _ in range(2):
        s = re.sub(r"\\(?:text|mathrm|mathbf|mathit)\{([^{}]*)\}", r"\1", s)
    replacements = [
        ("\\Omega", "Ω"), ("\\omega", "ω"), ("\\Delta", "Δ"), ("\\mu", "μ"),
        ("\\pm", "±"), ("\\times", "×"), ("\\cdot", "·"), ("\\approx", "≈"),
        ("\\le", "≤"), ("\\ge", "≥"), ("\\rightarrow", "→"), ("\\to", "→"),
        ("^\\circ", "°"), ("^{\\circ}", "°"),
    ]
    for k, v in replacements:
        s = s.replace(k, v)
    s = re.sub(r"\\\((.*?)\\\)", r"\1", s, flags=re.DOTALL)
    s = re.sub(r"\\\[(.*?)\\\]", r"\1", s, flags=re.DOTALL)
    return s.strip()


def _dedup_synonyms(terms: List[str]) -> List[str]:
    out: List[str] = []
    used_groups: set = set()
    for t in terms:
        low = t.lower()
        grp_idx = None
        for idx, grp in enumerate(SYNONYM_GROUPS):
            if low in grp:
                grp_idx = idx
                break
        if grp_idx is not None:
            if grp_idx in used_groups:
                continue
            used_groups.add(grp_idx)
        if not any(t != x and (t.lower() == x.lower() or t in x) for x in out):
            out.append(t)
    return out


def instant_bilingual_keywords(question: str) -> Tuple[List[str], str, List[str]]:
    """Fast local heuristic fallback when LLM query rewriter is unavailable."""
    q = question.strip()
    has_chinese = bool(re.search(r"[\u4e00-\u9fff]", q))

    matched_en: List[str] = []
    matched_zh: List[str] = []
    q_lower = q.lower()

    # Map everyday colloquial battery terms to lab/forum high-frequency terms (e.g. 纽扣电池 -> 扣式电池 / 扣电)
    q_expanded = q.replace("纽扣电池", "扣式电池")
    if "纽扣电池" in q and "扣电" not in matched_zh:
        matched_zh.insert(0, "扣式电池")
    for zh_term, en_term in BATTERY_BILINGUAL_MAP:
        if zh_term in q or zh_term in q_expanded:
            if zh_term not in matched_zh:
                matched_zh.append(zh_term)
            matched_en.extend(en_term.split()[:2])
        elif any(w.lower() in q_lower for w in en_term.split() if len(w) >= 3):
            if zh_term not in matched_zh:
                matched_zh.append(zh_term)

    formulas = re.findall(r"(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9\-/]{1,12}(?![A-Za-z0-9])", q)
    formulas = [f for f in formulas if f.lower() not in STOPWORDS]

    tokens = [
        t.strip()
        for t in jieba.cut(q, cut_all=False)
        if len(t.strip()) >= 2 and t.strip().lower() not in STOPWORDS and not re.match(r"^\W+$", t.strip())
    ]

    seen = set()
    local_kws: List[str] = []
    for item in formulas + matched_zh + tokens + matched_en:
        low = item.lower()
        if low not in seen:
            seen.add(low)
            local_kws.append(item)

    if has_chinese:
        # Put high-value matched domain actions (e.g. 掺杂, 升级再生) right next to material formula!
        raw_zh_pool = formulas[:2] + matched_zh + [t for t in tokens if re.search(r"[\u4e00-\u9fff]", t)]
        clean_zh = _dedup_synonyms(raw_zh_pool)
        q1 = " ".join(clean_zh[:3]) if clean_zh else q[:18]
        zh_queries = [q1]
        if len(clean_zh) >= 4:
            q2 = " ".join([clean_zh[0]] + clean_zh[2:4])
            if q2 != q1:
                zh_queries.append(q2)
        en_candidates = list(dict.fromkeys(formulas[:2] + matched_en[:4]))
        en_query = " ".join(en_candidates[:5]) if en_candidates else ("battery " + " ".join(formulas[:2])).strip()
    else:
        en_words = [w for w in re.split(r"\W+", q) if len(w) >= 3 and w.lower() not in STOPWORDS]
        en_query = " ".join(en_words[:5]) or q[:32]
        clean_zh = _dedup_synonyms(formulas[:2] + matched_zh[:3])
        zh_queries = [" ".join(clean_zh[:3]) or q[:20]]

    return zh_queries, en_query.strip(), local_kws[:14]


# ---------------------------------------------------------------------------
# Multi-Model Registry & Collaborative Role Resolution
# ---------------------------------------------------------------------------


def parse_model_profiles(settings: Dict[str, str]) -> List[Dict[str, Any]]:
    profiles: List[Dict[str, Any]] = []
    try:
        raw = json.loads(settings.get("models_json") or "[]")
        if isinstance(raw, list):
            for p in raw:
                if isinstance(p, dict) and (p.get("api_key") or p.get("provider") == "ollama"):
                    profiles.append(p)
    except Exception:
        pass

    if not profiles:
        api_key = (settings.get("llm_api_key") or "").strip()
        prov = (settings.get("llm_provider") or "openai_compatible").strip()
        if api_key or prov == "ollama":
            profiles.append(
                {
                    "id": "default",
                    "name": settings.get("llm_model") or "默认模型",
                    "provider": prov,
                    "base_url": settings.get("llm_base_url") or "",
                    "api_key": api_key,
                    "model": settings.get("llm_model") or "deepseek-chat",
                    "role_text": True,
                    "role_vision": "vl" in (settings.get("llm_model") or "").lower() or prov == "gemini",
                    "is_primary": True,
                }
            )
    return profiles


def has_llm_configured(settings: Dict[str, str]) -> bool:
    return len(parse_model_profiles(settings)) > 0


def resolve_role_models(settings: Dict[str, str]) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Returns (primary_text_model, vision_model, secondary_collab_models).
    When `collab_mode == '1'`, automatically routes multimodal tasks to `role_vision` models
    and reasoning/synthesis tasks to `role_text` models (and optionally cross-verifies).
    """
    profiles = parse_model_profiles(settings)
    if not profiles:
        return None, None, []

    collab_on = str(settings.get("collab_mode") or "0") == "1"
    primary = next((p for p in profiles if p.get("is_primary")), profiles[0])

    if not collab_on:
        return primary, primary, []

    text_models = [p for p in profiles if p.get("role_text", True)]
    vision_models = [p for p in profiles if p.get("role_vision", False)]

    best_text = next((p for p in text_models if p.get("is_primary")), text_models[0] if text_models else primary)
    best_vision = vision_models[0] if vision_models else best_text
    extra_text = [p for p in text_models if p.get("id") != best_text.get("id")]
    return best_text, best_vision, extra_text[:1]


# ---------------------------------------------------------------------------
# Multimodal Attachment Pre-processor (Images, Videos, PDFs, Docs, Data Tables)
# ---------------------------------------------------------------------------


def _encode_pil_image_jpeg(img, max_side: int = 1600) -> str:
    w, h = img.size
    if max(w, h) > max_side:
        scale = max_side / float(max(w, h))
        img = img.resize((int(w * scale), int(h * scale)))
    if img.mode not in ("RGB", "L"):
        img = img.convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=84)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def prepare_attachments_payload(file_records: List[Dict[str, Any]]) -> Tuple[str, List[Dict[str, str]]]:
    """
    Processes any number & any size of uploaded files:
    - Images -> resized JPEG base64 frames for Vision API
    - Videos -> OpenCV uniform keyframe sampling (6 frames per video) + metadata so ANY vision model can analyze videos!
    - PDF / Word / Excel / CSV / TXT -> text & table extraction
    Returns (extracted_text_summary, list_of_base64_jpeg_images).
    """
    text_blocks: List[str] = []
    vision_images: List[Dict[str, str]] = []

    for rec in file_records:
        fpath = Path(rec.get("path") or "")
        fname = rec.get("filename") or fpath.name
        if not fpath.exists():
            continue
        ext = fpath.suffix.lower()

        # 1. Images
        if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"):
            try:
                from PIL import Image
                with Image.open(fpath) as im:
                    b64 = _encode_pil_image_jpeg(im)
                    vision_images.append({"label": f"图片附件《{fname}》", "b64": b64, "mime": "image/jpeg"})
                    text_blocks.append(f"[已附带图片：{fname} ({im.size[0]}×{im.size[1]})]")
            except Exception as exc:
                text_blocks.append(f"[图片 {fname} 读取异常: {exc}]")
            continue

        # 2. Videos (Unlimited size -> sample 6 key frames via OpenCV)
        if ext in (".mp4", ".mov", ".avi", ".mkv", ".webm", ".m4v", ".flv", ".wmv"):
            try:
                import cv2
                from PIL import Image
                cap = cv2.VideoCapture(str(fpath))
                total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
                fps = float(cap.get(cv2.CAP_PROP_FPS) or 25.0)
                duration_s = total_frames / fps if fps > 0 else 0
                sample_count = min(6, max(1, total_frames))
                indices = [int(i * (total_frames - 1) / max(1, sample_count - 1)) for i in range(sample_count)] if total_frames > 1 else [0]
                extracted_f = 0
                for idx_f in indices:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, idx_f)
                    ok, frame = cap.read()
                    if not ok or frame is None:
                        continue
                    rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                    pil_im = Image.fromarray(rgb)
                    b64 = _encode_pil_image_jpeg(pil_im, max_side=1280)
                    t_sec = idx_f / fps if fps > 0 else 0
                    vision_images.append({"label": f"视频《{fname}》@{t_sec:.1f}s关键帧", "b64": b64, "mime": "image/jpeg"})
                    extracted_f += 1
                cap.release()
                text_blocks.append(f"[已解析视频：{fname}，时长 {duration_s:.1f}s，已均匀抽取 {extracted_f} 帧关键画面供视觉模型识别]")
            except Exception as exc:
                text_blocks.append(f"[视频 {fname} 抽帧异常: {exc}]")
            continue

        # 3. PDF Documents
        if ext == ".pdf":
            try:
                import fitz
                doc = fitz.open(str(fpath))
                pdf_texts = []
                for pno in range(min(25, len(doc))):
                    page_txt = doc[pno].get_text("text").strip()
                    if page_txt:
                        pdf_texts.append(f"--- 第 {pno+1} 页 ---\n{page_txt[:2000]}")
                # If scanned PDF with almost no text, render first 3 pages as images for Vision model!
                if sum(len(x) for x in pdf_texts) < 100 and len(doc) > 0:
                    from PIL import Image
                    for pno in range(min(3, len(doc))):
                        pix = doc[pno].get_pixmap(dpi=140)
                        im = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
                        vision_images.append({"label": f"PDF《{fname}》第{pno+1}页扫描图", "b64": _encode_pil_image_jpeg(im), "mime": "image/jpeg"})
                doc.close()
                joined_pdf = "\n".join(pdf_texts)[:12000]
                text_blocks.append(f"【文档附件：{fname}】\n{joined_pdf}")
            except Exception as exc:
                text_blocks.append(f"[PDF {fname} 解析异常: {exc}]")
            continue

        # 4. Word (.docx)
        if ext == ".docx":
            try:
                import docx
                d = docx.Document(str(fpath))
                paras = [p.text.strip() for p in d.paragraphs if p.text.strip()]
                text_blocks.append(f"【Word文档：{fname}】\n" + "\n".join(paras)[:10000])
            except Exception as exc:
                text_blocks.append(f"[Word {fname} 解析异常: {exc}]")
            continue

        # 5. Spreadsheets / Electrochemical Export Tables (.csv, .xlsx, .xls)
        if ext in (".csv", ".xlsx", ".xls", ".tsv"):
            try:
                import pandas as pd
                if ext == ".csv":
                    df = pd.read_csv(fpath, nrows=120)
                elif ext == ".tsv":
                    df = pd.read_csv(fpath, sep="\t", nrows=120)
                else:
                    df = pd.read_excel(fpath, nrows=120)
                summary = f"列名: {list(df.columns)}\n前30行数据预览:\n{df.head(30).to_string(index=False)}"
                text_blocks.append(f"【实验数据表：{fname}】\n{summary[:8000]}")
            except Exception as exc:
                text_blocks.append(f"[数据表 {fname} 解析异常: {exc}]")
            continue

        # 6. Plain text / Markdown / MPT / JSON / Code / Log files
        try:
            raw_bytes = fpath.read_bytes()[:60000]
            decoded = ""
            for enc in ("utf-8", "gb18030", "utf-16", "latin1"):
                try:
                    decoded = raw_bytes.decode(enc)
                    break
                except Exception:
                    continue
            text_blocks.append(f"【文本附件：{fname}】\n{decoded[:10000]}")
        except Exception as exc:
            text_blocks.append(f"[附件 {fname} 读取异常: {exc}]")

    return "\n\n".join(text_blocks), vision_images


# ---------------------------------------------------------------------------
# Low-Level Multimodal & Streaming Model Invokers
# ---------------------------------------------------------------------------


def _has_scratchpad_markers(text: str) -> bool:
    """
    Detects internal reasoning / English outline scratchpad leakage (such as `Need "..."`,
    `Table with rows:`, `\nThen\n`, or placeholder outlines `> 1. 先分流...`).
    """
    if not text:
        return False
    if re.search(r"(^|\n)\s*(?:Need\s+[\"'`\u4e00-\u9fffA-Za-z]|Table with rows:|Then\s*$|Part\s+[I1234V]+\s*:)", text, re.MULTILINE):
        return True
    if re.search(r"(?:>\s*\d+\.\s*\S{1,10}\.\.\.|###\s*\d+\.\s*\S{1,12}\.\.\.)", text):
        return True
    low_lead = text.lstrip()[:60].lower()
    if any(low_lead.startswith(mp) for mp in MONOLOGUE_PREFIXES):
        return True
    return False


async def invoke_model_once(
    profile: Dict[str, Any],
    system_prompt: str,
    user_text: str,
    images: Optional[List[Dict[str, str]]] = None,
    temperature: float = 0.2,
    timeout: float = 55.0,
    max_tokens: int = 4096,
) -> str:
    """
    Collects complete model response and cleanly strips BOTH `<think>...</think>` AND
    un-prefixed relay thinking blocks ending in `</think>` (`geek2api` style).
    """
    provider = (profile.get("provider") or "openai_compatible").strip()
    api_key = (profile.get("api_key") or "").strip()
    base_url = (profile.get("base_url") or "").strip().rstrip("/")
    model = (profile.get("model") or "").strip()

    chunks: List[str] = []
    async for tok in _raw_provider_stream(
        provider, api_key, base_url, model, system_prompt, user_text, images, temperature, timeout, max_tokens
    ):
        chunks.append(tok)

    raw_full = "".join(chunks)
    if "</think>" in raw_full:
        raw_full = raw_full.rsplit("</think>", 1)[1]
    raw_full = re.sub(r"<think>.*?</think>", "", raw_full, flags=re.DOTALL)
    return normalize_scientific_text(raw_full.strip())


async def stream_model_profile(
    profile: Dict[str, Any],
    system_prompt: str,
    user_text: str,
    images: Optional[List[Dict[str, str]]] = None,
    temperature: float = 0.25,
    timeout: float = 135.0,
    max_tokens: int = 16384,
    require_report_heading: bool = False,
    on_thinking_progress: Optional[Any] = None,
) -> AsyncGenerator[str, None]:
    """
    Bulletproof streaming state machine for both standard models and reasoning relays:
    - Never false-triggers on outline headings (`## 一、...`) inside internal reasoning!
    - Buffers thinking cleanly until `</think>` arrives (or verifies a genuine non-thinking
      report start free of scratchpad placeholders after 180 chars).
    - If a relay truncates mid-thinking without `</think>`, runs a clean non-scratchpad rescue pass.
    """
    provider = (profile.get("provider") or "openai_compatible").strip()
    api_key = (profile.get("api_key") or "").strip()
    base_url = (profile.get("base_url") or "").strip().rstrip("/")
    model = (profile.get("model") or "").strip()

    raw_stream = _raw_provider_stream(
        provider, api_key, base_url, model, system_prompt, user_text, images, temperature, timeout, max_tokens
    )

    if not require_report_heading:
        full_txt = await invoke_model_once(
            profile, system_prompt, user_text, images=images, temperature=temperature, timeout=timeout, max_tokens=max_tokens
        )
        if full_txt:
            yield full_txt
        return

    formal_started = False
    decided_is_thinking = False
    pre_buf = ""
    last_notified_len = 0
    emitted_parts: List[str] = []

    async for tok in raw_stream:
        if formal_started:
            emitted_parts.append(tok)
            yield tok
            continue

        pre_buf += tok

        # 1. Explicit `</think>` closing tag arrived -> everything after it IS the real formal report!
        if "</think>" in pre_buf:
            after_think = pre_buf.rsplit("</think>", 1)[1].lstrip("\r\n ")
            if len(after_think) >= 4:
                formal_started = True
                emitted_parts.append(after_think)
                yield after_think
                pre_buf = ""
            continue

        # 2. Check once at ~180 chars whether this is a pure non-thinking model (starts at char 0 with `## `)
        if not decided_is_thinking and len(pre_buf) >= 180:
            lead = pre_buf.lstrip()
            if (
                lead.startswith("## ")
                and not lead.startswith("<think>")
                and not _has_scratchpad_markers(lead)
            ):
                formal_started = True
                emitted_parts.append(lead)
                yield lead
                pre_buf = ""
                continue
            else:
                # Confirmed reasoning stream: wait strictly for `</think>` without false-triggering on outlines!
                decided_is_thinking = True

        if on_thinking_progress and (len(pre_buf) - last_notified_len >= 400):
            last_notified_len = len(pre_buf)
            await on_thinking_progress(f"模型正在深度推演电化学机理与交叉核验（已推演 {len(pre_buf)} 字）...")

    # 3. Stream finished without `</think>`
    if not formal_started and pre_buf.strip():
        lead = pre_buf.lstrip()
        if lead.startswith("## ") and not _has_scratchpad_markers(lead):
            emitted_parts.append(lead)
            yield lead
            formal_started = True
        else:
            # Check if relay stripped both `<think>` and `</think>` and placed a clean report at the end
            h1_matches = list(re.finditer(r"(?:^|\n)(##\s+[^\n]+)", pre_buf))
            if h1_matches:
                for cand_m in reversed(h1_matches):
                    cand_body = pre_buf[cand_m.start() :].lstrip("\r\n ")
                    if len(cand_body) >= 450 and not _has_scratchpad_markers(cand_body):
                        emitted_parts.append(cand_body)
                        yield cand_body
                        formal_started = True
                        break

        if not formal_started:
            # Relay truncated mid-reasoning! Convert reasoning notes into a clean formal Chinese report
            if on_thinking_progress:
                await on_thinking_progress("正在将推演结论排版为正式科研报告...")
            rescue_sys = (
                "【极简成文模式：思考不得超过50字】请根据下方分析要点，直接输出面向电池科研人员的完整正式中文 Markdown 报告。\n"
                "要求：\n"
                "1. 第一行必须是 `## 一、核心结论速览`，依次完整写出 `## 二、方案对比与机理剖析`（含标准 Markdown 表格）、`## 三、同行实操经验与文献实证`、`## 四、实验室落地操作与避坑指南`；\n"
                "2. 严禁输出任何英文草稿（禁止出现 Need、Then、Table with rows 等字样）和省略号大纲；保留真实的 `[n]` 引用角标。"
            )
            rescue_started = False
            rescue_buf = ""
            async for r_tok in _raw_provider_stream(
                provider, api_key, base_url, model, rescue_sys, pre_buf[-5500:], None, 0.15, 90.0, 12288
            ):
                if rescue_started:
                    emitted_parts.append(r_tok)
                    yield r_tok
                    continue
                rescue_buf += r_tok
                if "</think>" in rescue_buf:
                    after_r = rescue_buf.rsplit("</think>", 1)[1].lstrip("\r\n ")
                    if after_r:
                        rescue_started = True
                        emitted_parts.append(after_r)
                        yield after_r
                        rescue_buf = ""
                elif len(rescue_buf) >= 160 and rescue_buf.lstrip().startswith("## ") and not _has_scratchpad_markers(rescue_buf):
                    rescue_started = True
                    emitted_parts.append(rescue_buf.lstrip())
                    yield rescue_buf.lstrip()
                    rescue_buf = ""
            if not rescue_started and rescue_buf.strip():
                cleaned_r = rescue_buf.rsplit("</think>", 1)[-1].lstrip()
                emitted_parts.append(cleaned_r)
                yield cleaned_r

    # 4. Mid-report truncation guard: if a 4-section first-turn report cut off after Section 1
    #    (e.g. reasoning relay hit token cap right after `## 一、核心结论速览`), seamlessly complete Sections 2~4!
    emitted_so_far = "".join(emitted_parts).strip()
    is_four_section_req = "## 二、方案对比与机理剖析" in system_prompt
    if (
        is_four_section_req
        and emitted_so_far
        and ("## 二、" not in emitted_so_far or "## 四、" not in emitted_so_far)
        and len(emitted_so_far) < 2800
    ):
        missing_from = "## 二、方案对比与机理剖析" if "## 二、" not in emitted_so_far else (
            "## 三、同行实操经验与文献实证" if "## 三、" not in emitted_so_far else "## 四、实验室落地操作与避坑指南"
        )
        if on_thinking_progress:
            await on_thinking_progress("正在补全后续机理剖析与实验室排障 SOP 章节...")
        cont_sys = (
            "【极简思考（30字内），直接续写正式中文正文】你是一位二次电池专家。刚才的科研报告因长度截断，只写完了前半部分。\n"
            f"请直接从 `{missing_from}` 开始无缝续写剩余全部章节（直至 `## 四、实验室落地操作与避坑指南` 完整结束）。\n"
            "严禁重复已经输出的内容，必须包含标准 Markdown 对比表格与量化实验 SOP，引用原始证据时保留真实 `[n]` 角标。"
        )
        cont_user = (
            f"【已输出的前半部分（切勿重复）】\n{emitted_so_far[-2000:]}\n\n"
            f"【原始提问与检索证据参考】\n{user_text[:6000]}"
        )
        cont_started = False
        cont_buf = ""
        yield "\n\n"
        async for c_tok in _raw_provider_stream(
            provider, api_key, base_url, model, cont_sys, cont_user, None, 0.2, 95.0, 12288
        ):
            if cont_started:
                yield c_tok
                continue
            cont_buf += c_tok
            if "</think>" in cont_buf:
                after_c = cont_buf.rsplit("</think>", 1)[1].lstrip("\r\n ")
                if after_c:
                    cont_started = True
                    yield after_c
                    cont_buf = ""
            elif len(cont_buf) >= 120 and cont_buf.lstrip().startswith("## ") and not _has_scratchpad_markers(cont_buf):
                cont_started = True
                yield cont_buf.lstrip()
                cont_buf = ""
        if not cont_started and cont_buf.strip():
            cleaned_c = cont_buf.rsplit("</think>", 1)[-1].lstrip()
            if cleaned_c:
                yield cleaned_c


async def _raw_provider_stream(
    provider: str,
    api_key: str,
    base_url: str,
    model: str,
    system_prompt: str,
    user_text: str,
    images: Optional[List[Dict[str, str]]],
    temperature: float,
    timeout: float,
    max_tokens: int = 12288,
) -> AsyncGenerator[str, None]:
    if provider == "gemini":
        if not api_key:
            raise ValueError("尚未配置 Gemini API Key")
        model_name = model or "gemini-2.5-flash"
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:streamGenerateContent?alt=sse&key={api_key}"
        user_parts: List[Dict[str, Any]] = []
        for img in images or []:
            user_parts.append({"inline_data": {"mime_type": img.get("mime", "image/jpeg"), "data": img["b64"]}})
        user_parts.append({"text": user_text})
        payload = {
            "system_instruction": {"parts": [{"text": system_prompt}]},
            "contents": [{"role": "user", "parts": user_parts}],
            "generationConfig": {"temperature": temperature},
        }
        async with httpx.AsyncClient(timeout=timeout) as client:
            async with client.stream("POST", url, json=payload) as resp:
                if resp.status_code != 200:
                    err_body = (await resp.aread()).decode("utf-8", errors="replace")[:300]
                    raise RuntimeError(f"Gemini 接口错误 ({resp.status_code}): {err_body}")
                async for line in resp.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if not data_str or data_str == "[DONE]":
                        continue
                    try:
                        obj = json.loads(data_str)
                        parts = obj.get("candidates", [{}])[0].get("content", {}).get("parts", [])
                        for p in parts:
                            if p.get("text") and not p.get("thought"):
                                yield p["text"]
                    except Exception:
                        continue
        return

    if provider == "ollama":
        ollama_base = base_url or "http://127.0.0.1:11434/v1"
        if not ollama_base.endswith("/v1"):
            ollama_base = ollama_base.rstrip("/") + "/v1"
        url = f"{ollama_base}/chat/completions"
        headers = {"Content-Type": "application/json"}
    else:
        if not api_key:
            raise ValueError("尚未配置模型 API Key")
        effective_base = base_url or "https://api.deepseek.com/v1"
        # Auto-append /v1 if user entered a bare domain root like https://www.geek2api.com without /v1
        parsed_b = re.match(r"^https?://[^/]+$", effective_base)
        url = f"{effective_base}/v1/chat/completions" if parsed_b else f"{effective_base}/chat/completions"
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"}

    if images:
        content_payload: Any = [{"type": "text", "text": user_text}]
        for img in images[:12]:
            content_payload.append(
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:{img.get('mime', 'image/jpeg')};base64,{img['b64']}"},
                }
            )
    else:
        content_payload = user_text

    payload: Dict[str, Any] = {
        "model": model or "deepseek-chat",
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": content_payload},
        ],
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": True,
    }
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp_ctx = client.stream("POST", url, headers=headers, json=payload)
        async with resp_ctx as resp:
            if resp.status_code in (400, 404, 422):
                err_body = (await resp.aread()).decode("utf-8", errors="replace")
                # Fallback if endpoint didn't want /v1 OR rejected large max_tokens
                fallback_url = f"{effective_base}/chat/completions" if provider != "ollama" else url
                fallback_payload = dict(payload)
                fallback_payload.pop("max_tokens", None)
                async with client.stream("POST", fallback_url, headers=headers, json=fallback_payload) as resp2:
                    if resp2.status_code != 200:
                        err2 = (await resp2.aread()).decode("utf-8", errors="replace")[:300]
                        raise RuntimeError(f"模型 [{model}] 返回错误 ({resp2.status_code}): {err2}")
                    async for line in resp2.aiter_lines():
                        line = line.strip()
                        if not line or not line.startswith("data:"):
                            continue
                        data_str = line[5:].strip()
                        if data_str == "[DONE]":
                            break
                        try:
                            chunk = json.loads(data_str)
                            choices = chunk.get("choices") or []
                            if choices:
                                txt = choices[0].get("delta", {}).get("content") or ""
                                if txt:
                                    yield txt
                        except Exception:
                            continue
                return

            if resp.status_code != 200:
                err_body = (await resp.aread()).decode("utf-8", errors="replace")[:300]
                raise RuntimeError(f"模型 [{model}] 返回错误 ({resp.status_code}): {err_body}")
            async for line in resp.aiter_lines():
                line = line.strip()
                if not line or not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if data_str == "[DONE]":
                    break
                try:
                    chunk = json.loads(data_str)
                    choices = chunk.get("choices") or []
                    if choices:
                        txt = choices[0].get("delta", {}).get("content") or ""
                        if txt:
                            yield txt
                except Exception:
                    continue


async def call_llm_chat(
    settings: Dict[str, str],
    system_prompt: str,
    user_prompt: str,
    temperature: float = 0.2,
    timeout: float = 30.0,
) -> str:
    text_m, _, _ = resolve_role_models(settings)
    if not text_m:
        raise ValueError("尚未配置任何可用模型")
    return await invoke_model_once(text_m, system_prompt, user_prompt, temperature=temperature, timeout=timeout)


# ---------------------------------------------------------------------------
# Stage 1: Multimodal Vision & File Understanding (Collaborative Vision Specialist)
# ---------------------------------------------------------------------------


async def analyze_uploaded_media(
    question: str,
    doc_text: str,
    vision_images: List[Dict[str, str]],
    vision_profile: Optional[Dict[str, Any]],
) -> str:
    """Uses the Vision Specialist model to interpret uploaded plots/images/video keyframes."""
    if not vision_images:
        return doc_text
    if not vision_profile:
        return doc_text

    sys_p = (
        "你是电化学与电池表征图谱识别专家（擅长解读 EIS 交流阻抗谱、CV/充放电曲线、XRD/SEM/TEM/XPS 图谱、极片浆料形貌照片及实验视频关键帧）。\n"
        "请结合用户的提问，精准识别并提取所附图片/视频帧中的关键科学信息（坐标轴物理量、数值特征、半圆/斜线异常、形貌缺陷、文字数据等），"
        "输出简明客观的图谱与现象识别摘要（300字以内），供后续文献论坛检索与综合诊断使用。"
    )
    img_labels = "、".join(im["label"] for im in vision_images[:12])
    u_p = f"用户提问：{question}\n已提供视觉画面：{img_labels}\n{doc_text[:3000]}"
    try:
        vis_summary = await invoke_model_once(
            vision_profile, sys_p, u_p, images=vision_images, temperature=0.15, timeout=45.0
        )
        combined = f"【视觉模型 ({vision_profile.get('name') or vision_profile.get('model')}) 图谱与附件识别结果】\n{vis_summary}"
        if doc_text:
            combined += f"\n\n{doc_text}"
        return combined
    except Exception as exc:
        fallback_note = f"[提示：模型 {vision_profile.get('model')} 未能直接解析图片画面 ({exc})，请在模型设置中勾选支持视觉的模型开启协同]"
        return f"{fallback_note}\n\n{doc_text}".strip()


# ---------------------------------------------------------------------------
# Stage 2: Deep Question Intent Analysis & Multi-Angle Search Query Rewriter!
# ---------------------------------------------------------------------------


GLOBAL_CONSUMER_NOISE_TERMS = (
    "宝妈", "宝宝", "母婴", "混喂", "温奶器", "恒温杯", "奶瓶", "辅食", "带娃", "萌娃",
    "相亲", "脱单", "穿搭", "美妆", "护肤", "减肥", "旅游攻略",
    "遥控器电池", "遥控器", "车钥匙", "体重秤", "主板电池", "手表电池", "助听器", "玩具电池",
    "上门维修", "家电维修", "物业", "扣电费", "交电费", "点亮孩子的科学梦", "初中物理", "中考物理",
    "国际会议", "征稿", "ei检索", "scopus检索", "会议征稿",
)

LAB_BATTERY_POSITIVE_MARKERS = (
    "扣式电池", "半电池", "全电池", "软包电池", "手套箱", "锂片", "钠片", "锌片", "极片", "正极", "负极",
    "隔膜", "电解液", "封口机", "压片", "弹片", "垫片", "正极壳", "负极壳", "cr2032", "cr2025", "cr2016",
    "开路电压", "ocv", "充放电", "蓝电", "新威", "eis", "交流阻抗", "极化", "过电位", "库伦效率", "库仑效率",
    "比容量", "mah", "枝晶", "sei", "cei", "浆料", "涂布", "匀浆", "nmp", "pvdf", "lfp", "磷酸铁锂",
    "三元", "ncm", "固态电解质", "掺杂", "包覆", "黑粉", "直接再生", "循环寿命", "倍率",
    "coin cell", "half cell", "glovebox", "separator", "electrolyte", "anode", "cathode",
    "lithium", "short circuit", "open circuit", "impedance", "dendrite", "slurry", "doping",
)


def _flatten_str_list(val: Any) -> List[str]:
    """Flattens nested arrays (`[['扣式电池 短路']]`) and strips accidental brackets/quotes."""
    out: List[str] = []
    if not val:
        return out
    if isinstance(val, str):
        s = re.sub(r"^[\[\(\s'\"]+|[\]\)\s'\"]+$", "", val).strip()
        if s:
            out.append(s)
        return out
    if isinstance(val, (list, tuple)):
        for item in val:
            if isinstance(item, (list, tuple)):
                joined = " ".join(str(x).strip() for x in item if str(x).strip())
                joined = re.sub(r"^[\[\(\s'\"]+|[\]\)\s'\"]+$", "", joined).strip()
                if joined:
                    out.append(joined)
            else:
                s = re.sub(r"^[\[\(\s'\"]+|[\]\)\s'\"]+$", "", str(item)).strip()
                if s:
                    out.append(s)
    return out


def _sanitize_lab_search_query(q: str, for_xhs: bool = False) -> str:
    """
    Prevents consumer-ambiguous terms ('纽扣电池' -> mom/baby button cell, standalone '扣电' -> utility bill)
    and stray JSON brackets/quotes from polluting search engines and Xiaohongshu!
    """
    s = re.sub(r"[\[\]'\"]+", " ", (q or "")).strip()
    if not s:
        return ""
    s = s.replace("纽扣电池", "扣式电池")
    if "扣电" in s and "扣式电池" not in s and not any(k in s for k in ("锂", "极片", "隔膜", "组装", "手套箱", "半电池", "短路", "电压")):
        s = s.replace("扣电", "扣式电池")
    filler = {"原因", "怎么办", "为什么", "请问", "求助", "什么", "如何", "怎么", "老是", "经常"}
    words = [w for w in re.split(r"\s+", s) if w and w not in filler]
    clean = " ".join(words)
    if for_xhs and clean and not any(
        k in clean.lower() for k in ("电池", "扣电", "手套箱", "锂", "电化学", "极片", "隔膜", "浆料", "lfp", "ncm", "eis", "sei")
    ):
        clean = f"锂电池 {clean}"
    return clean.strip()


def _build_heuristic_query_plan(question: str) -> Dict[str, Any]:
    fb_zh, fb_en, fb_tokens = instant_bilingual_keywords(question)
    acad_qs = [_sanitize_lab_search_query(q, for_xhs=False) for q in fb_zh if _sanitize_lab_search_query(q)]
    if ("纽扣电池" in question or "扣式电池" in question or "装电池" in question) and "短路" in question:
        acad_qs = ["扣式电池 短路", "扣式电池 电压很低", "锂离子扣式电池 电压低 短路"]
        xhs_qs = ["扣式电池 短路", "装扣式电池 电压低", "手套箱 扣电 短路"]
        en_qs = ["coin cell short circuit", "CR2032 assembly low voltage", "coin cell separator short"]
        subj = ["扣式电池", "半电池", "CR2032", "CR2025", "锂片", "扣电", "纽扣电池", "coin cell"]
        topic = ["短路", "电压低", "电压很低", "0V", "充不上", "不稳定", "开路电压", "OCV", "毛刺", "刺穿", "short", "low voltage"]
    else:
        xhs_qs = [_sanitize_lab_search_query(q, for_xhs=True) for q in acad_qs]
        en_words = fb_en.split()
        en_qs = [fb_en]
        if len(en_words) >= 4:
            en_qs.insert(0, " ".join(en_words[:3]))
        subj = fb_tokens[:4]
        topic = fb_tokens[1:6] or fb_tokens[:4]

    return {
        "intent_summary": "",
        "zh_queries": list(dict.fromkeys(acad_qs))[:4] or fb_zh,
        "xhs_queries": list(dict.fromkeys(xhs_qs))[:4] or acad_qs[:3],
        "en_queries": list(dict.fromkeys([e for e in en_qs if e]))[:3] or [fb_en],
        "en_query": (en_qs[0] if en_qs else fb_en),
        "core_tokens": fb_tokens,
        "subject_anchors": subj,
        "topic_anchors": topic,
        "exclude_terms": [],
        "must_match_any": list(dict.fromkeys(subj + topic))[:8],
    }


async def analyze_and_rewrite_queries(
    question: str,
    settings: Dict[str, str],
    previous_context: str = "",
    media_summary: str = "",
) -> Dict[str, Any]:
    """
    Dissects user questions into platform-tailored search queries (`zh_queries` for 知乎/小木虫,
    `xhs_queries` anchored for 小红书硕博科研圈, `en_queries` for Reddit) plus strict relevance
    anchors (`subject_anchors`, `topic_anchors`, `exclude_terms`) for post-retrieval screening!
    """
    plan = _build_heuristic_query_plan(question)
    text_profile, _, _ = resolve_role_models(settings)
    if not text_profile:
        return plan

    sys_prompt = (
        "【请保持极简思考（120字内），直接输出JSON】你是顶尖二次电池与电化学科研情报检索架构师。\n"
        "请深度剖析用户提问，生成**分平台高命中专业检索词**与**精准筛帖锚点**：\n"
        "1. **防噪音与抓痛点铁律**：\n"
        "   - 若用户说‘纽扣电池’，检索词必须转为 `扣式电池`（禁止搜生活词‘纽扣电池’或单独搜‘扣电’）。\n"
        "   - **故障排错优先**：若用户问故障现象（如老是短路、电压低、跳水），第1、2组检索词必须直击**对象 + 故障现象**（如 `扣式电池 短路`、`扣式电池 电压很低`），不要塞入‘组装教程/制作过程’以免搜出一堆基础入门教程而漏掉真正的故障求助帖！\n"
        "2. **`zh_queries`（知乎/小木虫检索式，3组）**：每组 2~3 个词，第1组必须是最精炼的 2 个核心词（如 `扣式电池 短路`）。\n"
        "3. **`xhs_queries`（小红书硕博圈检索式，3组）**：每组 2~3 个硕博实操高频短词（如 `扣式电池 短路`、`装扣式电池 电压低`、`手套箱 扣电 短路`）。\n"
        "4. **`en_queries`（Reddit 检索式，2~3组）**：每组 3~4 个英文词。\n"
        "5. **筛帖锚点**：\n"
        "   - `subject_anchors`：研究对象核心同义词（3~6个）；\n"
        "   - `topic_anchors`：**核心故障现象或特定工艺问题词**（4~8个，只放问题焦点词如 `[\"短路\", \"电压低\", \"电压很低\", \"0V\", \"充不上\", \"毛刺\"]`，不要放宽泛部件词以免泛科普教程混高分！）；\n"
        "   - `exclude_terms`：跨体系或非目标干扰词（如问常规锂电扣电时排除 `[\"超级电容器\", \"锌碘\", \"水系锌\", \"遥控器\", \"宝妈\"]`）。\n"
        "严格只输出 JSON：\n"
        "{\n"
        '  "intent": "一句话精准界定用户的电池科研问题核心",\n'
        '  "zh_queries": ["双词痛点检索式1", "同义现象检索式2", "深层原因检索式3"],\n'
        '  "xhs_queries": ["小红书科研短词1", "小红书科研短词2", "小红书科研短词3"],\n'
        '  "en_queries": ["English query 1", "English query 2"],\n'
        '  "subject_anchors": ["对象词1", "对象词2"],\n'
        '  "topic_anchors": ["核心故障/焦点词1", "焦点词2"],\n'
        '  "exclude_terms": ["干扰词1", "干扰词2"]\n'
        "}"
    )

    parts = []
    if previous_context:
        parts.append(f"【前序对话背景（融合前文主体与本轮追问焦点）】\n{previous_context[:900]}")
    if media_summary:
        parts.append(f"【上传图谱/视频/文档识别信息】\n{media_summary[:900]}")
    parts.append(f"【当前提问】\n{question}")

    try:
        raw = await invoke_model_once(
            text_profile, sys_prompt, "\n\n".join(parts), temperature=0.1, timeout=28.0, max_tokens=3200
        )
        matches = list(re.finditer(r"\{[^{}]*\"zh_queries\"[^{}]*\}", raw, re.DOTALL))
        json_candidate = matches[-1].group(0) if matches else (
            re.search(r"\{.*\}", raw, re.DOTALL).group(0) if re.search(r"\{.*\}", raw, re.DOTALL) else ""
        )
        if json_candidate:
            obj = json.loads(json_candidate)
            raw_zh = _flatten_str_list(obj.get("zh_queries"))
            raw_xhs = _flatten_str_list(obj.get("xhs_queries"))
            raw_en = _flatten_str_list(obj.get("en_queries"))
            if not raw_en and obj.get("en_query"):
                raw_en = _flatten_str_list(obj.get("en_query"))

            zh_qs = list(dict.fromkeys([_sanitize_lab_search_query(q, False) for q in raw_zh if _sanitize_lab_search_query(q, False)]))
            xhs_qs = list(dict.fromkeys([_sanitize_lab_search_query(q, True) for q in (raw_xhs or raw_zh) if _sanitize_lab_search_query(q, True)]))
            en_qs = list(dict.fromkeys([q for q in raw_en if q])) or plan["en_queries"]

            subj = [x for x in _flatten_str_list(obj.get("subject_anchors")) if len(x) >= 2] or plan["subject_anchors"]
            topic = [x for x in _flatten_str_list(obj.get("topic_anchors")) if len(x) >= 2] or plan["topic_anchors"]
            excl = [x.lower() for x in _flatten_str_list(obj.get("exclude_terms")) if len(x) >= 2]

            if zh_qs:
                merged_tokens = list(
                    dict.fromkeys(subj + topic + [w for q in zh_qs for w in q.split() if len(w) >= 2] + plan["core_tokens"])
                )
                return {
                    "intent_summary": str(obj.get("intent") or "").strip(),
                    "zh_queries": zh_qs[:4],
                    "xhs_queries": xhs_qs[:4] or zh_qs[:3],
                    "en_queries": en_qs[:3],
                    "en_query": en_qs[0],
                    "core_tokens": merged_tokens[:18],
                    "subject_anchors": subj[:8],
                    "topic_anchors": topic[:10],
                    "exclude_terms": excl[:10],
                    "must_match_any": list(dict.fromkeys(subj + topic))[:10],
                }
    except Exception:
        pass

    return plan


# ---------------------------------------------------------------------------
# Stage 2.5: Multi-Candidate Scientific Relevance & Quality Screening Engine!
# ---------------------------------------------------------------------------


def is_candidate_title_promising(title: str, query_plan: Optional[Dict[str, Any]] = None) -> bool:
    """
    Fast pre-open filter on search result titles so browsers NEVER waste time opening
    obvious parenting/appliance/conference-spam posts!
    """
    t = (title or "").strip().lower()
    if not t:
        return True
    excl = list(GLOBAL_CONSUMER_NOISE_TERMS) + list((query_plan or {}).get("exclude_terms") or [])
    if any(noise in t for noise in excl):
        # Only keep if strong lab battery term explicitly co-occurs (unlikely in mom/conference posts)
        if not any(pos in t for pos in ("手套箱", "极片", "半电池", "锂片", "磷酸铁锂", "固态电解质", "eis")):
            return False
    return True


def score_thread_relevance_and_quality(th: Dict[str, Any], query_plan: Dict[str, Any]) -> float:
    """
    Scores a collected thread/note (`-100` to `100`) on:
    1) Absence of consumer/lifestyle/conference spam
    2) Substantive content depth (rejecting title-only stubs & '顶/蹭金币' empty threads)
    3) Alignment with `subject_anchors` (what battery system) AND `topic_anchors` (what phenomenon/process)
    4) Laboratory electrochemistry terminology density
    """
    title = (th.get("title") or "").strip()
    q_body = (th.get("question_content") or "").strip()
    replies = th.get("replies") or []

    reply_texts = [(r.get("content") or "").strip() for r in replies if (r.get("content") or "").strip()]
    body_joined = "\n".join(reply_texts)
    full_text = f"{title}\n{q_body}\n{body_joined}".lower()
    title_low = title.lower()

    # 1. Reject hollow stubs (e.g. XHS failed note where body == title and 0 real comments)
    non_title_text = body_joined.replace(title, "").strip()
    if len(re.sub(r"\s+", "", non_title_text)) < 24 and len(re.sub(r"\s+", "", q_body)) < 24:
        return -60.0

    # 2. Hard reject consumer lifestyle / household dry-cell / conference ad noise
    excl_terms = list(GLOBAL_CONSUMER_NOISE_TERMS) + [x.lower() for x in (query_plan.get("exclude_terms") or [])]
    lab_hits = sum(1 for m in LAB_BATTERY_POSITIVE_MARKERS if m in full_text)

    for bad in excl_terms:
        if bad and bad in title_low and lab_hits < 3:
            return -100.0
        if bad and bad in full_text and lab_hits < 2:
            return -80.0

    # 3. Evaluate subject & topic anchor hits
    subj_anchors = [s.lower() for s in (query_plan.get("subject_anchors") or []) if len(s.strip()) >= 2]
    topic_anchors = [t.lower() for t in (query_plan.get("topic_anchors") or []) if len(t.strip()) >= 2]
    core_tokens = [c.lower() for c in (query_plan.get("core_tokens") or []) if len(c.strip()) >= 2]

    score = 0.0
    def _flex_match(anchor: str, target_txt: str) -> bool:
        if anchor in target_txt:
            return True
        # Handle split Chinese phrases like '电压低' matching '电压都很低' / '电压偏低'
        if len(anchor) >= 3 and re.fullmatch(r"[\u4e00-\u9fff]+", anchor):
            if anchor[:2] in target_txt and anchor[-1:] in target_txt:
                return True
        return False

    subj_in_title = any(_flex_match(s, title_low) for s in subj_anchors) if subj_anchors else False
    subj_in_body = any(_flex_match(s, full_text) for s in subj_anchors) if subj_anchors else True
    topic_in_title = any(_flex_match(t, title_low) for t in topic_anchors) if topic_anchors else False
    topic_in_body = any(_flex_match(t, full_text) for t in topic_anchors) if topic_anchors else True

    if subj_in_title:
        score += 26.0
    elif subj_in_body:
        score += 12.0

    # Strong bonus when TITLE directly addresses the user's specific failure/problem (beats generic tutorials!)
    if topic_in_title:
        score += 34.0
    elif topic_in_body:
        score += 10.0

    # Practitioner Q&A troubleshooting thread bonus (peers discussing specific lab failures vs static intro tutorials)
    if topic_in_title and any(qm in title_low for qm in ("求助", "请问", "为什么", "原因", "怎么", "救命", "避坑")):
        score += 10.0

    # Allow genuine lab discussions (lab_hits >= 2) if EITHER subject OR topic matches (avoids dropping colloquial XHS/Muchong posts!)
    if subj_anchors and topic_anchors:
        if not subj_in_body and not topic_in_body:
            return -45.0
        if (not subj_in_body or not topic_in_body) and lab_hits < 2:
            return -35.0
    elif subj_anchors and not subj_in_body and lab_hits < 2:
        return -45.0
    elif topic_anchors and not topic_in_body and lab_hits < 2:
        return -35.0

    # Reject middle-school / household circuit physics ('电源短路的实质是什么') while preserving XHS lab notes
    title_has_battery_domain = subj_in_title or any(
        w in title_low
        for w in (
            "电池", "扣电", "手套箱", "装片", "压片", "封口", "开路电压", "ocv", "0v", "锂", "钠", "锌",
            "极片", "正极", "负极", "隔膜", "电解", "浆料", "涂布", "固态", "阻抗", "eis", "sei", "lfp",
            "ncm", "battery", "cell", "lithium", "electrode", "anode", "cathode",
        )
    )
    if not title_has_battery_domain:
        if any(p in full_text for p in ("家庭电路", "保险丝", "欧姆定律", "灯泡", "初中", "中考", "火线零线")):
            return -70.0
        if lab_hits < 3:
            score -= 48.0
        else:
            score -= 12.0

    # Penalize paper-marketing accounts ('【论文思路66】') & unrequested exotic chemistries (e.g. Zn-I2, supercapacitors)
    if re.search(r"(【论文思路|论文指导|代做|欢迎咨询)", title):
        score -= 48.0

    q_joined = " ".join((query_plan.get("zh_queries") or []) + (query_plan.get("subject_anchors") or [])).lower()
    for exotic_kw in ("超级电容", "锌碘", "水系锌", "锌离子", "铝离子", "镁离子", "燃料电池", "液流电池"):
        if exotic_kw in title_low and exotic_kw not in q_joined:
            score -= 45.0

    if lab_hits == 0 and not (subj_in_title and topic_in_title):
        return -30.0

    # Lab terminology density bonus (distinguishes researcher posts from middle-school physics!)
    score += min(22.0, lab_hits * 4.5)

    # Core token breadth bonus
    tok_hits = sum(1 for c in core_tokens if c in full_text)
    score += min(14.0, tok_hits * 2.5)

    # Substantive content & multi-reply practitioner discussion bonus
    char_len = len(non_title_text)
    if char_len >= 400:
        score += 10.0
    elif char_len >= 120:
        score += 6.0
    if len(reply_texts) >= 2:
        score += min(8.0, len(reply_texts) * 2.0)

    return score


async def filter_and_rank_threads(
    question: str,
    candidates: List[Dict[str, Any]],
    target_max: int,
    query_plan: Dict[str, Any],
    settings: Dict[str, str],
) -> List[Dict[str, Any]]:
    """
    Over-fetched Candidate Screening Pipeline:
    1) Deterministic scientific quality & negative-noise filter (`score >= 28.0`)
    2) LLM Batch Relevance & Practitioner Value Reranker (scores 0~10, strictly drops `< 6`,
       and selects top `target_max` highest-quality matching threads!).
    """
    if not candidates:
        return []

    scored_survivors: List[Tuple[float, Dict[str, Any]]] = []
    for th in candidates:
        sc = score_thread_relevance_and_quality(th, query_plan)
        if sc >= 20.0:
            scored_survivors.append((sc, th))

    scored_survivors.sort(key=lambda x: x[0], reverse=True)
    if not scored_survivors:
        return []

    # Take top deterministic survivors for fast LLM precision screening
    pool = [th for _, th in scored_survivors[: max(target_max * 2 + 2, 10)]]
    text_profile, _, _ = resolve_role_models(settings)
    if not text_profile:
        return pool[:target_max]

    # Build compact batch digest (including peer comment excerpts!) for single-shot LLM judgment
    digest_lines = []
    for idx, th in enumerate(pool):
        replies = th.get("replies") or []
        snippet = " | ".join((r.get("content") or "")[:150].replace("\n", " ") for r in replies[:4])
        q_snip = (th.get("question_content") or "")[:100].replace("\n", " ")
        digest_lines.append(
            f"[{idx}] 标题：《{th.get('title', '')}》\n内容与评论摘录：{q_snip} {snippet}"[:420]
        )

    judge_sys = (
        "【极简思考（120字内），直接输出JSON】你是电池与电化学科研经验帖审稿助手。\n"
        "请逐条评估候选帖子对回答用户【科研提问】的**专业相关性与实操交流价值**（0~10分）：\n"
        "- **8~10分**：直击痛点！探讨同一或相近实验室电池体系的该类故障排查、实验异常、工艺配方或评论区同行答疑交流。\n"
        "- **6~7.5分**：有明确参考价值！如实验室标准组装/测试规范避坑、同类扣电（锂电/钠电通用装配工艺）的实操经验或现象讨论。\n"
        "- **0~5分（淘汰）**：仅淘汰明显无关内容——生活消费帖（宝妈/遥控器/家电维修）、会议广告、中学物理泛科普、营销号《论文思路》、或完全无关的专题（例如用户未问回收却整篇只讲回收工艺且无通用装片参考）。\n"
        "注意：不要过度严苛！只要是真实科研人在实验室语境下讨论相关工艺、电压异常、短路或评论区有实用排错交流的帖子，均应给 6~10 分予以保留。\n"
        "严格只输出 JSON：`{\"scores\": [{\"id\": 0, \"score\": 8.5}, {\"id\": 1, \"score\": 3.0}]}`"
    )
    judge_user = (
        f"【用户科研提问】{question}\n"
        f"【核心问题界定】{query_plan.get('intent_summary') or question}\n\n"
        f"【候选帖子列表】\n" + "\n\n".join(digest_lines)
    )

    try:
        raw = await invoke_model_once(
            text_profile, judge_sys, judge_user, temperature=0.0, timeout=30.0, max_tokens=3600
        )
        m_json = re.search(r"\{[^{}]*\"scores\"\s*:\s*\[.*?\]\s*\}", raw, re.DOTALL)
        if m_json:
            parsed = json.loads(m_json.group(0))
            score_map: Dict[int, float] = {}
            for entry in parsed.get("scores") or []:
                if isinstance(entry, dict) and "id" in entry and "score" in entry:
                    score_map[int(entry["id"])] = float(entry["score"])
            if score_map:
                vetted: List[Tuple[float, float, Dict[str, Any]]] = []
                for idx, th in enumerate(pool):
                    llm_sc = score_map.get(idx, 6.0)
                    if llm_sc >= 5.5:
                        heur_sc = score_thread_relevance_and_quality(th, query_plan)
                        vetted.append((llm_sc, heur_sc, th))
                vetted.sort(key=lambda x: (x[0], x[1]), reverse=True)
                return [x[2] for x in vetted[:target_max]]
    except Exception:
        pass

    return pool[:target_max]


def is_thread_relevant_to_query(title: str, replies: List[Dict[str, Any]], must_match_any: List[str]) -> bool:
    th_dummy = {"title": title, "replies": replies, "question_content": ""}
    plan_dummy = {"subject_anchors": must_match_any, "topic_anchors": must_match_any, "core_tokens": must_match_any}
    return score_thread_relevance_and_quality(th_dummy, plan_dummy) >= 24.0


# ---------------------------------------------------------------------------
# Stage 3: Authoritative Academic Synthesis (Single or Multi-Model Collaborative)
# ---------------------------------------------------------------------------


def build_synthesis_prompts(
    question: str,
    citations: List[Dict[str, Any]],
    citation_offset: int = 0,
    previous_context: str = "",
    media_summary: str = "",
    collab_peer_opinion: str = "",
) -> Tuple[str, str]:
    evidence_blocks = []
    prompt_cites = citations[:50]
    per_card_chars = max(650, min(1200, 28000 // max(1, len(prompt_cites))))
    for c in prompt_cites:
        idx = c.get("index") or (citation_offset + 1)
        block = (
            f"[{idx}] 来源：{c.get('forum_name')} | 标题：《{c.get('thread_title')}》\n"
            f"位置：{c.get('floor_label')} {c.get('reply_author') or ''}\n"
            f"摘录：\n{c.get('reply_content', '')[:per_card_chars]}"
        )
        evidence_blocks.append(block)

    evidence_text = "\n\n---\n\n".join(evidence_blocks) if evidence_blocks else "（当前未检索到直接匹配的外部原帖，请依据电化学权威文献共识作答，不加虚构角标。）"

    is_followup = bool(previous_context.strip())

    if is_followup:
        structure_spec = (
            "本轮为承接上文的**深入追问**，正文第一行必须以 `## 追问深度解答` 开头，随后使用清晰的 `### ` 小节、加粗要点及必要的 Markdown 表格直接回答本轮追问核心。"
        )
    else:
        structure_spec = (
            "正文必须严格采用以下**四段式学术报告架构**（若用户的提问同时包含多个独立子问题，请在每一部分内部清晰分模块逐一回应）：\n\n"
            "## 一、核心结论速览\n"
            "> 用引用块给出 2~4 条结论明确的定性判断、根因优先级排序与首选对策。\n\n"
            "## 二、方案对比与机理剖析\n"
            "- 使用**标准 Markdown 表格**直观对比核心故障成因/候选方案（包含：维度/成因 | 作用位点与电化学/物理机理 | 关键控制参数窗口 | 误判点或副作用 | 证据溯源）；\n"
            "- 配合简明分点（`### 1. ...`）阐明深层机理。\n\n"
            "## 三、同行实操经验与文献实证\n"
            "- 提炼检索到的各平台硕博同行实测案例、具体工艺参数与避坑细节，句末精准标注引用编号如 `[2]`、`[5]`。\n\n"
            "## 四、实验室落地操作与避坑指南\n"
            "- 按手套箱/实验台实际操作先后顺序，给出可直接执行的分步排查 SOP 与量化合格判据。"
        )

    sys_prompt = (
        "你是顶尖二次电池材料、电芯工程与电化学表征专家。\n"
        "请融合多源实操证据与权威电化学积淀，直接撰写一份**逻辑严密、层次分明、排版优美的正式中文科研报告**。\n\n"
        f"{structure_spec}\n\n"
        "**铁律要求**：\n"
        "1. **【高效推演纪律】**：内部思考请高度凝练（控制在300字以内，**严禁在思考中逐条罗列 Need 清单或预写大纲草稿**），把输出空间留给完整深入的正式中文正文！\n"
        "2. **【纯净排版】**：正式输出第一行必须直接是 `## ` 二级标题，通篇使用地道严谨的中文（禁止夹杂 Need/Then/Table with rows 等英文草稿词或 `...` 占位符）。\n"
        "3. 凡引用证据中的具体经验或数值，在句末标注 `[n]` 角标；**严禁把参考帖子作者的个人实验参数或工况误当成提问者本人的描述**（例如帖主提到“开路电压3V”，必须写“部分同行案例遇到开路电压正常但充不进电”，绝不能说成“你描述的情况是开路电压3V”）；切勿将非用户提问场景的证据强行套用；证据未覆盖的专业维度请依据学术共识自然补齐。\n"
        "4. 物理量与化学式请写整洁的 `LiFePO4`、`Li+`、`R_SEI`、`R_ct`、`OCV`，禁止输出 `\\mathrm{}` 或 `\\( ... \\)`。"
    )

    u_parts = []
    if previous_context:
        u_parts.append(f"【前序问答记录】\n{previous_context[:2000]}")
    if media_summary:
        u_parts.append(media_summary[:3500])
    if collab_peer_opinion:
        u_parts.append(f"【协同模型交叉意见】\n{collab_peer_opinion[:1800]}")
    u_parts.append(f"【用户提问】\n{question}")
    u_parts.append(f"【检索到的多源证据】\n{evidence_text}")

    return sys_prompt, "\n\n".join(u_parts)


async def stream_battery_synthesis(
    question: str,
    citations: List[Dict[str, Any]],
    settings: Dict[str, str],
    previous_context: str = "",
    media_summary: str = "",
    vision_images: Optional[List[Dict[str, str]]] = None,
    on_status: Optional[Any] = None,
) -> AsyncGenerator[str, None]:
    text_profile, vision_profile, extra_text_models = resolve_role_models(settings)
    if not text_profile:
        if not citations:
            yield "### 尚未配置 AI 模型接口\n\n请点击右上角 **「模型设置」** 添加模型 API Key。"
            return
        yield f"### 原文聚合摘要（共搜集到 {len(citations)} 条记录）\n\n"
        for c in citations[:10]:
            snippet = re.sub(r"\s+", " ", c.get("reply_content", "")).strip()[:160]
            yield f"- **[{c['index']}] 《{c.get('thread_title')}》**（{c.get('forum_name')}）：{snippet}…\n"
        return

    collab_peer_opinion = ""
    collab_on = str(settings.get("collab_mode") or "0") == "1"

    # If Collaborative Mode is ON and a second text reasoning model is configured, gather concise peer insight first!
    if collab_on and extra_text_models:
        peer = extra_text_models[0]
        if on_status:
            await on_status(f"协同模式：正在汇集 {peer.get('name') or peer.get('model')} 交叉分析意见...")
        try:
            peer_sys = "你是电池科研协同评审专家。请针对问题与附件/证据，用300字以内给出最关键的机理要点、推荐参数与易漏细节，供主模型整合。"
            ev_short = "\n".join(f"[{c['index']}] {c.get('thread_title')}: {(c.get('reply_content') or '')[:300]}" for c in citations[:6])
            peer_u = f"问题：{question}\n{media_summary[:1200]}\n证据摘录：\n{ev_short}"
            collab_peer_opinion = await invoke_model_once(peer, peer_sys, peer_u, temperature=0.2, timeout=28.0)
        except Exception:
            collab_peer_opinion = ""

    sys_prompt, user_prompt = build_synthesis_prompts(
        question=question,
        citations=citations,
        previous_context=previous_context,
        media_summary=media_summary,
        collab_peer_opinion=collab_peer_opinion,
    )

    # Pass images directly to text_profile too ONLY if text_profile itself supports vision and collab didn't already use another model
    pass_imgs = vision_images if (vision_images and text_profile.get("role_vision")) else None

    try:
        async for delta in stream_model_profile(
            text_profile,
            sys_prompt,
            user_prompt,
            images=pass_imgs,
            temperature=0.25,
            max_tokens=16384,
            require_report_heading=True,
            on_thinking_progress=on_status,
        ):
            yield delta
    except Exception as exc:
        yield f"\n\n> 生成中断：`{exc}`。右侧已保留搜集到的全部原文卡片。"
