<div align="center">

# we-can-find

**Local-First 多源信息并发检索与 AI 深度综合工作台**

*添加任何来源，搜索任何信息。只要你添加了来源，就可以尽情检索你来源里面需要的信息。*

[![Live Demo](https://img.shields.io/badge/在线使用-we--can--find.gaomuxipian.com-111827?style=flat-square&logo=cloudflare&logoColor=white)](https://we-can-find.gaomuxipian.com)
![Version](https://img.shields.io/badge/version-v1.0.0-0f172a?style=flat-square)
![Architecture](https://img.shields.io/badge/architecture-Local--First%20%2B%20AES--256--GCM-10b981?style=flat-square)
![Runtime](https://img.shields.io/badge/edge-Cloudflare%20Workers%20%2B%20D1-f38020?style=flat-square)
![Companion](https://img.shields.io/badge/extension-Manifest%20V3%20v2.1.3-3b82f6?style=flat-square)
![Local](https://img.shields.io/badge/local-Python%20FastAPI-3776ab?style=flat-square)

**立即在线访问：[https://we-can-find.gaomuxipian.com](https://we-can-find.gaomuxipian.com)**

</div>

---

## 在线直接使用（零部署开箱即用）

无需自己搭建服务器，打开在线版即可直接注册个人账号使用：

- **在线地址**：[https://we-can-find.gaomuxipian.com](https://we-can-find.gaomuxipian.com)
- **数据完全归属个人（Local-First）**：即使使用在线托管版本，服务端也**仅存储**你的账号名与密码哈希；你的 AI API Key、站点登录态（Cookie）、检索历史、已存原帖与个人笔记均经 `AES-256-GCM` 加密后**直接保存在你自己电脑的本地文件夹中**，零云端密钥持久化、绝不与他人共用数据。
- **在线版伴侣扩展安装**：登录在线版后，进入顶部「**数据源**」页点击「**下载伴侣扩展 (.zip)**」，解压并在 Chrome / Edge 的 `chrome://extensions/` 中加载已解压扩展即可（该下载包已自动绑定在线域名，支持一键登录任意来源与后台静默助采）。
- **推荐使用浏览器**：桌面端 Chrome / Edge（支持 File System Access API 本地加密文件夹读写）。

> 如需完全自主托管到你自己的 Cloudflare 账号或本地电脑，请参见下方 [快速部署指南](#快速部署指南)。

---

## 核心特性

- **通用多源与视频平台并发检索**
  - 内置并深度适配 **知乎、小红书、哔哩哔哩、YouTube、Reddit、小木虫、NotebookLM**，支持用户自由添加任意自定义论坛、技术社区、文档站点与视频平台。
  - 智能问题改写与多查询均衡配额调度：自动生成多组中英文检索词，并发抓取正文、视频简介、字幕与高赞热评；采用严格 URL 去重与分档相关性排序，确保每个来源稳定填满设定配额。
- **Local-First 零云端密钥安全架构**
  - 服务端（Cloudflare D1）**仅保存**用户名与加盐 PBKDF2 密码哈希，**永不持久化**用户的 AI API Key、站点 Cookie、检索历史或个人笔记。
  - 浏览器端通过 File System Access API 将所有敏感配置与知识库加密存档至用户本机目录（`AES-256-GCM` + 二次密码解锁），多账号数据严格隔离，真正做到「代码可自托管、数据全归个人」。
- **多模型协同与超长上下文流式推演**
  - 支持任意 OpenAI 兼容协议、Anthropic、Gemini 等模型接口，支持单模型推演与多模型交叉核验（自动交叉比对分歧点并综合收敛）。
  - 动态上下文窗口自适应（最高支持 140K 字符历史上下文）、原生多轮 `user`/`assistant` 对话历史构建与三级超限静默降级重试；针对 Cloudflare Workers 免费额度优化 SSE 微批流式传输、防假死看门狗与一键无损续写。
- **全生命周期知识沉淀与三模式追问**
  - **历史记录管理抽屉**：全文检索、星标置顶、重命名、智能去重、批量导出（Markdown）与一键清理。
  - **已存原帖库 & 我的笔记**：支持原帖摘录、多模态附件（截图/PDF/表格/视频）与三模式追问——笔记内原地追问、回工作台联动检索并同步回写、以及跨多篇笔记联合综合分析。
- **透明开源浏览器伴侣扩展（MV3 `v2.1.3`）**
  - 仅 3 个可读明文文件（`manifest.json` / `content.js` / `background.js`），无任何混淆与远程上报。
  - 一键采集任意已登录站点的个人登录态并本地加密存储；检索时通过严格最小化的后台窗口静默助采需登录或 JS 渲染页面，抓完即关，不打扰主浏览窗口。

---

## 系统架构

```mermaid
flowchart LR
    subgraph Local["用户本机 (Local-First)"]
        UI["Web 工作台 UI<br/>(Markdown / KaTeX / 多模态)"]
        Vault["本地加密文件夹<br/>(AES-256-GCM)<br/>API Keys · Cookies · 笔记 · 历史"]
        Ext["浏览器伴侣扩展 (MV3)<br/>一键登录同步 · 最小化静默助采"]
    end

    subgraph Edge["自托管后端 (Cloudflare Workers / Local FastAPI)"]
        Worker["API 网关 & 检索编排器<br/>多源抓取 · 相关性排序 · SSE 流式代理"]
        D1[("Cloudflare D1<br/>仅存账号与密码哈希")]
    end

    subgraph External["外部数据源 & AI 服务"]
        Sites["知乎 / 小红书 / B站 / YouTube<br/>Reddit / 任意自定义网站"]
        LLM["用户自备 AI 模型<br/>(OpenAI 兼容 / Gemini / Claude)"]
    end

    UI <--> Vault
    UI <--> Ext
    Ext <--> Sites
    UI <--> Worker
    Worker <--> D1
    Worker <--> Sites
    Worker <--> LLM
```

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
│   │   ├── index.ts               # Worker 主入口、路由分发与 SSE 代理
│   │   ├── auth.ts                # JWT 签发与 PBKDF2 密码校验（兼容透明迁移）
│   │   ├── ai_engine.ts           # 多模型流式推理、交叉协同与上下文管理
│   │   ├── collector.ts           # 多源并发检索、配额调度与分档排序引擎
│   │   └── types.ts               # TypeScript 接口与数据结构定义
│   ├── wrangler.example.jsonc     # Wrangler 部署配置模板（复制为 wrangler.jsonc 使用）
│   ├── package.json
│   └── tsconfig.json
├── web/                           # 前端单页应用源码（无框架零构建依赖）
│   ├── index.html
│   ├── app.js                     # 工作台交互、流式渲染、历史与笔记管理
│   ├── vault.js                   # Local-First 本地文件夹 AES-256-GCM 加密存档引擎
│   ├── companion_bridge.js        # 网页与浏览器伴侣扩展通信桥接
│   └── style.css
├── companion-extension/           # Chrome / Edge 浏览器伴侣扩展（Manifest V3）
│   ├── manifest.json
│   ├── background.js
│   ├── content.js
│   └── README.txt
├── app/                           # 可选：本地纯 Python FastAPI 运行版本
│   ├── main.py
│   ├── ai_engine.py
│   ├── collector.py
│   ├── auth.py
│   ├── database.py
│   └── mcp_bridge.py
├── requirements.txt               # 本地 Python 版依赖
├── start.bat                      # Windows 本地版一键启动脚本
└── .gitignore                     # 严格排除本地加密库、私有配置与密钥文件
```

---

## 快速部署指南

> 本仓库仅包含纯净可部署源码，**不包含任何个人密钥、Cookie、数据库 ID 或私有域名**。克隆后填入你自己的 Cloudflare 资源与 AI Key 即可独立运行。

### 方式一：部署到 Cloudflare Workers + D1（推荐）

#### 前置要求
- Node.js `>= 18`
- 一个免费的 [Cloudflare 账号](https://dash.cloudflare.com/) 与 `wrangler` CLI

#### 1. 克隆仓库并安装 Wrangler
```bash
git clone https://github.com/ZNaiGaomu/we-can-find.git
cd we-can-find/cf-search-all
npm install -D wrangler
npx wrangler login
```

#### 2. 创建 D1 数据库并初始化表结构
```bash
npx wrangler d1 create we-can-find-auth-db
```
复制命令输出的 `database_id`（UUID）。随后复制配置模板并填入你的 `database_id`：

```bash
cp wrangler.example.jsonc wrangler.jsonc
# 编辑 wrangler.jsonc，将 <YOUR_CLOUDFLARE_D1_DATABASE_ID> 替换为上一步获得的 UUID
# 如需绑定自有域名，取消文件中 routes 字段的注释并填入你的域名
```

执行远程与本地数据库迁移：
```bash
npx wrangler d1 migrations apply we-can-find-auth-db --remote
```

#### 3. 设置 JWT 签名密钥
生成一个高强度随机字符串并写入 Cloudflare Worker Secret（切勿明文写入配置文件）：
```bash
npx wrangler secret put JWT_SECRET
```

#### 4. 同步前端资源、打包伴侣扩展并一键上线
```bash
npm run deploy
```

> **自动域名注入机制**：`npm run sync-assets` 在打包 `public/we-can-find-companion.zip` 时，会自动读取你本地 `wrangler.jsonc` 中的 `routes` 自定义域名并注入扩展包（不污染 Git 源码）。上线后直接在页面「数据源 → 下载伴侣扩展」即可获取已绑定你专属域名的扩展包。

---

### 方式二：本地 Python FastAPI 单机运行

适合无 Cloudflare 账号、希望完全在局域网/本机运行或使用本地 NotebookLM 桥接的场景。

```bash
git clone https://github.com/ZNaiGaomu/we-can-find.git
cd we-can-find

# 创建虚拟环境并安装依赖
python -m venv .venv
# Windows: .venv\Scripts\activate  |  macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt

# 启动本地服务（默认 http://127.0.0.1:8000）
python -B -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```
Windows 用户也可直接双击根目录下的 [`start.bat`](start.bat) 一键启动并打开浏览器。

---

## 安装浏览器伴侣扩展

1. 从本仓库 [Releases](../../releases) 下载 `we-can-find-companion-v2.1.3.zip`（若绑定了自定义域名，推荐直接在你部署后的网页「数据源」页下载自动适配你域名的扩展包）。
2. 将压缩包解压到任意固定目录。
3. 打开 `chrome://extensions/` 或 `edge://extensions/`，开启右上角 **开发者模式**。
4. 点击 **加载已解压的扩展程序**，选择解压后的文件夹即可。
5. 回到 `we-can-find` 网页刷新页面，顶栏/数据源页提示「浏览器伴侣扩展已连接」即配置完成。

---

## 首次使用配置

1. 打开部署后的网址，注册你的个人账号并设置 **二次加密密码**（仅在浏览器端用于派生 `AES-256-GCM` 密钥，切勿遗忘）。
2. 选择本机任意空文件夹作为你的 **本地加密存档目录（LocalVault）**。
3. 点击右上角 **模型配置**，填入你自己的 AI 接口地址、模型名与 API Key（支持同时配置多个模型开启协同核验）。
4. 在 **数据源** 页面按需开启或新增自定义网站，点击「去原站登录 → 我已登录·保存」完成个人登录态同步，即可开始检索！

---

## 隐私与安全声明

- **请勿提交敏感文件**：`.gitignore` 已默认忽略 `wrangler.jsonc`、`*.enc.json`、`vault_meta.json`、`lab_notes/`、`logs/`、`saved_threads/`、`search_history/`、`data/`、`.env`、`.dev.vars` 等所有本地状态与私有配置文件。
- **零遥测与可审计**：本项目前端、Worker 后端与浏览器伴侣扩展均无任何第三方统计代码或数据回传逻辑，所有外部请求均直接发往用户配置的目标数据源或 AI 接口。
- **合规使用**：请仅使用本人合法账号进行个人知识检索与整理，遵守各目标站点的服务条款与访问频率限制。
