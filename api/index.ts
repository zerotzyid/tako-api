import express, { type NextFunction, type Request, type Response } from "express";
import {
  extractTakoQrisString,
  findPaymentUrlInAny,
  findQrisInAny,
  generateQrPng,
  getCachedTx,
  setCachedTx,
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

router.get("/", (req, res) => {
  const cfg = getConfig();
  const base = getBaseUrl(req, cfg.publicUrl);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tako QRIS API — Test Console</title>
  <style>
    :root { color-scheme: light dark; --bg:#fff; --fg:#000; --mut:#666; --line:#e5e5e5; --soft:#fafafa; }
    @media (prefers-color-scheme: dark) { :root { --bg:#000; --fg:#ededed; --mut:#a1a1a1; --line:#262626; --soft:#0d0d0d; } }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }
    .wrap { max-width: 720px; margin: 40px auto; padding: 0 20px; }
    h1 { font-size: 22px; margin: 0 0 6px; letter-spacing: -0.02em; }
    p { margin: 0 0 20px; color: var(--mut); font-size: 14px; }
    .card { border: 1px solid var(--line); border-radius: 8px; padding: 16px; background: var(--soft); margin-bottom: 16px; }
    label { display: block; font-size: 12px; color: var(--mut); margin-bottom: 4px; }
    input { width: 100%; height: 36px; padding: 0 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); font-size: 13px; margin-bottom: 10px; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    button { height: 36px; padding: 0 14px; border-radius: 6px; border: 1px solid var(--fg); background: var(--fg); color: var(--bg); font-size: 13px; font-weight: 600; cursor: pointer; }
    button.sec { background: var(--bg); color: var(--fg); border-color: var(--line); }
    pre { margin: 12px 0 0; padding: 12px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); overflow-x: auto; font-size: 12px; }
    code { font-family: ui-monospace, monospace; font-size: 12px; }
    img { max-width: 240px; border-radius: 8px; border: 1px solid var(--line); margin-top: 12px; display: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Tako QRIS API</h1>
    <p>Base URL: <code>${base}</code> — <a href="/api/health" style="color:inherit">/api/health</a></p>
    <div class="card">
      <label>APP_API_KEY</label>
      <input id="key" type="password" placeholder="Masukkan APP_API_KEY" />
      <div class="row">
        <div>
          <label>Nominal (IDR)</label>
          <input id="amount" type="number" value="1000" min="1" />
        </div>
        <div>
          <label>Nama</label>
          <input id="name" type="text" value="Pelanggan" />
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button id="btnCreate" type="button">Buat Transaksi &amp; QRIS</button>
        <button id="btnStatus" type="button" class="sec" disabled>Cek Status</button>
      </div>
      <img id="qrImg" alt="QRIS" />
      <pre id="out">Siap diuji.</pre>
    </div>
    <div class="card">
      <div style="font-size:12px;font-weight:600;margin-bottom:8px">Endpoint Cepat</div>
      <div style="font-size:12px;color:var(--mut);display:grid;gap:4px">
        <div><code>GET  ${base}/api/health</code></div>
        <div><code>GET  ${base}/api/pay?key=KUNCI&amp;amount=1000&amp;to=qr</code></div>
        <div><code>POST ${base}/api/pay</code> (header <code>x-api-key</code>)</div>
        <div><code>GET  ${base}/api/pay/:id?key=KUNCI</code></div>
        <div><code>POST ${base}/api/webhook</code> (Tako Callback URL)</div>
      </div>
    </div>
  </div>
  <script>
    let lastId = "";
    const out = document.getElementById("out");
    const qrImg = document.getElementById("qrImg");
    const btnStatus = document.getElementById("btnStatus");
    document.getElementById("btnCreate").onclick = async () => {
      const key = document.getElementById("key").value.trim();
      const amount = Number(document.getElementById("amount").value);
      const name = document.getElementById("name").value.trim();
      out.textContent = "Memproses...";
      qrImg.style.display = "none";
      try {
        const res = await fetch("/api/pay", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-api-key": key },
          body: JSON.stringify({ amount, name, method: "qris" })
        });
        const data = await res.json();
        out.textContent = JSON.stringify(data, null, 2);
        if (data.id) {
          lastId = data.id;
          btnStatus.disabled = false;
          const qrUrl = new URL(data.qr || ("/api/pay/" + encodeURIComponent(data.id) + "/qr"), location.origin);
          if (key && !qrUrl.searchParams.has("key")) qrUrl.searchParams.set("key", key);
          if (data.paymentUrl && !qrUrl.searchParams.has("paymentUrl")) qrUrl.searchParams.set("paymentUrl", data.paymentUrl);
          qrImg.src = qrUrl.pathname + qrUrl.search;
          qrImg.style.display = "block";
        }
      } catch (e) {
        out.textContent = String(e);
      }
    };
    btnStatus.onclick = async () => {
      if (!lastId) return;
      const key = document.getElementById("key").value.trim();
      const res = await fetch("/api/pay/" + encodeURIComponent(lastId), { headers: { "x-api-key": key } });
      out.textContent = JSON.stringify(await res.json(), null, 2);
    };
  </script>
</body>
</html>`);
});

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

  if (gift.paymentUrl || gift.giftId) {
    setCachedTx(gift.transactionId, {
      paymentUrl: gift.paymentUrl,
      giftId: gift.giftId,
    });
  }

  let qrisString: string | null = null;
  if (method === "qris") {
    if (gift.paymentUrl) {
      qrisString = await extractTakoQrisString(gift.paymentUrl, {
        cacheKey: gift.transactionId,
        timeoutMs: cfg.chromiumTimeoutMs,
        packUrl: cfg.chromiumPackUrl,
      });
    }
    if (!qrisString) {
      try {
        const tx = await getTransaction(cfg, gift.transactionId);
        qrisString = findQrisInAny(JSON.stringify(tx));
        if (!qrisString && tx.paymentUrl && tx.paymentUrl !== gift.paymentUrl) {
          setCachedTx(gift.transactionId, { paymentUrl: tx.paymentUrl });
          qrisString = await extractTakoQrisString(tx.paymentUrl, {
            cacheKey: gift.transactionId,
            timeoutMs: cfg.chromiumTimeoutMs,
            packUrl: cfg.chromiumPackUrl,
          });
        }
      } catch {
        // abaikan jika GET transaksi belum siap
      }
    }
  }

  const base = getBaseUrl(req, cfg.publicUrl);
  const qrParams = new URLSearchParams();
  if (req.query.key) qrParams.set("key", String(req.query.key));
  if (gift.paymentUrl) qrParams.set("paymentUrl", gift.paymentUrl);
  const qrQuery = qrParams.toString() ? `?${qrParams.toString()}` : "";
  return {
    id: gift.transactionId,
    giftId: gift.giftId,
    amount: input.amount,
    method,
    status: "PENDING",
    paymentUrl: gift.paymentUrl,
    qrisString,
    qr: `${base}/api/pay/${encodeURIComponent(gift.transactionId)}/qr${qrQuery}`,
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
    const paymentUrl = tx.paymentUrl || findPaymentUrlInAny(tx) || getCachedTx(req.params.id)?.paymentUrl;
    res.json({
      id: tx.id,
      status: tx.status === "success" ? "PAID" : tx.status.toUpperCase(),
      takoStatus: tx.status,
      amount: tx.amount,
      price: tx.price,
      paymentMethod: tx.paymentMethod,
      paymentUrl,
      createdAt: tx.createdAt,
    });
  } catch (err) {
    next(err);
  }
});

router.get("/pay/:id/qr", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const id = req.params.id;
    const cached = getCachedTx(id);
    let qrisString = cached?.qrisString ?? null;
    let paymentUrl =
      (typeof req.query.paymentUrl === "string" ? req.query.paymentUrl.trim() : "") ||
      cached?.paymentUrl ||
      "";
    let giftId = cached?.giftId || "";
    let triedPaymentUrl = "";

    if (!qrisString && paymentUrl) {
      triedPaymentUrl = paymentUrl;
      setCachedTx(id, { paymentUrl });
      qrisString = await extractTakoQrisString(paymentUrl, {
        cacheKey: id,
        timeoutMs: cfg.chromiumTimeoutMs,
        packUrl: cfg.chromiumPackUrl,
      });
    }

    if (!qrisString) {
      let tx: Record<string, unknown> | null = null;
      try {
        tx = (await getTransaction(cfg, id)) as Record<string, unknown>;
      } catch (err) {
        if (!paymentUrl) throw err;
      }

      if (tx) {
        qrisString = findQrisInAny(JSON.stringify(tx));
        const txPaymentUrl = findPaymentUrlInAny(tx);
        if (txPaymentUrl) paymentUrl = txPaymentUrl;
        if (!giftId && typeof tx.giftId === "string") giftId = tx.giftId;
        if (!giftId && typeof tx.gift_id === "string") giftId = tx.gift_id;
      }

      if (!qrisString && !paymentUrl && giftId) {
        try {
          const gift = await getGift(cfg, giftId);
          qrisString = findQrisInAny(JSON.stringify(gift));
          const giftPaymentUrl = findPaymentUrlInAny(gift);
          if (giftPaymentUrl) paymentUrl = giftPaymentUrl;
        } catch {
          // abaikan jika GET /gift/:id gagal
        }
      }

      if (paymentUrl) {
        setCachedTx(id, { paymentUrl, ...(giftId ? { giftId } : {}) });
      }
      if (qrisString) {
        setCachedTx(id, { qrisString, ...(paymentUrl ? { paymentUrl } : {}) });
      } else if (paymentUrl && paymentUrl !== triedPaymentUrl) {
        qrisString = await extractTakoQrisString(paymentUrl, {
          cacheKey: id,
          timeoutMs: cfg.chromiumTimeoutMs,
          packUrl: cfg.chromiumPackUrl,
        });
      }

      if (!qrisString && !paymentUrl) {
        return res.status(404).json({
          error: {
            code: "NO_PAYMENT_URL",
            message:
              "paymentUrl tidak tersedia di GET /transactions/:id maupun cache lokal. Kirim ?paymentUrl=<url> dari hasil POST /pay.",
          },
        });
      }
    }

    if (!qrisString) {
      return res.status(502).json({ error: { code: "QR_NOT_FOUND", message: "Gagal mengekstrak QRIS dari Tako.", paymentUrl } });
    }
    if (req.query.as === "json") {
      return res.json({ id, qrisString, paymentUrl: paymentUrl || null });
    }
    const png = generateQrPng(qrisString, cfg.qrSize);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("X-Transaction-Id", id);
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
