import { existsSync, readFileSync, writeFileSync } from "node:fs";
import chromium from "@sparticuz/chromium-min";
import jsQR from "jsqr";
// @ts-expect-error pngjs lacks bundled .d.ts declarations
import { PNG } from "pngjs";
import puppeteer from "puppeteer-core";
import qrcode from "qrcode-generator";

interface PngImage {
  width: number;
  height: number;
  data: Buffer;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const BROWSER_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

interface TxCacheEntry {
  qrisString?: string;
  paymentUrl?: string;
  giftId?: string;
  expiresAt: number;
}

// Cache in-memory + /tmp agar request berulang tidak meluncurkan Chromium lagi
// dan menyimpan paymentUrl/giftId jika GET /transactions/:id tidak mengembalikannya
const txCache = new Map<string, TxCacheEntry>();
const TX_CACHE_FILE = "/tmp/tako-tx-cache.json";

function loadDiskCache() {
  try {
    if (!existsSync(TX_CACHE_FILE)) return;
    const raw = JSON.parse(readFileSync(TX_CACHE_FILE, "utf8")) as Record<string, TxCacheEntry>;
    const now = Date.now();
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v.expiresAt === "number" && v.expiresAt > now && !txCache.has(k)) {
        txCache.set(k, v);
      }
    }
  } catch {
    // abaikan jika /tmp tidak tersedia atau korup
  }
}

function saveDiskCache() {
  try {
    const now = Date.now();
    const out: Record<string, TxCacheEntry> = {};
    for (const [k, v] of txCache.entries()) {
      if (v.expiresAt > now) {
        out[k] = v;
      } else {
        txCache.delete(k);
      }
    }
    writeFileSync(TX_CACHE_FILE, JSON.stringify(out), "utf8");
  } catch {
    // abaikan jika filesystem read-only
  }
}

export function getCachedTx(key: string): TxCacheEntry | null {
  let entry = txCache.get(key);
  if (!entry) {
    loadDiskCache();
    entry = txCache.get(key);
  }
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    txCache.delete(key);
    return null;
  }
  return entry;
}

export function setCachedTx(
  key: string,
  patch: Partial<Omit<TxCacheEntry, "expiresAt">>,
  ttlMs = 30 * 60 * 1000,
) {
  if (txCache.size > 500) {
    const oldest = txCache.keys().next().value;
    if (oldest) txCache.delete(oldest);
  }
  const prev = txCache.get(key);
  txCache.set(key, {
    ...prev,
    ...patch,
    expiresAt: Date.now() + ttlMs,
  });
  saveDiskCache();
}

const PAYMENT_URL_KEYS = [
  "paymentUrl",
  "payment_url",
  "checkoutUrl",
  "checkout_url",
  "payUrl",
  "pay_url",
  "redirectUrl",
  "redirect_url",
  "url",
];

