import express, { type NextFunction, type Request, type Response } from "express";
import {
  extractTakoQrisString,
  generateQrPng,
} from "../lib/qris.js";
import {
  createGift,
  createTopup,
  getConfig,
  getGift,
  getTransaction,
  safeEqual,
  TakoError,
  verifyTakoSignature,
} from "../lib/tako.js";

type RawRequest = Request & { rawBody?: string };

const PAYMENT_METHODS = ["qris", "gopay", "dana", "paypal"] as const;

const app = express();
app.disable("x-powered-by");
app.use(
  express.json({
    limit: "100kb",
    verify: (req, _res, buf) => {
      (req as RawRequest).rawBody = buf.toString("utf8");
    },
  }),
);

function getBaseUrl(req: Request, publicUrl: string): string {
  if (publicUrl) return publicUrl;
  const proto = req.get("x-forwarded-proto") || req.protocol || "https";
  const host = req.get("x-forwarded-host") || req.get("host") || "localhost:3000";
  return `${proto}://${host}`;
}

function requireAppKey(req: Request, res: Response, next: NextFunction) {
  const cfg = getConfig();
  if (!cfg.appApiKey) {
    return res.status(500).json({ error: { code: "CONFIG_ERROR", message: "APP_API_KEY belum diset." } });
  }
  const key = String(req.get("x-api-key") || req.query.key || "");
  if (!key || !safeEqual(key, cfg.appApiKey)) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Kunci salah. Kirim header x-api-key atau query ?key=." },
    });
  }
  next();
}

const router = express.Router();

router.get("/health", (_req, res) => {
  res.json({ ok: true, service: "tako-api", runtime: process.env.VERCEL ? "vercel" : "node", time: new Date().toISOString() });
});

async function handleWebhook(req: RawRequest, res: Response) {
  const cfg = getConfig();
  const sig = req.get("x-tako-signature") || req.get("x-callback-signature") || "";
  if (cfg.callbackSecret && !verifyTakoSignature(req.rawBody ?? "", req.body, sig, cfg.callbackSecret)) {
    return res.status(401).json({ error: { code: "INVALID_SIGNATURE", message: "Tanda tangan tidak cocok." } });
  }

  const event = String(req.body?.event ?? "");
  const txId = String(req.body?.data?.id ?? "");
  if (!txId) {
    return res.json({ received: true, verified: false });
  }

  let confirmed: Record<string, unknown> | null = null;
  if (event === "payment.success") {
    try {
      confirmed = await getTransaction(cfg, txId);
      if (confirmed.status === "success" && cfg.forwardWebhookUrl) {
        await fetch(cfg.forwardWebhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(sig ? { "X-Tako-Signature": sig } : {}),
          },
          body: req.rawBody || JSON.stringify(req.body),
          signal: AbortSignal.timeout(4000),
        }).catch(() => {});
      }
    } catch {
      // tetap balas 200 agar tidak error, status bisa dicek ulang lewat GET /pay/:id
    }
  }

  return res.json({
    received: true,
    event,
    transactionId: txId,
    confirmedStatus: confirmed?.status ?? null,
  });
}

router.post("/callback", (req, res, next) => {
  void handleWebhook(req as RawRequest, res).catch(next);
});
router.post("/webhook", (req, res, next) => {
  void handleWebhook(req as RawRequest, res).catch(next);
});

router.use(requireAppKey);

async function createQrisPayment(req: Request, input: {
  amount: number;
  name?: string;
  email?: string;
  message?: string;
  method?: string;
}) {
  const cfg = getConfig();
  if (!Number.isInteger(input.amount) || input.amount < 1) {
    throw new TakoError("amount harus bilangan bulat positif.", 400, null);
  }
  const method = (input.method || "qris").toLowerCase();
  if (!PAYMENT_METHODS.includes(method as (typeof PAYMENT_METHODS)[number])) {
    throw new TakoError(`method harus salah satu dari: ${PAYMENT_METHODS.join(", ")}.`, 400, null);
  }

  const gift = await createGift(cfg, {
    name: input.name?.trim() || cfg.defaultName,
    email: input.email?.trim() || cfg.defaultEmail,
    amount: input.amount,
    paymentMethod: method,
    message: input.message?.trim() || "",
  });

  let qrisString: string | null = null;
  if (method === "qris" && gift.paymentUrl) {
    qrisString = await extractTakoQrisString(gift.paymentUrl, {
      cacheKey: gift.transactionId,
      timeoutMs: cfg.chromiumTimeoutMs,
      packUrl: cfg.chromiumPackUrl,
    });
  }

  const base = getBaseUrl(req, cfg.publicUrl);
  const keyParam = req.query.key ? `?key=${encodeURIComponent(String(req.query.key))}` : "";
  return {
    id: gift.transactionId,
    giftId: gift.giftId,
    amount: input.amount,
    method,
    status: "PENDING",
    paymentUrl: gift.paymentUrl,
    qrisString,
    qr: `${base}/api/pay/${encodeURIComponent(gift.transactionId)}/qr${keyParam}`,
  };
}

