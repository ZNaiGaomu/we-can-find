// Zero-dependency asset sync & companion extension ZIP builder for Cloudflare Workers Static Assets
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CF_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(CF_ROOT, "..");
const WEB_DIR = path.join(REPO_ROOT, "web");
const COMPANION_DIR = path.join(REPO_ROOT, "companion-extension");
const PUBLIC_DIR = path.join(CF_ROOT, "public");
const STATIC_DIR = path.join(PUBLIC_DIR, "static");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function cleanDir(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.mkdirSync(dir, { recursive: true });
}

// Minimal CRC32 + standard ZIP writer (DEFLATE) with zero npm dependencies
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHdr.writeUInt16LE(8, 8); // DEFLATE
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(8, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(compBuf.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// Parse optional CLI flags:
//   --generic          Build companion ZIP without injecting custom domains from local wrangler.jsonc
//   --out-zip <path>   Write only the companion ZIP to a custom path (does not modify public/)
const argv = process.argv.slice(2);
const isGenericZip = argv.includes("--generic");
const outZipIdx = argv.indexOf("--out-zip");
const customOutZipPath = outZipIdx >= 0 && argv[outZipIdx + 1] ? path.resolve(argv[outZipIdx + 1]) : null;

function readCustomDomainsFromWrangler() {
  if (isGenericZip) return [];
  const wranglerPath = path.join(CF_ROOT, "wrangler.jsonc");
  if (!fs.existsSync(wranglerPath)) return [];
  try {
    const raw = fs.readFileSync(wranglerPath, "utf8");
    // Strip // and /* */ comments while preserving string literals
    const stripped = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (m) =>
      m.startsWith('"') ? m : ""
    );
    const cfg = JSON.parse(stripped);
    const domains = [];
    for (const r of cfg.routes || []) {
      const pat = typeof r === "string" ? r : r && r.pattern;
      if (!pat) continue;
      const host = String(pat)
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .trim();
      if (host && !host.includes("*")) {
        domains.push(host);
      }
    }
    return [...new Set(domains)];
  } catch (err) {
    console.warn(`[sync_assets] Could not parse wrangler.jsonc routes: ${err.message}`);
    return [];
  }
}

function buildCompanionEntries(customDomains) {
  const compEntries = [];
  for (const fname of fs.readdirSync(COMPANION_DIR).sort()) {
    const src = path.join(COMPANION_DIR, fname);
    if (!fs.statSync(src).isFile()) continue;
    let data = fs.readFileSync(src);

    if (customDomains.length > 0 && fname === "manifest.json") {
      const mf = JSON.parse(data.toString("utf8"));
      if (Array.isArray(mf.content_scripts) && mf.content_scripts[0] && Array.isArray(mf.content_scripts[0].matches)) {
        for (const host of customDomains) {
          const matchPat = `https://${host}/*`;
          if (!mf.content_scripts[0].matches.includes(matchPat)) {
            mf.content_scripts[0].matches.push(matchPat);
          }
        }
      }
      data = Buffer.from(JSON.stringify(mf, null, 2) + "\n", "utf8");
    } else if (customDomains.length > 0 && fname === "background.js") {
      const origins = customDomains.map((h) => `https://${h}`);
      const text = data
        .toString("utf8")
        .replace(/const EXTRA_ALLOWED_ORIGINS = \[\];/, `const EXTRA_ALLOWED_ORIGINS = ${JSON.stringify(origins)};`);
      data = Buffer.from(text, "utf8");
    }

    compEntries.push({ name: fname, data });
  }
  return compEntries;
}

const customDomains = readCustomDomainsFromWrangler();

if (customOutZipPath) {
  ensureDir(path.dirname(customOutZipPath));
  const compEntries = buildCompanionEntries(customDomains);
  const zipBuf = buildZipBuffer(compEntries);
  fs.writeFileSync(customOutZipPath, zipBuf);
  console.log(
    `[sync_assets] Built standalone companion ZIP (${compEntries.length} files, ${zipBuf.length} bytes, customDomains=${customDomains.length}) -> ${customOutZipPath}`
  );
  process.exit(0);
}

cleanDir(PUBLIC_DIR);
ensureDir(STATIC_DIR);

// 0. Auto-sync LATEST_COMPANION_VERSION in web/app.js directly from companion-extension/manifest.json so it never drifts!
const manifestPath = path.join(COMPANION_DIR, "manifest.json");
const appJsPath = path.join(WEB_DIR, "app.js");
const indexHtmlPath = path.join(WEB_DIR, "index.html");
const workerIndexPath = path.join(CF_ROOT, "src", "index.ts");
if (fs.existsSync(manifestPath) && fs.existsSync(appJsPath)) {
  const mf = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (mf && mf.version) {
    const origApp = fs.readFileSync(appJsPath, "utf8");
    const syncedApp = origApp.replace(
      /const LATEST_COMPANION_VERSION = "[^"]+";/,
      `const LATEST_COMPANION_VERSION = "${mf.version}";`
    );
    if (syncedApp !== origApp) {
      fs.writeFileSync(appJsPath, syncedApp, "utf8");
      console.log(`[sync_assets] Auto-synced LATEST_COMPANION_VERSION -> ${mf.version}`);
    }
  }
}