/** Cari URL pembayaran secara rekursif dari respons API Tako. */
export function findPaymentUrlInAny(value: unknown, depth = 0): string | null {
  if (!value || depth > 6) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPaymentUrlInAny(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  for (const key of PAYMENT_URL_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && /^https?:\/\//i.test(v.trim())) {
      return v.trim();
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") {
      const found = findPaymentUrlInAny(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function crc16Ccitt(str: string): string {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

export function isValidQris(qris: string): boolean {
  if (typeof qris !== "string" || !qris.startsWith("000201") || qris.length < 30) {
    return false;
  }
  let pos = 0;
  let has63 = false;
  while (pos + 4 <= qris.length) {
    const tag = qris.slice(pos, pos + 2);
    const len = Number.parseInt(qris.slice(pos + 2, pos + 4), 10);
    if (!Number.isFinite(len) || len < 0 || pos + 4 + len > qris.length) {
      return false;
    }
    const val = qris.slice(pos + 4, pos + 4 + len);
    pos += 4 + len;
    if (tag === "63" && len === 4 && pos === qris.length) {
      has63 = true;
      return val.toUpperCase() === crc16Ccitt(qris.slice(0, -4));
    }
  }
  return has63;
}

export function findQrisInText(text: string): string | null {
  if (typeof text !== "string" || text.length < 30) return null;
  let start = text.indexOf("000201");
  while (start !== -1) {
    let end = text.indexOf("6304", start + 20);
    while (end !== -1 && end - start < 1000) {
      const cand = text.slice(start, end + 8);
      if (isValidQris(cand)) {
        return cand.slice(0, -4) + cand.slice(-4).toUpperCase();
      }
      end = text.indexOf("6304", end + 1);
    }
    start = text.indexOf("000201", start + 6);
  }
  return null;
}

export function findQrisInAny(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const direct = findQrisInText(raw);
  if (direct) return direct;

  const unescaped = raw
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) =>
      String.fromCharCode(Number.parseInt(h, 16)),
    )
    .replace(/\\\//g, "/");
  if (unescaped !== raw) {
    const q = findQrisInText(unescaped);
    if (q) return q;
  }

  if (/%[0-9A-Fa-f]{2}/.test(raw)) {
    try {
      const q = findQrisInText(decodeURIComponent(raw));
      if (q) return q;
    } catch {
      // abaikan
    }
  }
  return null;
}

function stretchContrast(png: PngImage): Uint8ClampedArray {
  const { width, height, data } = png;
  const lum = new Uint8Array(width * height);
  let min = 255;
  let max = 0;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const l = Math.floor(((data[i] ?? 255) * 299 + (data[i + 1] ?? 255) * 587 + (data[i + 2] ?? 255) * 114) / 1000);
    lum[p] = l;
    if (l < min) min = l;
    if (l > max) max = l;
  }
  const range = Math.max(1, max - min);
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0, p = 0; i < out.length; i += 4, p++) {
    const v = Math.floor((((lum[p] ?? 255) - min) * 255) / range);
    out[i] = v;
    out[i + 1] = v;
    out[i + 2] = v;
    out[i + 3] = 255;
  }
  return out;
}

function resizeSquarePng(png: PngImage, targetSize: number): PngImage {
  const out = new PNG({ width: targetSize, height: targetSize }) as PngImage;
  for (let y = 0; y < targetSize; y++) {
    const sy = Math.floor((y * png.height) / targetSize);
    for (let x = 0; x < targetSize; x++) {
      const sx = Math.floor((x * png.width) / targetSize);
      const srcIdx = (sy * png.width + sx) * 4;
      const dstIdx = (y * targetSize + x) * 4;
      out.data[dstIdx] = png.data[srcIdx] ?? 255;
      out.data[dstIdx + 1] = png.data[srcIdx + 1] ?? 255;
      out.data[dstIdx + 2] = png.data[srcIdx + 2] ?? 255;
      out.data[dstIdx + 3] = png.data[srcIdx + 3] ?? 255;
    }
  }
  return out;
}

function tryDecodePng(png: PngImage): string | null {
  const raw = new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length);
  const c1 = jsQR(raw, png.width, png.height, { inversionAttempts: "attemptBoth" });
  if (c1?.data && isValidQris(c1.data)) return c1.data;

  const stretched = stretchContrast(png);
  const c2 = jsQR(stretched, png.width, png.height, { inversionAttempts: "attemptBoth" });
  if (c2?.data && isValidQris(c2.data)) return c2.data;
  return null;
}

export function decodeQrisFromPng(buf: Buffer): string | null {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  let png: PngImage;
  try {
    png = PNG.sync.read(buf) as PngImage;
  } catch {
    return null;
  }
  const direct = tryDecodePng(png);
  if (direct) return direct;

  if (png.width === png.height && png.width * 2 <= 2400) {
    return tryDecodePng(resizeSquarePng(png, png.width * 2));
  }
  return null;
}

export function generateQrPng(qrisString: string, size = 512): Buffer {
  const qr = qrcode(0, "H");
  qr.addData(qrisString);
  qr.make();
  const count = qr.getModuleCount();
  const margin = 4;
  const totalModules = count + margin * 2;
  const cell = Math.max(2, Math.floor(size / totalModules));
  const imgSize = totalModules * cell;

  const png = new PNG({ width: imgSize, height: imgSize }) as PngImage;
  png.data.fill(255);

  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (!qr.isDark(r, c)) continue;
      const startX = (c + margin) * cell;
      const startY = (r + margin) * cell;
      for (let y = startY; y < startY + cell; y++) {
        for (let x = startX; x < startX + cell; x++) {
          const idx = (y * imgSize + x) * 4;
          png.data[idx] = 0;
          png.data[idx + 1] = 0;
          png.data[idx + 2] = 0;
          png.data[idx + 3] = 255;
        }
      }
    }
  }
  return PNG.sync.write(png) as Buffer;
}