router.post("/pay", async (req, res, next) => {
  try {
    const out = await createQrisPayment(req, {
      amount: Number(req.body?.amount),
      name: req.body?.name,
      email: req.body?.email,
      message: req.body?.message,
      method: req.body?.method,
    });
    res.status(201).json(out);
  } catch (err) {
    next(err);
  }
});

router.get("/pay", async (req, res, next) => {
  try {
    const amount = Number(req.query.amount);
    if (!amount) {
      return res.status(400).json({ error: { code: "BAD_REQUEST", message: "Kirim ?amount=1000" } });
    }
    const out = await createQrisPayment(req, {
      amount,
      name: typeof req.query.name === "string" ? req.query.name : undefined,
      email: typeof req.query.email === "string" ? req.query.email : undefined,
      message: typeof req.query.message === "string" ? req.query.message : undefined,
      method: typeof req.query.method === "string" ? req.query.method : "qris",
    });
    if (req.query.to === "pay" && out.paymentUrl) return res.redirect(out.paymentUrl);
    if (req.query.to === "qr") return res.redirect(out.qr);
    res.json(out);
  } catch (err) {
    next(err);
  }
});

router.get("/pay/:id", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const tx = await getTransaction(cfg, req.params.id);
    res.json({
      id: tx.id,
      status: tx.status === "success" ? "PAID" : tx.status.toUpperCase(),
      takoStatus: tx.status,
      amount: tx.amount,
      price: tx.price,
      paymentMethod: tx.paymentMethod,
      paymentUrl: tx.paymentUrl,
      createdAt: tx.createdAt,
    });
  } catch (err) {
    next(err);
  }
});

router.get("/pay/:id/qr", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const tx = await getTransaction(cfg, req.params.id);
    if (!tx.paymentUrl) {
      return res.status(404).json({ error: { code: "NO_PAYMENT_URL", message: "paymentUrl tidak tersedia." } });
    }
    const qrisString = await extractTakoQrisString(tx.paymentUrl, {
      cacheKey: tx.id,
      timeoutMs: cfg.chromiumTimeoutMs,
      packUrl: cfg.chromiumPackUrl,
    });
    if (!qrisString) {
      return res.status(502).json({ error: { code: "QR_NOT_FOUND", message: "Gagal mengekstrak QRIS dari Tako." } });
    }
    if (req.query.as === "json") {
      return res.json({ id: tx.id, qrisString, paymentUrl: tx.paymentUrl });
    }
    const png = generateQrPng(qrisString, cfg.qrSize);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("X-Transaction-Id", tx.id);
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.send(png);
  } catch (err) {
    next(err);
  }
});

router.post("/qris", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const out = await createQrisPayment(req, {
      amount: Number(req.body?.amount),
      name: req.body?.name,
      email: req.body?.email,
      message: req.body?.message,
      method: "qris",
    });
    const pngBase64 = out.qrisString ? generateQrPng(out.qrisString, cfg.qrSize).toString("base64") : null;
    res.status(201).json({ ...out, pngBase64 });
  } catch (err) {
    next(err);
  }
});

router.get("/qris", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const amount = Number(req.query.amount);
    if (!amount) {
      return res.status(400).json({ error: { code: "BAD_REQUEST", message: "Kirim ?amount=1000" } });
    }
    const out = await createQrisPayment(req, {
      amount,
      name: typeof req.query.name === "string" ? req.query.name : undefined,
      email: typeof req.query.email === "string" ? req.query.email : undefined,
      message: typeof req.query.message === "string" ? req.query.message : undefined,
      method: "qris",
    });
    if (req.query.as === "json") return res.json(out);
    if (!out.qrisString) {
      return res.status(502).json({ error: { code: "QR_NOT_FOUND", message: "QRIS belum tersedia.", ...out } });
    }
    const png = generateQrPng(out.qrisString, cfg.qrSize);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("X-Transaction-Id", out.id);
    return res.send(png);
  } catch (err) {
    next(err);
  }
});

router.get("/gift/:id", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const gift = await getGift(cfg, req.params.id);
    res.json(gift);
  } catch (err) {
    next(err);
  }
});

router.post("/topup", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const result = await createTopup(cfg, {
      paymentMethod: String(req.body?.method || "qris"),
      amount: req.body?.amount ? Number(req.body.amount) : undefined,
      productId: req.body?.productId,
      discountCode: req.body?.discountCode,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.use("/api", router);
app.use("/", router);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof TakoError) {
    return res.status(err.httpStatus || 502).json({
      error: { code: "TAKO_ERROR", message: err.message, details: err.body },
    });
  }
  const msg = err instanceof Error ? err.message : "Internal Server Error";
  return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: msg } });
});

if (!process.env.VERCEL) {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(`tako-api listening on http://localhost:${port}`);
  });
}

export default app;
