import { existsSync } from "node:fs";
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

// Cache in-memory agar request berulang tidak meluncurkan Chromium lagi
const qrisCache = new Map<string, { qrisString: string; expiresAt: number }>();

function getCachedQris(key: string): string | null {
  const entry = qrisCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    qrisCache.delete(key);
    return null;
  }
  return entry.qrisString;
}

function setCachedQris(key: string, qrisString: string, ttlMs = 15 * 60 * 1000) {
  if (qrisCache.size > 500) {
    const oldest = qrisCache.keys().next().value;
    if (oldest) qrisCache.delete(oldest);
  }
  qrisCache.set(key, { qrisString, expiresAt: Date.now() + ttlMs });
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
  let found = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  if (!found && png.width === png.height && png.width * 2 <= 2400) {
    const scaled = resizeSquarePng(png, png.width * 2);
    found = jsQR(new Uint8ClampedArray(scaled.data), scaled.width, scaled.height);
  }
  if (!found?.data) return null;
  return isValidQris(found.data) ? found.data : null;
}

/** Generate buffer PNG QRIS bersih dari qrisString (tanpa browser). */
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

  // Vercel Hobby / Serverless Linux: gunakan @sparticuz/chromium-min (ukuran bundle kecil)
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
 * Memblokir CSS/font/media, viewport kecil 360x520, dan timeout ketat agar selesai <10s.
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
      defaultViewport: { width: 360, height: 520, deviceScaleFactor: 1 },
    });

    const page = await browser.newPage();
    await page.setUserAgent(BROWSER_UA);
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const rt = req.resourceType();
      if (rt === "font" || rt === "media" || rt === "stylesheet") {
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
        // abaikan response yang tidak terbaca
      }
    });

    await page.goto(paymentUrl, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(opts.timeoutMs, 6000),
    });

    const deadline = Date.now() + Math.max(2000, opts.timeoutMs - 2500);
    while (!foundQris && Date.now() < deadline) {
      const domData = await page.evaluate(() => {
        const text = document.body?.innerText ?? "";
        const imgs = Array.from(document.querySelectorAll("img"))
          .map((img) => img.src)
          .filter((src) => src.startsWith("data:image/png;base64,"));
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
        const b64 = dataUrl.split(",")[1];
        if (!b64) continue;
        const decoded = decodeQrisFromPng(Buffer.from(b64, "base64"));
        if (decoded) {
          foundQris = decoded;
          break;
        }
      }
      if (foundQris) break;
      await new Promise((r) => setTimeout(r, 300));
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
    const cached = getCachedQris(opts.cacheKey);
    if (cached) return cached;
  }

  const fast = await extractQrisFast(paymentUrl);
  if (fast) {
    if (opts.cacheKey) setCachedQris(opts.cacheKey, fast);
    return fast;
  }

  const fromBrowser = await extractQrisWithChromium(paymentUrl, opts);
  if (fromBrowser && opts.cacheKey) {
    setCachedQris(opts.cacheKey, fromBrowser);
  }
  return fromBrowser;
}
