<div align="center">

<img src="web/icon-192.png" width="96" height="96" alt="we-can-find icon" />

# we-can-find

**新一代 Local-First 多源信息并发检索与 AI 深度综合工作台**

*添加任何来源，搜索任何信息。一问并发全网，句句可溯原帖，密钥与知识 100% 加密归属于你自己的本地文件夹。*

[![在线工作台](https://img.shields.io/badge/在线使用-we--can--find.gaomuxipian.com-1d4ed8?style=flat-square&logo=cloudflare&logoColor=white)](https://we-can-find.gaomuxipian.com)
[![交互式指南](https://img.shields.io/badge/交互式图文指南-%2Fguide.html-0d9488?style=flat-square)](https://we-can-find.gaomuxipian.com/guide.html)
[![Android APK](https://img.shields.io/badge/Android%20APK-v1.0.2%20(2.4MB)-10b981?style=flat-square&logo=android&logoColor=white)](https://github.com/ZNaiGaomu/we-can-find/releases/latest)
[![Web Version](https://img.shields.io/badge/Web-v5.36-0f172a?style=flat-square)](https://we-can-find.gaomuxipian.com)
[![Companion](https://img.shields.io/badge/浏览器伴侣-MV3%20v2.1.4-3b82f6?style=flat-square&logo=googlechrome&logoColor=white)](https://github.com/ZNaiGaomu/we-can-find/releases/latest)
[![Security](https://img.shields.io/badge/Local--First-AES--256--GCM-059669?style=flat-square)](#03--local-first-安全与隐私架构)

**[立即打开在线工作台](https://we-can-find.gaomuxipian.com)** · **[打开交互式演示与 14 页 PPT 指南](https://we-can-find.gaomuxipian.com/guide.html)** · **[下载 Android 客户端 & 伴侣扩展](https://github.com/ZNaiGaomu/we-can-find/releases/latest)** · **[5 分钟新手教程](#04--5-分钟新手全流程使用指南)** · **[自主部署](#07--全端生态与自主部署指南)**

</div>

---

## 核心指标速览

| 零云端密钥 | 任意多源并发 | 超长上下文不断流 | 全端数据 100% 互通 |
| :---: | :---: | :---: | :---: |
| **`0` 云端密钥留存** | **`7+` 主流平台 & 任意自定义站** | **`140K ~ 1M` 自适应窗口** | **Web `v5.36` + 伴侣 `v2.1.4` + Android `v1.0.2`** |
| 服务端仅存加盐 PBKDF2 密码哈希，API Key / Cookie / 笔记全落盘本机 | 深度适配图文与视频平台，连同正文、字幕与高赞热评一起抓 | 多模型专长协同 + 三级超限静默降级 + 防假死看门狗 & 一键续写 | 桌面与手机目录结构完全一致，支持 `.zip` 一键导出与智能去重合并 |

---

## 01 · 为什么是 we-can-find？

查资料最耗时间的，从来不是「搜不到」，而是在 6 个 App 之间来回切标签页、在软文里翻真实评论、面对 AI 看似顺畅却无从核验的「自信胡说」，以及不敢把私有笔记与 API Key 交给陌生云端。

| 维度 | 传统多平台手动搜索 | 通用 AI 搜索 / 聊天助手 | ✦ `we-can-find` 破局方案 |
| :--- | :--- | :--- | :--- |
| **信息来源覆盖** | 知乎、小红书、B站、Reddit 反复切窗、手动翻译中英文关键词 | 进不去需登录的垂直社区、小红书正文与长视频字幕评论 | **任意源并发助采**：中英文智能改写 + 均衡配额调度，连正文、视频字幕与高赞热评一起抓 |
| **可信度与核验** | 高赞干货藏在评论区第 20 楼，开 30 个标签页看完即散 | 结论常夹杂编造细节，缺少逐句可查证的原帖楼层与作者出处 | **双栏 `[n]` 精准溯源**：左看结构化研报，右核真实原帖，点击角标秒级高亮定位与直达原站 |
| **隐私与归属权** | 收藏夹散落在各大平台，随时面临删帖失效 | 历史对话、个人资料与 API Key 托管在第三方云端，迁移受限 | **Local-First 绝对私密**：二次密码本地 `AES-256-GCM` 加密落盘你自己的文件夹，零云端密钥 |
| **知识沉淀能力** | 难以汇总复用，下次遇到同类问题重头再搜 | 聊天记录一长就乱，很难围绕专题持续演进与高质量交付 | **全链路沉淀**：原帖库 + 笔记簿 + 三模式追问闭环 + 离线 **150 DPI A4 高清 PDF** 全域导出 |

---

## 02 · 六大核心引擎全景

### ① 任意来源并发检索引擎 + 开源伴侣扩展 `v2.1.4`
- 内置并深度适配 **知乎、小红书、哔哩哔哩、YouTube、Reddit、小木虫、NotebookLM**，更支持点击「`+ 添加数据源`」自由接入**任意垂直论坛、技术文档站、视频平台或本机 MCP 工具**。
- 智能中英文检索式改写、**单源采集数量无上限**、严格规范化 URL 去重、噪声过滤与分档相关性排序，自动补全视频简介、字幕与高赞热评。
- 开源伴侣扩展（Manifest V3 `v2.1.4`）仅含可读明文源码（`manifest.json` / `content.js` / `background.js`），**无任何混淆与远程遥测**：支持一键采集个人登录态加密存入本机，检索时在严格最小化的后台窗口静默助采需登录 / JS 渲染页面，抓完即关不打扰主浏览。

### ② 多模型专长协同与超长上下文
- 无缝接入 **OpenAI 兼容协议**（DeepSeek、GPT-4o、Claude 中转、硅基流动等）、**Google Gemini 原生接口** 与 **本机 Ollama**；支持一键拉取上游模型列表与连通性测试。
- 开启顶栏「**多模型协同**」后：粘贴的截图 / PDF / 视频附件自动路由给 **视觉多模态模型** 识图解析，问题重写与深度推理交由 **文本主力模型**（配置多个文本模型时更自动交叉比对分歧点并收敛）。
- 动态上下文窗口自适应（`128K ~ 1M` Tokens，最高保留 140K 字符历史上下文）、原生多轮 `user`/`assistant` 对话构建、**三级超限静默降级重试**，并内置 SSE 微批流式防假死看门狗与一键无损续写。

### ③ 问答双栏工作台 · 两级目录与 ✨ AI 语义定位
- 左栏堆叠式多轮解答（前序回答永不覆盖），完整渲染 Markdown、表格横向滚动提示、KaTeX 科学公式，支持 `Ctrl+V` 粘贴截图及**不限数量与大小**的文档/表格/视频附件；右栏独立滚动、支持拖拽调宽与一键收起（手机端自动切换为「综合解答 / 原帖与评论」分栏及三段式底栏抽屉）。
- 聊了 20 轮也不迷路：吸顶阅读进度条（Scroll-Spy）实时追踪当前轮次与章节，内置**两级结构目录**与 **✨ AI 找** 语义定位（问答目录、右侧原帖区、笔记关联原帖、已存原帖库与笔记簿全面支持），记不清原词也能凭模糊印象秒级跳到精确段落或楼层；支持 `@作者`、`#编号` 与 `仅看正文引用` 筛选。
- 检索与流式推演期间可随时切去翻历史或读笔记，顶部「**后台任务横幅**」实时汇报进度，随时一键返回不中断生成。

### ④ 自研零依赖 150 DPI 高清 PDF 与 7 处全域导出
- 内置完全自托管的离线渲染引擎 [`web/pdf_export.js`](web/pdf_export.js)，不依赖第三方云服务或系统弹窗打印，在桌面浏览器、手机网页及 Android WebView 中均可离线一键生成标准 **ISO PDF 1.4** A4 排版文档（两阶段精确页码 `第 X / Y 页`、自适应列宽表格与跨页重复表头、代码胶囊、`[n]` 引用角标、个人批注框与溯源原文清单，移动端自动 DPI 缩放防 OOM）。
- **全部 7 处导出入口** 均同时支持 **Markdown (`.md`)** 与 **高清 PDF (`.pdf`)**：问答报告底栏、笔记阅读器 `⋯` 菜单、我的笔记顶栏批量导出、已存原帖批量栏、原帖阅读器 `⋯` 菜单、历史抽屉批量栏与历史单条导出；另支持可分享笔记包（`.ebnote.json`）连同关联原帖一键打包分享。

### ⑤ 已存原帖库 + 我的笔记簿 + 历史抽屉
- **已存原帖库**：支持粘贴单帖链接直接提取正文与楼层入库、按平台分类、多词 `AND` 检索与 ✨ AI 语义找原帖、一键智能去重、批量星标/带入工作台追问/合并存入笔记/清理未收藏，以及手机/桌面零抖动分离式吸顶搜索栏。
- **我的笔记簿**：内置两级目录与阅读进度条、关联原帖按来源分类与正文引用筛选、点击正文 `[n]` 自动解除筛选高亮跳转，并支持独创的 **三模式持续追问闭环**。
- **历史记录抽屉**：全文检索、星标置顶、重命名、批量导出（`.md` / `.pdf`）与删除二次确认。

### ⑥ Android 原生轻壳客户端 `v1.0.2` & 跨设备智能同步
- 原生 Kotlin + WebView 打造（R8 瘦身后 Release APK 仅约 **2.4 MB**），默认直连在线版并支持切换任意自托管地址，无需另装扩展——**内置与桌面伴侣同源的安卓助采引擎**（`chrome_shim.js` + 无 CORS `OkHttp` 代理 + 桌面视口隐藏 WebView 池）。
- **Android SAF 真文件夹直连**（持久化权限不丢失，目录格式与电脑端 100% 一致）、**`BiometricPrompt` 硬件指纹快捷解锁二次密码**、检索期间自动前台保活、内置安全登录与验证码人工接管页（拦截跳 App / 切换桌面 UA / 一键保存二维码到相册）、以及系统「分享到 we-can-find」直达提问框。

---

## 03 · Local-First 安全与隐私架构

即使直接使用在线托管版（[we-can-find.gaomuxipian.com](https://we-can-find.gaomuxipian.com)），你的所有敏感密钥与知识资产依然 **100% 归你所有、永不写入云端数据库**：

```mermaid
flowchart LR
    subgraph Local["用户本机 / 手机本地目录 (Local-First · AES-256-GCM)"]
        UI["Web / Android 工作台 UI<br/>(双栏溯源 · KaTeX · 离线 PDF)"]
        Vault["LocalVault 本地加密文件夹<br/>API Keys · Cookies · 笔记 · 原帖 · 历史"]
        Ext["开源伴侣引擎 (MV3 v2.1.4 / 安卓内置)<br/>一键登录同步 · 最小化后台静默助采"]
    end

    subgraph Edge["无状态边缘服务端 (Cloudflare Workers / Local FastAPI)"]
        Worker["API 网关 & 检索编排器<br/>并发抓取 · 分档排序 · SSE 流式转发"]
        D1[("Cloudflare D1<br/>仅存用户名 + 加盐 PBKDF2 哈希")]
    end

    subgraph External["外部数据源 & 用户自备 AI"]
        Sites["知乎 / 小红书 / B站 / YouTube<br/>Reddit / 小木虫 / 任意自定义站"]
        LLM["OpenAI 兼容 / Gemini / Claude / Ollama"]
    end

    UI <--> Vault
    UI <--> Ext
    Ext <--> Sites
    UI <--> Worker
    Worker <--> D1
    Worker <--> Sites
    Worker <--> LLM
```

| 边界位置 | 实际存储内容 | 安全保障说明 |
| :--- | :--- | :--- |
| **☁ 云端（Cloudflare D1）** | **仅存 2 样**：用户名 + 加盐 PBKDF2 密码哈希 | 永不持久化 API Key、Cookie、历史、原帖与笔记；Worker 仅单次无状态流式转发，响应结束即释放内存；零第三方埋点与遥测 |
| **🔐 本机文件夹（LocalVault）** | `account_config.enc.json`（模型 Key & 数据源）、`auth_sessions.enc.json`（站点 Cookie）、`vault_meta.json`（账号隔离校验）、`search_history/`、`saved_threads/`、`lab_notes/`、`logs/` | 二次密码使用 `PBKDF2-SHA256 (100,000 次迭代)` 在本地派生 256 位密钥加密，**仅驻留页面内存、从不发往服务器**（Android 端支持硬件指纹快捷解锁） |

```text
📁 My-WeCanFind-Vault/               # 桌面与 Android 手机 100% 一致的目录结构
├── account_config.enc.json          # AI 模型 API Keys & 数据源配置 (AES-256-GCM 加密)
├── auth_sessions.enc.json           # 各平台个人 Cookie 登录态 (AES-256-GCM 加密)
├── vault_meta.json                  # 账号归属校验，严格防止多账号串库
├── search_history/                  # 检索历史索引与完整多轮对话 (.json / .md)
├── saved_threads/                   # 已收录原帖正文与完整评论楼层
├── lab_notes/                       # 我的笔记簿 (.json / .md) 与关联原帖溯源
└── logs/                            # 按日归档的本地运行诊断日志 (.log)
```

---

## 04 · 5 分钟新手全流程使用指南

> 零部署即可体验：直接打开 **[https://we-can-find.gaomuxipian.com](https://we-can-find.gaomuxipian.com)**（推荐桌面端 **Chrome / Edge**，手机端推荐安装 [Android APK `v1.0.2`](https://github.com/ZNaiGaomu/we-can-find/releases/latest)）。也可以打开 **[交互式图文演示版指南](https://we-can-find.gaomuxipian.com/guide.html)** 边看动画边勾选进度。

### Step 1 · 注册个人账号，并牢记「二次密码」
1. 打开网站后切换至「**免费注册**」，填写用户名与登录密码（`≥ 6` 位）。
2. 设置**二次密码（须与登录密码不同）**：这是你本机文件夹的 `AES-256-GCM` 加密锁口令，只在浏览器本地派生密钥，**绝不上传服务器**。
3. 后续刷新页面只需输入二次密码（Android 端可开启指纹/人脸快捷解锁）即可秒速恢复工作区。

> ⚠️ **重要提醒**：服务端完全不保存二次密码，一旦遗忘无法解密旧的 `.enc.json` 密文，请务必保存在密码管理器中（已存的明文 `.md` 笔记与原帖在本地文件夹中仍可直接查阅）。

### Step 2 · 绑定本地空文件夹（开启 LocalVault 实时落盘）
1. 登录后点击顶栏右侧「**绑定本地文件夹**」，新建或选择一个专属空文件夹（如 `My-WeCanFind-Vault`）。
2. 此后所有配置、登录态、检索历史、原帖与笔记均实时落盘本机，无需手动保存。
3. 在暂不支持 File System Access API 的浏览器（如 Firefox / Safari）中会自动平滑降级至浏览器加密 IndexedDB，同样支持随时「导出存档包 (`.zip`)」。

### Step 3 · 配置 AI 模型接口 & 开启「多模型协同」
1. 点击顶栏「**模型设置 → + 添加新模型接口**」，点选预设模板即可自动填入 Base URL。
2. 填入你的 API Key → 点击「**拉取模型列表**」勾选模型 → 点击「**测试此模型**」确认绿灯通过。
3. **强烈推荐开启「多模型协同」**：
   - **高性价比黄金组合**：`DeepSeek`（勾选文本推理/重写） + `Gemini 2.5 Flash` 或硅基流动 `Qwen2.5-VL`（勾选图片/视频识别）。日常纯文检索极省钱，贴图或传视频自动调用视觉强模型识图。
   - **全能省心组合**：单个 `GPT-4o` 或 `Gemini 2.5 Pro` 同时勾选文本与视觉能力。

### Step 4 · 安装开源伴侣扩展 `v2.1.4` & 两步接通任意数据源
> 📱 **Android 客户端用户可跳过安装扩展**：App 已内置同源安卓助采引擎，直接进入「数据源」页登录即可！

- **桌面端 4 步安装伴侣扩展**：
  1. 登录后进入顶部「**数据源**」页，点击「**下载伴侣扩展 (.zip)**」（已自动绑定在线域名；也可在 [Releases](https://github.com/ZNaiGaomu/we-can-find/releases/latest) 下载 `we-can-find-companion-v2.1.4.zip`）并解压到固定目录。
  2. 打开 `chrome://extensions/` 或 `edge://extensions/`，开启右上角 **开发者模式**。
  3. 点击「**加载已解压的扩展程序**」，选中包含 `manifest.json` 的文件夹。
  4. 回到 `we-can-find` 网页刷新，看到「**已连接**」绿灯即完成。
- **2 步同步任意网站登录态**：
  1. 在数据源卡片点击「**① 去原站登录**」，在新标签页登录你的个人账号。
  2. 返回点击「**② 我已登录 · 保存**」，扩展自动采集登录态并 `AES-256` 加密存入 `auth_sessions.enc.json`（免 F12 抓包）。
  3. 点击「**`+ 添加数据源`**」可自由添加任何论坛、文档站或视频平台，并自由设定单次采集篇数（无上限）。

### Step 5 · 发起首次检索、追问定位与高清导出
1. 回到「**问答检索**」页，勾选想要的检索源（支持 `Ctrl+V` 直接粘贴截图或上传任意文档/视频），点击「**检索**」。
2. 检索期间可自由切换页面浏览历史或笔记，顶部「**后台检索横幅**」随时一键返回。
3. 点击左侧解答内任意 `[n]` 角标秒级定位右侧原帖与评论；多轮追问时可勾选底部「**重搜新帖**」，点击顶部「**📑 目录**」或「**✨ AI 找**」快速跳段。
4. 满意的报告一键「**存入我的笔记**」，或直接导出 **Markdown (`.md`)** / **150 DPI 高清 PDF (`.pdf`)** / **分享笔记包 (`.ebnote.json`)**。

---

## 05 · 知识闭环：三模式追问与高频实战场景

### 独创三模式持续追问闭环

| 模式 | 入口与触发方式 | 适用场景与沉淀方式 |
| :--- | :--- | :--- |
| **Mode A · 笔记内原地追问** | 打开任意已存笔记，直接滑到底部追问区提问（支持贴新图、勾选「额外联网重搜」） | 单篇报告快速核查细节或补充案例；结果一键「**追加写入本篇笔记**」或「**另存为新笔记**」 |
| **Mode B · 带入工作台联动回写** | 点击笔记阅读器顶栏「**带入追问 ↗**」 | 需要宽敞双栏、连续多轮深度拆解与大规模重搜；随时点击顶部「**同步更新回原笔记**」无缝回写 |
| **Mode C · 多篇笔记 / 原帖联合综析** | 在「我的笔记」或「已存原帖」批量勾选 `2~N` 篇 → 点击「**联合追问 / 带入工作台 ↗**」 | 竞品横向对比、多批次实验复盘、阶段性专题综述；跨笔记交叉比对并导出汇报级 PDF |

### 四类最受欢迎的日常工作流
- **🔬 学术科研与实验排错**（推荐：`小木虫 + 知乎 + Reddit + YouTube`）：直接贴入 EIS 阻抗谱 / 实验异常截图，视觉模型识图后并发检索海内外实操经验，输出带 LaTeX 公式与原帖溯源的排错笔记 + A4 高清 PDF。
- **💻 工程技术选型与排障**（推荐：`Reddit + 知乎 + B站 + 官方文档站`）：中英文自动改写，横向汇总真实生产环境踩坑与优化方案，关键原帖收藏入库并导出 Markdown 归档至 Obsidian / Notion。
- **🧭 真实口碑、消费避坑与旅行攻略**（推荐：`小红书 + B站 + 知乎 + 抖音`）：伴侣静默抓取图文正文与高赞热评，过滤软文水贴，直接提炼「值得买 / 劝退点 / 替代方案」，点击 `[n]` 直核真实评论楼层。
- **📊 行业调研与专题研报撰写**（推荐：`自定义行业站 + YouTube + NotebookLM`）：分主题沉淀多篇笔记后使用 **Mode C** 跨专题联合综析，一键导出 150 DPI 汇报级 PDF 或 `.ebnote.json` 团队笔记包。

---

## 06 · Android 客户端 `v1.0.2` 与跨设备同步

从本仓库 **[Releases (`v1.0.2`)](https://github.com/ZNaiGaomu/we-can-find/releases/latest)** 下载并安装 **`we-can-find-v1.0.2.apk`**（约 `2.42 MB`，正式签名，支持覆盖升级旧版 `v1.0.0` / `v1.0.1` 不丢本地数据）：

- **手机端开箱能力**：无需另装插件；内置 SAF 真文件夹授权、硬件级指纹快捷解锁二次密码、前台保活服务（检索切后台不断流）、安全登录接管页（防跳 App + 一键切桌面 UA + 一键存二维码到相册）、拍照/多文件上传、导出 PDF/MD 直接分享至微信/QQ，以及从其他 App「分享到 we-can-find」。
- **在线热更新**：Web 工作台更新后无需重装 APK，点击 App 顶栏 **`↻`** 刷新按钮即可加载最新前端版本。
- **电脑 ↔ 手机丝滑同步（两种方式任选）**：
  1. **一键 `.zip` 智能去重合并**：在「本地存档管理」点「**导出存档包 (`.zip`)**」发到另一台设备 → 点「**合并导入 (`.zip`)**」，自动校验同一账号与二次密码、按时间与规范化链接智能去重保留双方新增（导入前自动备份，可选是否包含 Cookie）。
  2. **第三方网盘/工具无感双向同步**：由于电脑与手机的 LocalVault 目录格式 100% 一致，可直接用 **Syncthing / FolderSync / 坚果云** 双向同步同一个文件夹，回到前台自动检测外部更新并刷新。

---

## 07 · 全端生态与自主部署指南

| 运行方式 | 适合人群 | 核心特点 |
| :--- | :--- | :--- |
| **★ 在线 Web 工作台**（[直达](https://we-can-find.gaomuxipian.com)） | 推荐所有新用户 | 零部署 3 分钟上手；Local-First 数据仍全归个人本地文件夹；伴侣下载包已自动绑定域名 |
| **📱 Android 客户端**（[下载 APK](https://github.com/ZNaiGaomu/we-can-find/releases/latest)） | 移动办公 / 随时检索 | 约 `2.42 MB` 原生轻壳，内置伴侣助采引擎 + 指纹解锁 + 跨端 ZIP 智能合并 |
| **☁ 自托管 Cloudflare Workers + D1** | 开发者 / 私有域部署 | 免费额度即够个人长期使用；`npm run deploy` 自动注入你的自有域名打包伴侣扩展 |
| **💻 本地 Python FastAPI 单机版** | 纯本机 / 局域网 / NotebookLM | Windows 双击 `start.bat` 秒启；支持本机已授权的 NotebookLM MCP 桥接 |

> 本仓库仅包含纯净可部署源码，**不包含任何个人密钥、Cookie、数据库 ID、签名密钥或私有域名**。克隆后填入你自己的 Cloudflare 资源与 AI Key 即可独立运行。

### 方式一：部署到 Cloudflare Workers + D1（推荐）

前置要求：Node.js `>= 18`、免费的 [Cloudflare 账号](https://dash.cloudflare.com/) 与 `wrangler` CLI。

```bash
# 1. 克隆仓库并登录 Wrangler
git clone https://github.com/ZNaiGaomu/we-can-find.git
cd we-can-find/cf-search-all
npm install -D wrangler
npx wrangler login

# 2. 创建 D1 数据库并复制配置模板
npx wrangler d1 create we-can-find-auth-db
cp wrangler.example.jsonc wrangler.jsonc
# 编辑 wrangler.jsonc，填入上一步输出的 database_id（如需绑定自定义域名，取消 routes 注释填入域名）

# 3. 初始化远程 D1 表结构并设置 JWT 签名密钥（勿明文写入配置文件）
npx wrangler d1 migrations apply we-can-find-auth-db --remote
npx wrangler secret put JWT_SECRET

# 4. 同步前端资源、自动打包伴侣扩展并一键上线
npm run deploy
```

> **自动域名注入**：`npm run sync-assets` 打包 `public/we-can-find-companion.zip` 时，会自动读取本地 `wrangler.jsonc` 中的 `routes` 自定义域名注入扩展包（不污染 Git 源码）。

### 方式二：本地 Python FastAPI 单机运行

```bash
git clone https://github.com/ZNaiGaomu/we-can-find.git
cd we-can-find

python -m venv .venv
# Windows: .venv\Scripts\activate  |  macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt

python -B -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```
Windows 用户也可直接双击根目录 [`start.bat`](start.bat) 一键启动并打开浏览器。

### 方式三：自行编译 Android APK

详见 [`android/README.md`](android/README.md)：配置 `android/local.properties`（指向本机 Android SDK）与可选发布签名 `android/keystore.properties`（参考 [`android/keystore.properties.example`](android/keystore.properties.example)），执行 `./gradlew assembleRelease` 即可（Gradle 构建前会自动同步 `../companion-extension/` 核心脚本）。

---

## 08 · 新用户最关心的 8 个问题（FAQ）

<details open>
<summary><strong>1. 使用在线托管版（we-can-find.gaomuxipian.com）安全吗？站长能看到我的 API Key 或笔记吗？</strong></summary>

完全看不到。服务端（Cloudflare D1）**仅存储**你的用户名和加盐 PBKDF2 密码哈希。你的 AI API Key、各平台 Cookie、历史记录、已存原帖与笔记全部使用二次密码在浏览器本地通过 `AES-256-GCM` 加密并保存在你自己的本地文件夹中，零云端数据持久化。
</details>

<details>
<summary><strong>2. 如果忘记了「二次密码」怎么办？</strong></summary>

由于二次密码从不上传服务器，服务端无法为你找回，请务必在注册时存入密码管理器。若确实遗忘，你仍可登录账号并重新绑定新文件夹重新配置模型与数据源，但旧的 `.enc.json` 密文无法解开（已存的明文 `.md` 笔记与原帖在本地文件夹中仍可直接查看）。
</details>

<details>
<summary><strong>3. 必须安装浏览器伴侣扩展吗？不装能不能先试用？</strong></summary>

可以不装先体验！Reddit、小木虫及多数公开网页不装扩展也能直接通过边缘端检索。但如果你希望一键同步个人登录态，并稳定抓取小红书、知乎、B站、YouTube、抖音等需登录 / JS 渲染平台与视频字幕评论，强烈建议花 1 分钟安装开源伴侣扩展 `v2.1.4`。
</details>

<details>
<summary><strong>4. 推荐使用什么浏览器？Firefox 或 Safari 能用吗？</strong></summary>

桌面端强烈推荐使用 **Chrome 或 Edge**，因为它们完整支持 File System Access API（真实本地文件夹实时落盘）与 MV3 伴侣扩展。Firefox / Safari 等浏览器也可打开使用，系统会自动降级至加密 IndexedDB 存档，同样支持 `.zip` 导出备份。
</details>

<details>
<summary><strong>5. Android 手机客户端 v1.0.2 需要另外安装浏览器扩展吗？</strong></summary>

不需要！Android 客户端已内置与桌面伴侣同源的安卓助采引擎（含 OkHttp 无 CORS 代理与隐藏桌面视口 WebView 池），下载约 `2.42 MB` 的 APK 安装后即可直接绑定手机文件夹、开启指纹快捷解锁并登录助采各大平台。
</details>

<details>
<summary><strong>6. 电脑和手机之间怎么同步我的笔记、历史和配置？</strong></summary>

两种方式都很丝滑：① **一键 ZIP 智能合并**——在「本地存档管理」点击「导出存档包 (`.zip`)」，传到另一台设备后点击「合并导入 (`.zip`)」，自动按时间与规范化链接智能去重保留双方新增（导入前自动备份）；② 使用 **Syncthing / FolderSync / 坚果云** 双向同步同一目录，格式 100% 互通。
</details>

<details>
<summary><strong>7. 多模型协同怎么配置最划算、效果最好？</strong></summary>

最受欢迎的组合是：添加 DeepSeek（或其他擅长深度长文推理的文本模型）作为主力文本模型，再添加 Gemini 2.5 Flash 或硅基流动 Qwen2.5-VL 勾选「图片/视频识别」，然后开启顶栏「多模型协同」。这样日常纯文字搜索极省钱，贴图/传视频时又自动调用视觉强模型精准识图。
</details>

<details>
<summary><strong>8. 多轮对话很长时，会不会爆上下文或导出 PDF 失败？</strong></summary>

不会。系统支持动态上下文窗口自适应（`128K–1M` Tokens），超限时自动三级静默降级重试；同时内置 SSE 防假死看门狗与一键无损续写。导出方面，自研的零依赖 `pdf_export.js` 引擎可离线分页渲染最高 100 页 A4 150 DPI 高清 PDF（Android 端自动启用自适应 DPI 缩放与防 OOM 字节安全上限），桌面和手机端都稳如磐石。
</details>

---

## 项目目录结构

```text
we-can-find/
├── cf-search-all/                 # Cloudflare Workers + Static Assets + D1 部署工程
│   ├── migrations/
│   │   └── 0001_init_users.sql    # D1 用户表初始化 SQL
│   ├── scripts/
│   │   └── sync_assets.mjs        # 前端资源同步 & 伴侣扩展自动打包脚本（零依赖）
│   ├── src/
│   │   ├── index.ts               # Worker 主入口、路由分发、AI 定位与 SSE 代理
│   │   ├── auth.ts                # JWT 签发与 PBKDF2 密码校验
│   │   ├── ai_engine.ts           # 多模型流式推理、交叉协同与上下文自适应
│   │   ├── collector.ts           # 多源并发检索、配额调度与分档排序引擎
│   │   └── types.ts               # TypeScript 接口与数据结构定义
│   └── wrangler.example.jsonc     # Wrangler 部署配置模板（复制为 wrangler.jsonc 使用）
├── web/                           # 前端单页应用源码（无框架零构建依赖，当前 v5.36）
│   ├── index.html                 # 主工作台入口
│   ├── guide.html                 # 在线交互式产品介绍与 14 页 PPT 新手指南 (/guide.html)
│   ├── app.js                     # 双栏工作台、两级目录、AI 定位、历史与笔记管理
│   ├── pdf_export.js              # 自研零依赖离线 150 DPI A4 高清 PDF 渲染与封装引擎
│   ├── vault.js                   # Local-First 本地文件夹 AES-256-GCM 加密与 ZIP 合并引擎
│   ├── companion_bridge.js        # 网页与桌面扩展 / Android 客户端统一桥接层
│   ├── style.css                  # 响应式双栏、移动底栏抽屉与零抖动分离式吸顶样式
│   └── favicon.ico / *.png        # 新版玻璃纱四叶草图标资源
├── companion-extension/           # Chrome / Edge 浏览器伴侣扩展（Manifest V3 v2.1.4）
│   ├── manifest.json
│   ├── background.js
│   ├── content.js
│   ├── icon{16,32,48,128}.png     # 扩展工具栏与管理页图标
│   └── README.txt
├── android/                       # Android 原生 Kotlin + WebView 客户端工程（v1.0.2）
│   ├── app/src/main/java/com/wecanfind/app/
│   ├── app/src/main/assets/companion/  # chrome_shim.js 与隐藏引擎页
│   ├── app/src/main/res/mipmap-*/ # B2 新版全密度 Adaptive Icon 图标
│   ├── keystore.properties.example
│   └── README.md
├── app/                           # 可选：本地纯 Python FastAPI 单机运行版本
├── requirements.txt               # 本地 Python 版依赖
├── start.bat                      # Windows 本地版一键启动脚本
└── .gitignore                     # 严格排除本地加密库、私有配置、签名密钥与二进制构建产物
```

---

## 隐私与合规声明

- **请勿提交敏感文件**：`.gitignore` 已严格排除 `wrangler.jsonc`、`*.enc.json`、`vault_meta.json`、`lab_notes/`、`logs/`、`saved_threads/`、`search_history/`、`android/keystore.properties`、`android/local.properties`、`android/*.jks`、`*.apk` 等所有个人数据与私密构建配置。
- **零遥测与完全可审计**：前端、Cloudflare Worker、开源伴侣扩展与 Android 客户端均无任何第三方统计埋点或数据回传逻辑，所有外部请求仅发往你自行配置的目标数据源与 AI 接口。
- **合规使用**：请仅使用本人合法账号进行个人知识检索与整理，遵守各目标站点的服务条款与访问频率限制。