/** Lapis 1: Ambil QRIS lewat HTTP biasa (0 browser, hemat CPU & RAM Vercel Hobby). */
async function extractQrisFast(paymentUrl: string): Promise<string | null> {
  try {
    const res = await fetch(paymentUrl, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,image/png,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "id-ID,id;q=0.9,en;q=0.8",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const fromPng = decodeQrisFromPng(buf);
    if (fromPng) return fromPng;

    const text = buf.toString("utf8");
    const fromText = findQrisInAny(text);
    if (fromText) return fromText;

    for (const m of text.matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]{200,})/g)) {
      const decoded = decodeQrisFromPng(Buffer.from(m[1] ?? "", "base64"));
      if (decoded) return decoded;
    }

    // Cek tag <img src="https://..."> jika mengarah langsung ke PNG QRIS
    const imgUrls = new Set<string>();
    for (const m of text.matchAll(/<img[^>]+?(?:src|data-src)=["']([^"']+)["']/gi)) {
      const rawUrl = (m[1] ?? "").replace(/&amp;/gi, "&");
      if (!rawUrl || rawUrl.startsWith("data:")) continue;
      try {
        imgUrls.add(new URL(rawUrl, res.url || paymentUrl).href);
      } catch {
        // abaikan
      }
    }
    for (const imgUrl of [...imgUrls].slice(0, 5)) {
      try {
        const imgRes = await fetch(imgUrl, {
          headers: { "User-Agent": BROWSER_UA, Referer: res.url || paymentUrl },
          signal: AbortSignal.timeout(2500),
        });
        if (!imgRes.ok) continue;
        const decoded = decodeQrisFromPng(Buffer.from(await imgRes.arrayBuffer()));
        if (decoded) return decoded;
      } catch {
        // abaikan
      }
    }
  } catch {
    // lanjut ke Chromium ringan
  }
  return null;
}

async function resolveBrowserLaunchConfig(packUrl: string) {
  const localCandidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROMIUM_PATH,
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ];
  const localExec = localCandidates.find((p): p is string => Boolean(p && existsSync(p)));
  if (localExec) {
    return {
      executablePath: localExec,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-zygote",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--mute-audio",
      ],
    };
  }

  chromium.setGraphicsMode = false;
  const executablePath = await chromium.executablePath(packUrl);
  return {
    executablePath,
    args: [
      ...chromium.args,
      "--single-process",
      "--no-zygote",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--mute-audio",
    ],
  };
}

/**
 * Lapis 2: Fallback Chromium headless hemat CPU/RAM untuk Vercel Hobby Tier.
 * Menangkap QRIS dari network response, <img>, <canvas>, maupun screenshot elemen QR.
 */
