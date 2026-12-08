import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

let envLoaded = false;

/** Muat .env lokal saat dijalankan di luar Vercel (tanpa dependensi dotenv). */
function loadLocalEnv() {
  if (envLoaded || process.env.VERCEL) return;
  envLoaded = true;
  const candidates = [
    path.join(process.cwd(), ".env"),
    path.resolve(process.cwd(), "..", ".env"),
  ];
  const file = candidates.find((f) => existsSync(f));
  if (!file) return;

  const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.replace(/^export\s+/, "").match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2] ?? "";
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.indexOf(quote, 1) > 0) {
      value = value.slice(1, value.indexOf(quote, 1));
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    if (process.env[m[1]] === undefined) {
      process.env[m[1]] = value;
    }
  }
}

export interface TakoConfig {
  takoBaseUrl: string;
  takoApiKey: string;
  takoUsername: string;
  callbackSecret: string;
  appApiKey: string;
  defaultName: string;
  defaultEmail: string;
  publicUrl: string;
  forwardWebhookUrl: string;
  userAgent: string;
  qrSize: number;
  chromiumTimeoutMs: number;
  chromiumPackUrl: string;
}

export function getConfig(): TakoConfig {
  loadLocalEnv();
  return {
    takoBaseUrl: "https://tako.id",
    takoApiKey: (process.env.TAKO_API_KEY ?? "").trim(),
    takoUsername: (process.env.TAKO_USERNAME ?? "").trim(),
    callbackSecret: (process.env.TAKO_CALLBACK_SECRET ?? "").trim(),
    appApiKey: (process.env.APP_API_KEY ?? "").trim(),
    defaultName: (process.env.DEFAULT_NAME ?? "Pelanggan").trim(),
    defaultEmail: (process.env.DEFAULT_EMAIL ?? "pelanggan@contoh.id").trim(),
    publicUrl: (process.env.PUBLIC_URL ?? "").trim().replace(/\/$/, ""),
    forwardWebhookUrl: (process.env.FORWARD_WEBHOOK_URL ?? "").trim(),
    userAgent: (process.env.TAKO_USER_AGENT ?? "tako-api/1.0").trim(),
    qrSize: Math.min(1024, Math.max(256, Number(process.env.QR_SIZE) || 512)),
    chromiumTimeoutMs: Math.min(9000, Math.max(3000, Number(process.env.CHROMIUM_TIMEOUT_MS) || 7000)),
    chromiumPackUrl: (
      process.env.CHROMIUM_PACK_URL ??
      "https://github.com/Sparticuz/chromium/releases/download/v131.0.1/chromium-v131.0.1-pack.tar"
    ).trim(),
  };
}

export class TakoError extends Error {
  httpStatus: number;
  body: unknown;

  constructor(message: string, httpStatus: number, body: unknown) {
    super(message);
    this.name = "TakoError";
    this.httpStatus = httpStatus;
    this.body = body;
  }
}

export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function verifyTakoSignature(
  rawBody: string,
  parsedBody: unknown,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!secret) return true;
  if (!signature) return false;

  const candidates = [rawBody];
  if (parsedBody !== undefined) {
    try {
      candidates.push(JSON.stringify(parsedBody));
    } catch {
      // abaikan
    }
  }

  return candidates.some((payload) => {
    if (typeof payload !== "string" || !payload) return false;
    const computed = crypto.createHmac("sha256", secret).update(payload).digest("hex");
    return safeEqual(computed, signature);
  });
}

async function takoRequest(
  cfg: TakoConfig,
  method: "GET" | "POST",
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  if (!cfg.takoApiKey) {
    throw new TakoError("TAKO_API_KEY belum dikonfigurasi.", 500, null);
  }
  let res: Response;
  try {
    res = await fetch(cfg.takoBaseUrl + urlPath, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.takoApiKey}`,
        "User-Agent": cfg.userAgent,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw new TakoError(
      `Gagal terhubung ke tako.id: ${err instanceof Error ? err.message : String(err)}`,
      0,
      null,
    );
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, json };
}

function failWith(r: { status: number; json: Record<string, unknown> | null }, action: string): TakoError {
  const hints: Record<number, string> = {
    401: "API key salah atau tidak dikirim.",
    403: "Tidak punya akses, atau IP server belum diizinkan di pengaturan API key.",
    404: "Data tidak ditemukan (cek username atau ID).",
    429: "Terlalu banyak request ke Tako. Coba lagi nanti.",
  };
  const hint = hints[r.status] ? ` ${hints[r.status]}` : "";
  return new TakoError(`${action} gagal (HTTP ${r.status}).${hint}`, r.status, r.json);
}

export async function createGift(
  cfg: TakoConfig,
  input: { name: string; email: string; amount: number; paymentMethod: string; message?: string },
) {
  if (!cfg.takoUsername) throw new TakoError("TAKO_USERNAME belum dikonfigurasi.", 500, null);
  const r = await takoRequest(cfg, "POST", `/api/v1/gift/${encodeURIComponent(cfg.takoUsername)}`, input);
  const result = r.json?.result as Record<string, unknown> | undefined;
  if (r.status !== 206 || !result?.success) throw failWith(r, "Membuat hadiah");
  return result as {
    success: boolean;
    giftId: string;
    transactionId: string;
    paymentUrl: string;
  };
}

export async function createTopup(
  cfg: TakoConfig,
  input: { paymentMethod: string; amount?: number; productId?: string; discountCode?: string },
) {
  if (!cfg.takoUsername) throw new TakoError("TAKO_USERNAME belum dikonfigurasi.", 500, null);
  const r = await takoRequest(cfg, "POST", `/api/v1/topup/${encodeURIComponent(cfg.takoUsername)}`, input);
  const result = r.json?.result as Record<string, unknown> | undefined;
  if (r.status !== 201 || !result?.success) throw failWith(r, "Membuat top up");
  return result as {
    success: boolean;
    transactionId: string;
    paymentUrl: string;
    transaction?: Record<string, unknown>;
  };
}

export async function getTransaction(cfg: TakoConfig, transactionId: string) {
  const r = await takoRequest(cfg, "GET", `/api/v1/transactions/${encodeURIComponent(transactionId)}`);
  if (r.status !== 200 || !r.json?.result) throw failWith(r, "Mengambil status transaksi");
  return r.json.result as {
    id: string;
    status: string;
    amount: number;
    price?: number;
    paymentMethod?: string;
    paymentUrl?: string;
    createdAt?: string;
  };
}

export async function getGift(cfg: TakoConfig, giftId: string) {
  const r = await takoRequest(cfg, "GET", `/api/v1/gift/${encodeURIComponent(giftId)}`);
  if (r.status !== 200 || !r.json?.result) throw failWith(r, "Mengambil status hadiah");
  return r.json.result as Record<string, unknown>;
}