// 0.5. Single source of truth for WEB_APP_VERSION from web/index.html <meta name="wcf-web-version">
let webAppVersion = "";
if (fs.existsSync(indexHtmlPath)) {
  const indexHtml = fs.readFileSync(indexHtmlPath, "utf8");
  const metaMatch = indexHtml.match(/<meta\s+name="wcf-web-version"\s+content="([^"]+)"\s*\/?>/i);
  if (metaMatch && metaMatch[1]) {
    webAppVersion = metaMatch[1].trim();
    const assetVersions = [...indexHtml.matchAll(/\?v=([0-9]+(?:\.[0-9]+)+)/g)].map((m) => m[1]);
    const mismatched = assetVersions.filter((v) => v !== webAppVersion);
    if (mismatched.length > 0) {
      throw new Error(
        `[sync_assets] Version mismatch in web/index.html: meta=${webAppVersion}, assets=${assetVersions.join(",")}`
      );
    }
    if (fs.existsSync(workerIndexPath)) {
      const origWorker = fs.readFileSync(workerIndexPath, "utf8");
      const syncedWorker = origWorker.replace(
        /const WEB_APP_VERSION = "[^"]+";/,
        `const WEB_APP_VERSION = "${webAppVersion}";`
      );
      if (syncedWorker !== origWorker) {
        fs.writeFileSync(workerIndexPath, syncedWorker, "utf8");
        console.log(`[sync_assets] Auto-synced Worker WEB_APP_VERSION -> ${webAppVersion}`);
      }
    }
    if (fs.existsSync(appJsPath)) {
      const origApp = fs.readFileSync(appJsPath, "utf8");
      const syncedApp = origApp.replace(
        /const FALLBACK_WEB_APP_VERSION = "[^"]+";/,
        `const FALLBACK_WEB_APP_VERSION = "${webAppVersion}";`
      );
      if (syncedApp !== origApp) {
        fs.writeFileSync(appJsPath, syncedApp, "utf8");
        console.log(`[sync_assets] Auto-synced web/app.js FALLBACK_WEB_APP_VERSION -> ${webAppVersion}`);
      }
    }
  }
}

// 1. Copy web/ files into public/static/ and public/index.html
const webFiles = fs.readdirSync(WEB_DIR);
for (const fname of webFiles) {
  const src = path.join(WEB_DIR, fname);
  if (!fs.statSync(src).isFile()) continue;
  fs.copyFileSync(src, path.join(STATIC_DIR, fname));
  if (fname === "index.html" || fname === "guide.html" || fname === "favicon.ico" || fname === "apple-touch-icon.png") {
    fs.copyFileSync(src, path.join(PUBLIC_DIR, fname));
  }
}

// 1.5. Emit Cloudflare Workers Static Assets _headers (strict no-store on entry HTML so mobile WebViews never stall on stale index.html)
const headersContent = [
  "/",
  "  Cache-Control: no-cache, no-store, must-revalidate",
  "  Pragma: no-cache",
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: strict-origin-when-cross-origin",
  "  X-Frame-Options: DENY",
  "",
  "/index.html",
  "  Cache-Control: no-cache, no-store, must-revalidate",
  "  Pragma: no-cache",
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: strict-origin-when-cross-origin",
  "  X-Frame-Options: DENY",
  "",
  "/version.json",
  "  Cache-Control: no-cache, no-store, must-revalidate",
  "  Pragma: no-cache",
  "",
].join("\n");
fs.writeFileSync(path.join(PUBLIC_DIR, "_headers"), headersContent, "utf8");
if (webAppVersion) {
  fs.writeFileSync(
    path.join(PUBLIC_DIR, "version.json"),
    JSON.stringify({ web_version: webAppVersion }) + "\n",
    "utf8"
  );
}

// 2. Pack companion-extension/* cleanly at zip root into public/we-can-find-companion.zip
const compEntries = buildCompanionEntries(customDomains);
const zipBuf = buildZipBuffer(compEntries);
fs.writeFileSync(path.join(PUBLIC_DIR, "we-can-find-companion.zip"), zipBuf);

console.log(
  `[sync_assets] Synced ${webFiles.length} web files + packed ${compEntries.length} companion files (${zipBuf.length} bytes, customDomains=${customDomains.length})`
);