async function extractQrisWithChromium(
  paymentUrl: string,
  opts: { timeoutMs: number; packUrl: string },
): Promise<string | null> {
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
  try {
    const launchCfg = await resolveBrowserLaunchConfig(opts.packUrl);
    browser = await puppeteer.launch({
      executablePath: launchCfg.executablePath,
      headless: true,
      args: launchCfg.args,
      defaultViewport: { width: 420, height: 760, deviceScaleFactor: 2 },
    });

    const page = await browser.newPage();
    await page.setUserAgent(BROWSER_UA);
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const rt = req.resourceType();
      if (rt === "font" || rt === "media") {
        void req.abort();
      } else {
        void req.continue();
      }
    });

    let foundQris: string | null = null;
    page.on("response", async (res) => {
      if (foundQris) return;
      try {
        const ct = res.headers()["content-type"] ?? "";
        if (ct.includes("image/png")) {
          const decoded = decodeQrisFromPng(await res.buffer());
          if (decoded) foundQris = decoded;
          return;
        }
        if (ct.includes("json") || ct.includes("text")) {
          const q = findQrisInAny(await res.text());
          if (q) foundQris = q;
        }
      } catch {
        // abaikan
      }
    });

    await page.goto(paymentUrl, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(opts.timeoutMs, 6000),
    });

    const deadline = Date.now() + Math.max(2500, opts.timeoutMs - 2000);
    while (!foundQris && Date.now() < deadline) {
      const domData = await page.evaluate(() => {
        const text = document.body?.innerText ?? "";
        const imgs = Array.from(document.querySelectorAll("img"))
          .map((img) => img.src)
          .filter(Boolean);
        const canvases = Array.from(document.querySelectorAll("canvas"))
          .filter((c) => c.width >= 100 && c.height >= 100)
          .map((c) => {
            try {
              return c.toDataURL("image/png");
            } catch {
              return "";
            }
          })
          .filter(Boolean);
        return { text, imgs, canvases };
      });

      const fromText = findQrisInAny(domData.text);
      if (fromText) {
        foundQris = fromText;
        break;
      }

      for (const dataUrl of [...domData.imgs, ...domData.canvases]) {
        if (!dataUrl.startsWith("data:image/png;base64,")) continue;
        const b64 = dataUrl.split(",")[1];
        if (!b64) continue;
        const decoded = decodeQrisFromPng(Buffer.from(b64, "base64"));
        if (decoded) {
          foundQris = decoded;
          break;
        }
      }
      if (foundQris) break;

      // Fallback screenshot elemen QR (<img>/<svg>/<canvas>) atau viewport agar aman untuk SVG/external img
      const qrElements = await page.$$("canvas, svg, img");
      for (const el of qrElements.slice(0, 6)) {
        try {
          const box = await el.boundingBox();
          if (!box || box.width < 100 || box.height < 100) continue;
          const shot = Buffer.from(await el.screenshot({ type: "png" }));
          const decoded = decodeQrisFromPng(shot);
          if (decoded) {
            foundQris = decoded;
            break;
          }
        } catch {
          // abaikan elemen yang belum siap
        }
      }
      if (foundQris) break;

      await new Promise((r) => setTimeout(r, 400));
    }

    if (!foundQris) {
      try {
        const fullShot = Buffer.from(await page.screenshot({ type: "png" }));
        foundQris = decodeQrisFromPng(fullShot);
      } catch {
        // abaikan
      }
    }

    return foundQris;
  } catch {
    return null;
  } finally {
    await browser?.close().catch(() => {});
  }
}

export async function extractTakoQrisString(
  paymentUrl: string,
  opts: { cacheKey?: string; timeoutMs: number; packUrl: string },
): Promise<string | null> {
  if (opts.cacheKey) {
    const cached = getCachedTx(opts.cacheKey);
    if (cached?.qrisString) return cached.qrisString;
  }

  const fast = await extractQrisFast(paymentUrl);
  if (fast) {
    if (opts.cacheKey) setCachedTx(opts.cacheKey, { qrisString: fast, paymentUrl });
    return fast;
  }

  const fromBrowser = await extractQrisWithChromium(paymentUrl, opts);
  if (fromBrowser && opts.cacheKey) {
    setCachedTx(opts.cacheKey, { qrisString: fromBrowser, paymentUrl });
  }
  return fromBrowser;
}
