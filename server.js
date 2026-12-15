// つどい百貨店（ネットショップの百貨店）サーバー
// 役割：店舗データの管理、出店申込の受付・承認、店舗ごとの決済（Stripe）
// 環境変数：STRIPE_SECRET_KEY / ADMIN_KEY / PLATFORM_FEE_PERCENT（任意・既定0）/ BASE_URL（任意）
// データ保存：DATABASE_URL（Postgres接続文字列）があればデータベースに保存し、再起動・再デプロイでも消えない。なければ従来のJSONファイル保存。
// メール通知用：SMTP_USER / SMTP_PASS（Gmailアプリパスワード）/ NOTIFY_EMAIL（通知先・任意）
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || "tsudoi-admin";
const FEE_PERCENT = Number(process.env.PLATFORM_FEE_PERCENT || 0);

let stripe = null;
if (process.env.STRIPE_SECRET_KEY) {
  stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
}

const DATA_DIR = path.join(__dirname, "data");
const SHOPS_FILE = path.join(DATA_DIR, "shops.json");
const APPS_FILE = path.join(DATA_DIR, "applications.json");
const ORDERS_FILE = path.join(DATA_DIR, "orders.json");
const EVENTS_FILE = path.join(DATA_DIR, "events.json");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const TIPS_FILE = path.join(DATA_DIR, "tips.json");

// ---- データ保存 ----
// DATABASE_URL がある場合：起動時にDBから読み込んでメモリに持ち、変更のたびにDBへ書き戻す。
// ない場合：従来どおりJSONファイルに保存する（ローカル確認用）。
let USE_DB = Boolean(process.env.DATABASE_URL);
let pool = null;
const memCache = {};
const KEY_OF_FILE = { [SHOPS_FILE]: "shops", [APPS_FILE]: "applications", [ORDERS_FILE]: "orders", [EVENTS_FILE]: "events", [USERS_FILE]: "users", [TIPS_FILE]: "tips" };

function readJson(file, fallback) {
  if (USE_DB) return memCache[file] !== undefined ? memCache[file] : fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (e) {
    return fallback;
  }
}
let persistChain = Promise.resolve();
function persistToDb(key, data) {
  persistChain = persistChain.then(async () => {
    try {
      await pool.query(
        "INSERT INTO tsudoi_store(key, value, updated_at) VALUES($1, $2::jsonb, now()) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        [key, JSON.stringify(data)]
      );
    } catch (e) {
      console.error("[db] 保存に失敗: " + e.message);
    }
  });
  return persistChain;
}
function writeJson(file, data) {
  if (USE_DB) {
    memCache[file] = data;
    persistToDb(KEY_OF_FILE[file], data);
    return;
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf-8");
}
async function initData() {
  if (!USE_DB) return;
  const { Pool } = require("pg");
  pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  try {
    await pool.query("CREATE TABLE IF NOT EXISTS tsudoi_store (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  } catch (e) {
    // テーブルが既にある等で作成が不要な場合は、続く読み込みで成否を判定する
    console.error("[db] テーブル作成で警告: " + e.message);
  }
  for (const file of [SHOPS_FILE, APPS_FILE, ORDERS_FILE, EVENTS_FILE, USERS_FILE, TIPS_FILE]) {
    const key = KEY_OF_FILE[file];
    const r = await pool.query("SELECT value FROM tsudoi_store WHERE key = $1", [key]);
    if (r.rows.length) {
      memCache[file] = r.rows[0].value;
      console.log("[db] 読み込み: " + key + "（" + (Array.isArray(r.rows[0].value) ? r.rows[0].value.length : 0) + "件）");
    } else {
      let seed = [];
      try { seed = JSON.parse(fs.readFileSync(file, "utf-8")); } catch (e) { /* 初期データなし */ }
      memCache[file] = seed;
      await pool.query("INSERT INTO tsudoi_store(key, value) VALUES($1, $2::jsonb)", [key, JSON.stringify(seed)]);
      console.log("[db] 初期データを投入: " + key + "（" + (Array.isArray(seed) ? seed.length : 0) + "件）");
    }
  }
}
function slugify(name) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return base || "shop-" + Date.now().toString(36);
}
// ---- メール通知 ----
let mailer = null;
if (process.env.SMTP_USER && process.env.SMTP_PASS) {
  mailer = require("nodemailer").createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    family: 4,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 30000
  });
}
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || process.env.SMTP_USER || "";

// Brevo（メール送信専用サービス）のAPI送信。BREVO_API_KEY があればこちらを優先する。
// SMTPのポートはRender無料プランで塞がれているため、HTTPS（443）で送るこの方式が確実。
// 送信元アドレス（MAIL_FROM、未設定なら SMTP_USER）は Brevo 側で認証済みの必要がある。
const BREVO_API_KEY = process.env.BREVO_API_KEY || "";
const MAIL_FROM = process.env.MAIL_FROM || process.env.SMTP_USER || "";

async function sendViaBrevo(to, subject, text) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": BREVO_API_KEY,
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify({
        sender: { name: "つどい百貨店", email: MAIL_FROM },
        to: [{ email: to }],
        subject,
        textContent: text
      }),
      signal: ctrl.signal
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error("Brevo API " + res.status + ": " + body.slice(0, 200));
    }
  } finally {
    clearTimeout(timer);
  }
}

function baseUrlOf(req) {
  return process.env.BASE_URL || `${req.protocol}://${req.get("host")}`;
}

async function sendMail(to, subject, text) {
  const useBrevo = !!BREVO_API_KEY;
  if ((!useBrevo && !mailer) || !to) {
    console.log("[mail] 未設定または宛先なしのため送信スキップ: " + subject);
    return;
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (useBrevo) {
        await sendViaBrevo(to, subject, text);
      } else {
        await mailer.sendMail({ from: process.env.SMTP_USER, to, subject, text });
      }
      console.log("[mail] 送信しました（" + attempt + "回目）: " + subject + " -> " + to);
      return;
    } catch (e) {
      console.error("[mail] 送信失敗（" + attempt + "回目）: " + e.message);
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 3000));
    }
  }
}

// メール内リンク用の署名（管理キーを秘密鍵にして改ざん防止）
function signDecision(id, action) {
  return crypto.createHmac("sha256", ADMIN_KEY).update(id + ":" + action).digest("hex").slice(0, 32);
}
function decisionUrl(req, id, action) {
  return `${baseUrlOf(req)}/decide/${id}?action=${action}&token=${signDecision(id, action)}`;
}

function requireAdmin(req, res, next) {
  if (req.headers["x-admin-key"] !== ADMIN_KEY) {
    return res.status(401).json({ error: "管理キーが必要です" });
  }
  next();
}
function publicShop(shop) {
  const { contactEmail, stripeAccountId, editKey, ...rest } = shop;
  // 特商法表示用：販売事業者名（未設定なら店主名）と公開連絡先（店主が公開を希望した場合のみ）
  return { ...rest, sellerName: shop.sellerName || shop.owner || "", publicEmail: shop.publicEmail || "", stripeLinked: Boolean(stripeAccountId) };
}

// テナント（店主）用の編集キー。お店ごとに1つ発行し、公開APIには絶対に含めない。
function generateEditKey() {
  return crypto.randomBytes(12).toString("hex");
}

// テナント認証：対象のお店と編集キーが一致した場合だけ次へ進む。
function requireTenant(req, res, next) {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === req.params.slug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  if (!shop.editKey) {
    return res.status(403).json({ error: "このお店の編集キーはまだ発行されていません。百貨店の運営に発行を依頼してください" });
  }
  if (req.headers["x-tenant-key"] !== shop.editKey) {
    return res.status(401).json({ error: "編集キーが違います" });
  }
  req.tenantShop = shop;
  req.allShops = shops;
  next();
}

// 商品画像：URL（http/https）か、アップロードされた写真データ（data URL）のどちらかを許可する。
// 写真データはブラウザ側で自動的に縮小・圧縮されてから送られてくる前提で、上限は約1.2MB分まで。
function cleanImage(image) {
  if (!image || typeof image !== "string") return "";
  if (/^https?:\/\//.test(image)) return image.slice(0, 500);
  if (/^data:image\/(jpeg|jpg|png|webp);base64,/.test(image) && image.length <= 1200000) return image;
  return "";
}

function cleanProductInput(body) {
  const { name, price, description, image, stock } = body || {};
  const priceNum = Number(price);
  if (!name || !String(name).trim() || !priceNum || priceNum < 1 || priceNum > 10000000) {
    return { error: "商品名と正しい価格（1円〜10,000,000円）が必要です" };
  }
  // 在庫数：空欄・未指定なら null（無制限）、数値ならその数だけ販売し、0で売り切れ
  let stockNum = null;
  if (stock !== undefined && stock !== null && String(stock).trim() !== "") {
    stockNum = Math.floor(Number(stock));
    if (!Number.isFinite(stockNum) || stockNum < 0 || stockNum > 100000) {
      return { error: "在庫数は0以上の数値で入力してください（空欄なら無制限）" };
    }
  }
  return {
    name: String(name).trim().slice(0, 60),
    price: Math.floor(priceNum),
    description: String(description || "").slice(0, 500),
    image: cleanImage(image),
    stock: stockNum
  };
}

// ---- Stripe Webhook（注文の記録と通知） ----
// 署名検証には生のボディが必要なため、express.json() より前に登録する。
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";

function formatAddress(details) {
  if (!details || !details.address) return "";
  const a = details.address;
  const parts = [a.postal_code ? "〒" + a.postal_code : "", a.state || "", a.city || "", a.line1 || "", a.line2 || ""].filter(Boolean).join(" ");
  return (details.name ? details.name + " / " : "") + parts;
}

app.post("/webhook/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  if (!stripe || !WEBHOOK_SECRET) {
    console.error("[webhook] Stripeまたは STRIPE_WEBHOOK_SECRET が未設定です");
    return res.status(503).send("webhook not configured");
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], WEBHOOK_SECRET);
  } catch (e) {
    console.error("[webhook] 署名検証に失敗: " + e.message);
    return res.status(400).send("invalid signature");
  }
  if (event.type !== "checkout.session.completed") return res.json({ received: true });

  const session = event.data.object;
  const orders = readJson(ORDERS_FILE, []);
  if (orders.some((o) => o.sessionId === session.id)) {
    return res.json({ received: true, duplicate: true });
  }

  const meta = session.metadata || {};
  if (meta.type === "tip") {
    const tips = readJson(TIPS_FILE, []);
    if (tips.some((t) => t.sessionId === session.id)) return res.json({ received: true, duplicate: true });
    const amount = session.amount_total || 0;
    const tip = {
      id: "tip-" + Date.now().toString(36),
      createdAt: new Date().toISOString(),
      sessionId: session.id,
      shopSlug: meta.shop_slug || "",
      shopName: meta.shop_name || "",
      amount,
      shopShare: Math.floor(amount * 0.7),
      operatorShare: amount - Math.floor(amount * 0.7),
      supporterName: meta.supporter_name || "",
      message: meta.message || "",
      email: (session.customer_details || {}).email || ""
    };
    tips.push(tip);
    writeJson(TIPS_FILE, tips);
    const body = `つどい百貨店で応援チップが届きました。\n\nお店: ${tip.shopName}\n金額: ¥${Number(amount).toLocaleString("ja-JP")}\n店主分（70％）: ¥${Number(tip.shopShare).toLocaleString("ja-JP")}\n運営分（30％）: ¥${Number(tip.operatorShare).toLocaleString("ja-JP")}\n応援者: ${tip.supporterName || "匿名"}\nメッセージ: ${tip.message || "（なし）"}\n\nつどい百貨店`;
    await sendMail(NOTIFY_EMAIL, `【つどい百貨店】応援チップが届きました｜${tip.shopName}`, body);
    const shops2 = readJson(SHOPS_FILE, []);
    const shop2 = shops2.find((x) => x.slug === tip.shopSlug);
    if (shop2 && shop2.contactEmail && shop2.contactEmail !== NOTIFY_EMAIL) {
      await sendMail(shop2.contactEmail, `【つどい百貨店】応援チップが届きました｜${tip.shopName}`, body);
    }
    return res.json({ received: true });
  }
  let items = [];
  try { items = JSON.parse(meta.items_json || "[]"); } catch (e) { items = []; }
  const shipDetails = (session.collected_information && session.collected_information.shipping_details) || session.shipping_details || null;
  const cust = session.customer_details || {};
  const order = {
    id: "ord-" + Date.now().toString(36),
    createdAt: new Date().toISOString(),
    sessionId: session.id,
    shopSlug: meta.shop_slug || "",
    shopName: meta.shop_name || "",
    items,
    summary: meta.cart_summary || items.map((i) => i.name + "×" + i.qty).join("、"),
    total: session.amount_total || 0,
    currency: session.currency || "jpy",
    buyerName: (shipDetails && shipDetails.name) || cust.name || "",
    email: cust.email || "",
    phone: cust.phone || "",
    address: formatAddress(shipDetails),
    paymentStatus: session.payment_status || ""
  };
  orders.push(order);
  writeJson(ORDERS_FILE, orders);
  console.log("[order] 注文を記録: " + order.shopName + " / " + order.summary + " / ¥" + Number(order.total).toLocaleString("ja-JP"));

  // 在庫の減算（在庫数が設定された商品のみ。重複Webhookでは上のチェックで止まるため二重に減らない）
  const shopsForStock = readJson(SHOPS_FILE, []);
  const stockShop = shopsForStock.find((s) => s.slug === order.shopSlug);
  if (stockShop && items.length) {
    let changed = false;
    for (const it of items) {
      const p = (stockShop.products || []).find((x) => x.id === Number(it.id) || x.name === it.name);
      if (p && typeof p.stock === "number") {
        p.stock = Math.max(0, p.stock - (Number(it.qty) || 1));
        changed = true;
      }
    }
    if (changed) writeJson(SHOPS_FILE, shopsForStock);
  }

  const itemLines = items.length
    ? items.map((i) => `・${i.name} × ${i.qty}（¥${Number(i.price * i.qty).toLocaleString("ja-JP")}）`).join("\n")
    : "・" + order.summary;
  const body =
    `つどい百貨店で注文が入りました。\n\nお店: ${order.shopName}\n注文日時: ${new Date(order.createdAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}\n\n【商品】\n${itemLines}\n合計: ¥${Number(order.total).toLocaleString("ja-JP")}\n\n【購入者】\n名前: ${order.buyerName}\nメール: ${order.email}\n電話: ${order.phone}\n\n【配送先】\n${order.address || "（住所の取得ができませんでした。Stripeの管理画面でご確認ください）"}\n\n発送の手配をお願いします。発送したら、店主用編集ページ（または管理画面）の注文一覧から「発送済みにする」を押してください。購入者へ発送連絡メールが自動で届きます。\n\nつどい百貨店`;
  const subject = `【つどい百貨店】注文が入りました｜${order.shopName}`;
  await sendMail(NOTIFY_EMAIL, subject, body);
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === order.shopSlug);
  if (shop && shop.contactEmail && shop.contactEmail !== NOTIFY_EMAIL) {
    await sendMail(shop.contactEmail, subject, body);
  }
  res.json({ received: true });
});

app.use(express.json({ limit: "3mb" }));

// ---- 商品詳細ページのSNSシェア用OGP ----
// product.html は静的ファイルのため、そのままではX/LINEに貼っても
// 商品名・写真のプレビューが出ない。サーバー側で商品ごとの
// og:title / og:description / og:image を差し込んで返す。
function escAttr(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function findProduct(slug, id) {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === slug);
  if (!shop) return null;
  const product = (shop.products || []).find((p) => Number(p.id) === Number(id));
  if (!product) return null;
  return { shop, product };
}
app.get("/og-image/:slug/:id", (req, res) => {
  const found = findProduct(req.params.slug, req.params.id);
  const image = found && found.product.image;
  const m = typeof image === "string" && image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!m) return res.status(404).send("not found");
  res.set("Content-Type", m[1]);
  res.set("Cache-Control", "public, max-age=86400");
  res.send(Buffer.from(m[2], "base64"));
});
app.get("/product.html", (req, res) => {
  const file = path.join(__dirname, "public", "product.html");
  let html;
  try {
    html = fs.readFileSync(file, "utf-8");
  } catch (e) {
    return res.status(404).send("not found");
  }
  const found = findProduct(req.query.slug || "", req.query.id || "");
  if (found) {
    const { shop, product } = found;
    const proto = req.get("x-forwarded-proto") || req.protocol;
    const base = process.env.BASE_URL || proto + "://" + req.get("host");
    const title = product.name + "｜" + shop.name + "｜つどい百貨店";
    const desc = String(product.description || product.name).replace(/\s+/g, " ").slice(0, 120);
    const pageUrl = base + "/product.html?slug=" + encodeURIComponent(shop.slug) + "&id=" + encodeURIComponent(product.id);
    let ogImage = "";
    if (typeof product.image === "string" && /^https?:\/\//.test(product.image)) ogImage = product.image;
    else if (typeof product.image === "string" && product.image.indexOf("data:image/") === 0) {
      ogImage = base + "/og-image/" + encodeURIComponent(shop.slug) + "/" + encodeURIComponent(product.id);
    }
    const tags =
      '<meta property="og:type" content="product">\n' +
      '<meta property="og:site_name" content="つどい百貨店">\n' +
      '<meta property="og:title" content="' + escAttr(title) + '">\n' +
      '<meta property="og:description" content="' + escAttr(desc) + '">\n' +
      '<meta property="og:url" content="' + escAttr(pageUrl) + '">\n' +
      (ogImage ? '<meta property="og:image" content="' + escAttr(ogImage) + '">\n' : "") +
      '<meta name="twitter:card" content="' + (ogImage ? "summary_large_image" : "summary") + '">\n';
    html = html
      .replace(/<title>[\s\S]*?<\/title>/, "<title>" + escAttr(title) + "</title>")
      .replace(/<meta name="description" content="[^"]*">/, '<meta name="description" content="' + escAttr(desc) + '">')
      .replace("</head>", tags + "</head>");
  }
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

app.use(express.static(path.join(__dirname, "public")));

// ---- 店舗 ----
app.get("/api/shops", (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  res.json(shops.map(publicShop));
});

app.get("/api/shops/:slug", (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === req.params.slug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  res.json(publicShop(shop));
});

// 人気ランキング：注文数の多い商品順（上位8点）
app.get("/api/ranking", (req, res) => {
  const orders = readJson(ORDERS_FILE, []);
  const shops = readJson(SHOPS_FILE, []);
  const counts = {};
  for (const o of orders) {
    for (const it of (o.items || [])) {
      const key = o.shopSlug + ":" + (it.id || it.name);
      if (!counts[key]) counts[key] = { shopSlug: o.shopSlug, productId: it.id || null, name: it.name, qty: 0 };
      counts[key].qty += Number(it.qty) || 1;
    }
  }
  const ranking = Object.values(counts)
    .sort((a, b) => b.qty - a.qty)
    .map((c) => {
      const shop = shops.find((x) => x.slug === c.shopSlug);
      if (!shop) return null;
      const product = (shop.products || []).find((p) => p.id === Number(c.productId) || p.name === c.name);
      if (!product) return null;
      return { shopSlug: shop.slug, shopName: shop.name, product, qty: c.qty };
    })
    .filter(Boolean)
    .slice(0, 8);
  res.json(ranking);
});


// ---- 購入者アカウント（会員登録・ログイン・お気に入り） ----
// パスワードは scrypt でハッシュ化して保存し、平文は保持しない。
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString("hex");
}
function publicUser(u) {
  return {
    id: u.id, name: u.name, email: u.email,
    address: u.address || "", phone: u.phone || "",
    favorites: u.favorites || { products: [], shops: [] },
    createdAt: u.createdAt
  };
}
function issueSession(user) {
  const token = crypto.randomBytes(32).toString("hex");
  user.sessions = (user.sessions || []).filter((x) => new Date(x.expiresAt) > new Date());
  user.sessions.push({ tokenHash: crypto.createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString() });
  return token;
}
function requireUser(req, res, next) {
  const auth = String(req.headers.authorization || "");
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return res.status(401).json({ error: "ログインが必要です" });
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const users = readJson(USERS_FILE, []);
  const user = users.find((u) => (u.sessions || []).some((x) => x.tokenHash === tokenHash && new Date(x.expiresAt) > new Date()));
  if (!user) return res.status(401).json({ error: "ログインの有効期限が切れています。再度ログインしてください" });
  req.user = user;
  req.allUsers = users;
  next();
}
const loginAttempts = {};
app.post("/api/auth/register", (req, res) => {
  const { name, email, password, address, phone } = req.body || {};
  const em = String(email || "").trim().toLowerCase();
  if (!name || !String(name).trim() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) {
    return res.status(400).json({ error: "お名前と正しいメールアドレスが必要です" });
  }
  if (!password || String(password).length < 8) {
    return res.status(400).json({ error: "パスワードは8文字以上にしてください" });
  }
  const users = readJson(USERS_FILE, []);
  if (users.some((u) => u.email === em)) {
    return res.status(400).json({ error: "このメールアドレスはすでに登録されています。ログインしてください" });
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const user = {
    id: "usr-" + Date.now().toString(36) + crypto.randomBytes(3).toString("hex"),
    name: String(name).trim().slice(0, 60),
    email: em,
    address: String(address || "").slice(0, 200),
    phone: String(phone || "").slice(0, 30),
    salt,
    passwordHash: hashPassword(password, salt),
    favorites: { products: [], shops: [] },
    sessions: [],
    createdAt: new Date().toISOString()
  };
  const token = issueSession(user);
  users.push(user);
  writeJson(USERS_FILE, users);
  res.status(201).json({ ok: true, token, user: publicUser(user) });
});
app.post("/api/auth/login", (req, res) => {
  const { email, password } = req.body || {};
  const em = String(email || "").trim().toLowerCase();
  const now = Date.now();
  const attempts = (loginAttempts[em] || []).filter((t) => now - t < 10 * 60 * 1000);
  if (attempts.length >= 10) {
    return res.status(429).json({ error: "ログイン試行が多すぎます。しばらく待ってからお試しください" });
  }
  const users = readJson(USERS_FILE, []);
  const user = users.find((u) => u.email === em);
  const ok = user && crypto.timingSafeEqual(
    Buffer.from(hashPassword(password || "", user.salt), "hex"),
    Buffer.from(user.passwordHash, "hex")
  );
  if (!ok) {
    attempts.push(now);
    loginAttempts[em] = attempts;
    return res.status(401).json({ error: "メールアドレスまたはパスワードが違います" });
  }
  delete loginAttempts[em];
  const token = issueSession(user);
  writeJson(USERS_FILE, users);
  res.json({ ok: true, token, user: publicUser(user) });
});
app.post("/api/auth/logout", requireUser, (req, res) => {
  const token = String(req.headers.authorization || "").slice(7);
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  req.user.sessions = (req.user.sessions || []).filter((x) => x.tokenHash !== tokenHash);
  writeJson(USERS_FILE, req.allUsers);
  res.json({ ok: true });
});
app.get("/api/auth/me", requireUser, (req, res) => {
  res.json({ user: publicUser(req.user) });
});
app.put("/api/auth/me", requireUser, (req, res) => {
  const { name, address, phone } = req.body || {};
  if (name !== undefined) {
    if (!String(name).trim()) return res.status(400).json({ error: "お名前が必要です" });
    req.user.name = String(name).trim().slice(0, 60);
  }
  if (address !== undefined) req.user.address = String(address).slice(0, 200);
  if (phone !== undefined) req.user.phone = String(phone).slice(0, 30);
  writeJson(USERS_FILE, req.allUsers);
  res.json({ ok: true, user: publicUser(req.user) });
});
app.post("/api/auth/password-reset-request", async (req, res) => {
  const em = String((req.body || {}).email || "").trim().toLowerCase();
  const users = readJson(USERS_FILE, []);
  const user = users.find((u) => u.email === em);
  // 登録の有無が分からないよう、応答は常に同じにする
  if (user) {
    const token = crypto.randomBytes(32).toString("hex");
    user.resetTokenHash = crypto.createHash("sha256").update(token).digest("hex");
    user.resetExpiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
    writeJson(USERS_FILE, users);
    const url = baseUrlOf(req) + "/mypage.html?reset=" + token;
    await sendMail(em, "【つどい百貨店】パスワード再設定のご案内",
      "つどい百貨店のパスワード再設定を受け付けました。\n\n下記のリンクから1時間以内に新しいパスワードを設定してください。\n" + url + "\n\n心当たりがない場合は、このメールを破棄してください。\n\nつどい百貨店");
  }
  res.json({ ok: true });
});
app.post("/api/auth/password-reset", (req, res) => {
  const { token, password } = req.body || {};
  if (!password || String(password).length < 8) {
    return res.status(400).json({ error: "パスワードは8文字以上にしてください" });
  }
  const tokenHash = crypto.createHash("sha256").update(String(token || "")).digest("hex");
  const users = readJson(USERS_FILE, []);
  const user = users.find((u) => u.resetTokenHash === tokenHash && new Date(u.resetExpiresAt) > new Date());
  if (!user) return res.status(400).json({ error: "再設定リンクが無効か、期限切れです" });
  user.salt = crypto.randomBytes(16).toString("hex");
  user.passwordHash = hashPassword(password, user.salt);
  user.resetTokenHash = "";
  user.resetExpiresAt = "";
  user.sessions = [];
  writeJson(USERS_FILE, users);
  res.json({ ok: true });
});
app.post("/api/auth/favorites/toggle", requireUser, (req, res) => {
  const { type, shopSlug, productId } = req.body || {};
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === shopSlug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  if (!req.user.favorites) req.user.favorites = { products: [], shops: [] };
  let active;
  if (type === "shop") {
    const list = req.user.favorites.shops;
    const i = list.indexOf(shopSlug);
    if (i >= 0) { list.splice(i, 1); active = false; } else { list.push(shopSlug); active = true; }
  } else if (type === "product") {
    const product = (shop.products || []).find((p) => p.id === Number(productId));
    if (!product) return res.status(404).json({ error: "商品が見つかりません" });
    const list = req.user.favorites.products;
    const i = list.findIndex((f) => f.shopSlug === shopSlug && f.productId === Number(productId));
    if (i >= 0) { list.splice(i, 1); active = false; } else { list.push({ shopSlug, productId: Number(productId) }); active = true; }
  } else {
    return res.status(400).json({ error: "種類が正しくありません" });
  }
  writeJson(USERS_FILE, req.allUsers);
  res.json({ ok: true, active, favorites: req.user.favorites });
});
app.get("/api/auth/orders", requireUser, (req, res) => {
  const orders = readJson(ORDERS_FILE, []);
  res.json(orders.filter((o) => String(o.email || "").toLowerCase() === req.user.email)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))));
});

// ---- 出店申込 ----
app.post("/api/applications", async (req, res) => {
  const { shopName, ownerName, email, genre, floor, tagline, message, product, agreed, sellerName } = req.body || {};
  if (!shopName || !ownerName || !email || !product || !product.name || !product.price) {
    return res.status(400).json({ error: "必須項目が不足しています（店名・お名前・メール・最初の商品）" });
  }
  if (agreed !== true) {
    return res.status(400).json({ error: "審査基準・出店ルールへの同意が必要です" });
  }
  const apps = readJson(APPS_FILE, []);
  const appEntry = {
    id: "app-" + Date.now().toString(36),
    shopName, ownerName, email,
    genre: genre || "その他",
    floor: floor || "1F",
    tagline: tagline || "",
    message: message || "",
    sellerName: String(sellerName || "").trim().slice(0, 60),
    product: { name: product.name, price: Number(product.price), description: product.description || "", image: cleanImage(product.image) },
    agreedAt: new Date().toISOString(),
    status: "pending",
    createdAt: new Date().toISOString()
  };
  apps.push(appEntry);
  writeJson(APPS_FILE, apps);

  // 百貨店（運営）へ通知メール（送信を待ってから応答する）
  await sendMail(NOTIFY_EMAIL,
    `【つどい百貨店】新しい出店申込が届きました｜${appEntry.shopName}`,
    `新しい出店申込が届きました。\n\n店名: ${appEntry.shopName}\n店主: ${appEntry.ownerName}（${appEntry.email}）\nジャンル: ${appEntry.genre} ／ 希望フロア: ${appEntry.floor}\n一言紹介: ${appEntry.tagline}\n店主のことば: ${appEntry.message}\n最初の商品: ${appEntry.product.name} ¥${Number(appEntry.product.price).toLocaleString("ja-JP")}\n${appEntry.product.description}\n\n▼ そのまま承認する（お店ページが自動でできます）\n${decisionUrl(req, appEntry.id, "approve")}\n\n▼ 見送る\n${decisionUrl(req, appEntry.id, "reject")}\n\n▼ 管理画面で確認する\n${baseUrlOf(req)}/admin.html\n\nつどい百貨店`);
  res.status(201).json({ ok: true, id: appEntry.id });
});

// ---- 管理（百貨店運営） ----
app.get("/api/admin/applications", requireAdmin, (req, res) => {
  res.json(readJson(APPS_FILE, []));
});

app.get("/api/admin/orders", requireAdmin, (req, res) => {
  res.json(readJson(ORDERS_FILE, []));
});

// 注文を発送済みにして、購入者へ発送連絡メールを送る（店主・管理者の両方から使う）
async function shipOrder(order, shippedBy, trackingNumber) {
  if (order.shippedAt) return { error: "この注文はすでに発送済みです", status: 409 };
  order.shippedAt = new Date().toISOString();
  order.shippedBy = shippedBy;
  order.trackingNumber = String(trackingNumber || "").trim().slice(0, 60);
  const orders = readJson(ORDERS_FILE, []);
  const idx = orders.findIndex((o) => o.id === order.id);
  if (idx >= 0) orders[idx] = order;
  writeJson(ORDERS_FILE, orders);
  console.log("[order] 発送済みにしました: " + order.shopName + " / " + order.summary + "（" + shippedBy + "）");

  const itemLines = (order.items && order.items.length)
    ? order.items.map((i) => `・${i.name} × ${i.qty}`).join("\n")
    : "・" + (order.summary || "");
  const trackingLine = order.trackingNumber ? `\n伝票番号（追跡番号）: ${order.trackingNumber}\n` : "";
  if (order.email) {
    await sendMail(order.email,
      `【つどい百貨店】商品を発送しました｜${order.shopName}`,
      `${order.buyerName || "お客様"} 様\n\nつどい百貨店の「${order.shopName}」でご注文いただいた商品を発送しました。\n\n【商品】\n${itemLines}\n合計: ¥${Number(order.total).toLocaleString("ja-JP")}\n\n【配送先】\n${order.address || ""}\n${trackingLine}\n到着まで今しばらくお待ちください。\n\nつどい百貨店`);
  }
  // もう一方（店主が発送したら運営へ、運営が発送したら店主へ）にも知らせる
  const infoSubject = `【つどい百貨店】発送済みにしました｜${order.shopName}`;
  const infoBody = `「${order.shopName}」の注文を発送済みにしました。\n\n商品: ${order.summary || itemLines}\n購入者: ${order.buyerName || ""}（${order.email || ""}）\n配送先: ${order.address || ""}\n${trackingLine}\n購入者へ発送連絡メールを送信済みです。\n\nつどい百貨店`;
  if (shippedBy === "tenant") {
    await sendMail(NOTIFY_EMAIL, infoSubject, infoBody);
  } else {
    const shops = readJson(SHOPS_FILE, []);
    const shop = shops.find((s) => s.slug === order.shopSlug);
    if (shop && shop.contactEmail && shop.contactEmail !== NOTIFY_EMAIL) {
      await sendMail(shop.contactEmail, infoSubject, infoBody);
    }
  }
  return { ok: true, shippedAt: order.shippedAt };
}

app.post("/api/admin/orders/:orderId/ship", requireAdmin, async (req, res) => {
  const orders = readJson(ORDERS_FILE, []);
  const order = orders.find((o) => o.id === req.params.orderId);
  if (!order) return res.status(404).json({ error: "注文が見つかりません" });
  const result = await shipOrder(order, "admin", req.body && req.body.trackingNumber);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json(result);
});

function approveApplication(id) {
  const apps = readJson(APPS_FILE, []);
  const entry = apps.find((a) => a.id === id);
  if (!entry) return { error: "申込が見つかりません", status: 404 };
  if (entry.status !== "pending") return { error: "すでに処理済みです", status: 400 };

  const shops = readJson(SHOPS_FILE, []);
  let slug = slugify(entry.shopName);
  if (shops.some((s) => s.slug === slug)) slug = slug + "-" + Date.now().toString(36);

  const shop = {
    slug,
    name: entry.shopName,
    owner: entry.ownerName,
    genre: entry.genre,
    floor: entry.floor,
    tagline: entry.tagline,
    message: entry.message,
    color: "#1d2a4a",
    accent: "#c9a227",
    sellerName: entry.sellerName || entry.ownerName,
    publicEmail: "",
    contactEmail: entry.email,
    editKey: generateEditKey(),
    stripeAccountId: null,
    createdAt: new Date().toISOString(),
    products: [{ id: 1, name: entry.product.name, price: entry.product.price, description: entry.product.description, image: entry.product.image || "", createdAt: new Date().toISOString() }]
  };
  shops.push(shop);
  entry.status = "approved";
  writeJson(SHOPS_FILE, shops);
  writeJson(APPS_FILE, apps);
  return { ok: true, slug, entry, editKey: shop.editKey };
}

function rejectApplication(id) {
  const apps = readJson(APPS_FILE, []);
  const entry = apps.find((a) => a.id === id);
  if (!entry) return { error: "申込が見つかりません", status: 404 };
  if (entry.status !== "pending") return { error: "すでに処理済みです", status: 400 };
  entry.status = "rejected";
  writeJson(APPS_FILE, apps);
  return { ok: true, entry };
}

async function notifyApplicantApproved(req, entry, slug, editKey) {
  const url = `${baseUrlOf(req)}/shop.html?slug=${slug}`;
  const tenantUrl = `${baseUrlOf(req)}/tenant.html?slug=${slug}`;
  const keySection = editKey
    ? `\n\n【店主用の編集ページ】\n商品の追加・変更や、お店の紹介文の編集は、こちらのページからご自身で行えます。\n編集ページ: ${tenantUrl}\n編集キー: ${editKey}\n※編集キーはパスワードのようなものです。他の人に教えず、大切に保管してください。\n\n【出店者ガイド】\nお店の運営方法はこちらにまとめています。\n${baseUrlOf(req)}/guide.html`
    : "";
  await sendMail(entry.email,
    `【つどい百貨店】出店が承認されました｜${entry.shopName}`,
    `${entry.ownerName} 様\n\nつどい百貨店への出店申込ありがとうございました。\n内容を確認し、承認しました。あなたのお店ページができました。\n\nお店ページ: ${url}${keySection}\n\nつどい百貨店`);
}

async function notifyApplicantRejected(entry) {
  await sendMail(entry.email,
    `【つどい百貨店】出店申込について｜${entry.shopName}`,
    `${entry.ownerName} 様\n\nつどい百貨店への出店申込ありがとうございました。\n今回は出店を見送らせていただくことになりました。\nまたの機会にぜひお申し込みください。\n\nつどい百貨店`);
}

app.post("/api/admin/applications/:id/approve", requireAdmin, async (req, res) => {
  const result = approveApplication(req.params.id);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  await notifyApplicantApproved(req, result.entry, result.slug, result.editKey);
  res.json({ ok: true, slug: result.slug });
});

app.post("/api/admin/applications/:id/reject", requireAdmin, async (req, res) => {
  const result = rejectApplication(req.params.id);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  await notifyApplicantRejected(result.entry);
  res.json({ ok: true });
});

// ---- メール内リンクからの承認／見送り ----
app.get("/decide/:id", async (req, res) => {
  const { action, token } = req.query;
  const page = (title, body) => `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${title}｜つどい百貨店</title><style>body{font-family:serif;background:#faf6ee;color:#22304a;text-align:center;padding:60px 20px}a{color:#1d2a4a}</style></head><body><h1>${title}</h1><p>${body}</p><p><a href="/admin.html">管理画面を開く</a> ／ <a href="/">百貨店トップ</a></p></body></html>`;
  if (action !== "approve" && action !== "reject") {
    return res.status(400).send(page("リンクが正しくありません", "操作の指定が間違っています。"));
  }
  if (token !== signDecision(req.params.id, action)) {
    return res.status(403).send(page("リンクが無効です", "このリンクは使えません。管理画面から操作してください。"));
  }
  if (action === "approve") {
    const result = approveApplication(req.params.id);
    if (!result.ok) return res.status(result.status).send(page("処理できませんでした", result.error));
    await notifyApplicantApproved(req, result.entry, result.slug, result.editKey);
    return res.send(page("承認しました", `「${result.entry.shopName}」のお店ページができました。<br><a href="/shop.html?slug=${result.slug}">お店ページを見る</a>`));
  }
  const result = rejectApplication(req.params.id);
  if (!result.ok) return res.status(result.status).send(page("処理できませんでした", result.error));
  await notifyApplicantRejected(result.entry);
  return res.send(page("見送りました", `「${result.entry.shopName}」の出店申込を見送りました。`));
});

app.post("/api/admin/shops/:slug/products", requireAdmin, (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === req.params.slug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  const cleaned = cleanProductInput(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  const id = shop.products.length ? Math.max(...shop.products.map((p) => p.id)) + 1 : 1;
  shop.products.push({ id, ...cleaned, createdAt: new Date().toISOString() });
  writeJson(SHOPS_FILE, shops);
  res.status(201).json({ ok: true, id });
});

// 運営用：店舗一覧（編集キーの有無だけを返し、キー自体は返さない）
app.get("/api/admin/shops", requireAdmin, (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  res.json(shops.map((s) => ({
    slug: s.slug, name: s.name, owner: s.owner, floor: s.floor, genre: s.genre,
    contactEmail: s.contactEmail || "", productCount: (s.products || []).length,
    hasEditKey: Boolean(s.editKey)
  })));
});

// 運営用：店舗の登録メールを変更
app.post("/api/admin/shops/:slug/contact-email", requireAdmin, (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === req.params.slug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  const email = String((req.body || {}).email || "").trim();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: "メールアドレスの形式が正しくありません" });
  }
  shop.contactEmail = email;
  writeJson(SHOPS_FILE, shops);
  res.json({ ok: true, contactEmail: shop.contactEmail });
});

// 運営用：テナント編集キーの発行・再発行（再発行すると古いキーは使えなくなる）
app.post("/api/admin/shops/:slug/tenant-key", requireAdmin, (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === req.params.slug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  shop.editKey = generateEditKey();
  writeJson(SHOPS_FILE, shops);
  res.json({
    ok: true,
    editKey: shop.editKey,
    tenantUrl: `${baseUrlOf(req)}/tenant.html?slug=${shop.slug}`,
    contactEmail: shop.contactEmail || ""
  });
});

// 運営用：お店の削除（閉店処理）。注文履歴と申込記録は残る。
app.delete("/api/admin/shops/:slug", requireAdmin, (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === req.params.slug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  writeJson(SHOPS_FILE, shops.filter((s) => s.slug !== req.params.slug));
  console.log("[shop] 運営がお店を削除しました: " + shop.name + "（" + req.params.slug + "）");
  res.json({ ok: true, name: shop.name });
});

// ---- テナント（店主）自身の編集 ----
app.get("/api/tenant/:slug", requireTenant, (req, res) => {
  const s = req.tenantShop;
  res.json({
    slug: s.slug, name: s.name, owner: s.owner, genre: s.genre, floor: s.floor,
    tagline: s.tagline || "", message: s.message || "",
    sellerName: s.sellerName || "", publicEmail: s.publicEmail || "",
    sns: s.sns || { x: "", instagram: "", website: "" },
    color: s.color || "#1d2a4a",
    headerImage: s.headerImage || "", profileImage: s.profileImage || "",
    products: s.products || []
  });
});

app.put("/api/tenant/:slug", requireTenant, (req, res) => {
  const { tagline, message, color, headerImage, profileImage, sellerName, publicEmail, sns } = req.body || {};
  if (tagline !== undefined) req.tenantShop.tagline = String(tagline).slice(0, 120);
  if (message !== undefined) req.tenantShop.message = String(message).slice(0, 1000);
  if (sellerName !== undefined) req.tenantShop.sellerName = String(sellerName).trim().slice(0, 60);
  if (publicEmail !== undefined) {
    const em = String(publicEmail).trim().slice(0, 120);
    if (em && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) {
      return res.status(400).json({ error: "公開連絡先メールの形式が正しくありません" });
    }
    req.tenantShop.publicEmail = em;
  }
  if (color !== undefined) {
    if (!/^#[0-9a-fA-F]{6}$/.test(String(color))) {
      return res.status(400).json({ error: "色の形式が正しくありません" });
    }
    req.tenantShop.color = String(color).toLowerCase();
  }
  if (sns !== undefined) {
    const cleanUrl = (u) => {
      const v = String(u || "").trim().slice(0, 300);
      return /^https:\/\/[^\s]+$/.test(v) ? v : "";
    };
    req.tenantShop.sns = {
      x: cleanUrl(sns && sns.x),
      instagram: cleanUrl(sns && sns.instagram),
      website: cleanUrl(sns && sns.website)
    };
  }
  if (headerImage !== undefined) req.tenantShop.headerImage = cleanImage(headerImage);
  if (profileImage !== undefined) req.tenantShop.profileImage = cleanImage(profileImage);
  writeJson(SHOPS_FILE, req.allShops);
  res.json({ ok: true });
});

// テナント用：自分のお店の注文一覧
app.get("/api/tenant/:slug/orders", requireTenant, (req, res) => {
  const orders = readJson(ORDERS_FILE, []);
  res.json(orders.filter((o) => o.shopSlug === req.params.slug));
});

// テナント用：自分の注文を発送済みにする（購入者へ発送連絡メールが届く）
app.post("/api/tenant/:slug/orders/:orderId/ship", requireTenant, async (req, res) => {
  const orders = readJson(ORDERS_FILE, []);
  const order = orders.find((o) => o.id === req.params.orderId && o.shopSlug === req.params.slug);
  if (!order) return res.status(404).json({ error: "注文が見つかりません" });
  const result = await shipOrder(order, "tenant", req.body && req.body.trackingNumber);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json(result);
});

// テナント自身による閉店（撤退）：自分のお店を削除する。注文履歴は百貨店側に残る。
app.delete("/api/tenant/:slug", requireTenant, (req, res) => {
  const remaining = req.allShops.filter((s) => s.slug !== req.params.slug);
  writeJson(SHOPS_FILE, remaining);
  console.log("[shop] テナントが閉店しました: " + req.tenantShop.name + "（" + req.params.slug + "）");
  res.json({ ok: true });
});

app.post("/api/tenant/:slug/products", requireTenant, (req, res) => {
  const cleaned = cleanProductInput(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  const products = req.tenantShop.products || (req.tenantShop.products = []);
  const id = products.length ? Math.max(...products.map((p) => p.id)) + 1 : 1;
  products.push({ id, ...cleaned, createdAt: new Date().toISOString() });
  writeJson(SHOPS_FILE, req.allShops);
  res.status(201).json({ ok: true, id });
});

app.put("/api/tenant/:slug/products/:id", requireTenant, (req, res) => {
  const cleaned = cleanProductInput(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  const product = (req.tenantShop.products || []).find((p) => p.id === Number(req.params.id));
  if (!product) return res.status(404).json({ error: "商品が見つかりません" });
  Object.assign(product, cleaned);
  writeJson(SHOPS_FILE, req.allShops);
  res.json({ ok: true });
});

app.delete("/api/tenant/:slug/products/:id", requireTenant, (req, res) => {
  const before = (req.tenantShop.products || []).length;
  req.tenantShop.products = (req.tenantShop.products || []).filter((p) => p.id !== Number(req.params.id));
  if (req.tenantShop.products.length === before) {
    return res.status(404).json({ error: "商品が見つかりません" });
  }
  writeJson(SHOPS_FILE, req.allShops);
  res.json({ ok: true });
});

// ---- 催事（テーマ特集）：運営がテーマを決めて全店舗から商品をピックアップする ----
function cleanEventInput(body) {
  const { title, intro, color, image, items, published } = body || {};
  if (!title || !String(title).trim()) return { error: "催事のタイトルが必要です" };
  const cleanItems = (Array.isArray(items) ? items : [])
    .filter((i) => i && typeof i.shopSlug === "string" && Number.isFinite(Number(i.productId)))
    .slice(0, 60)
    .map((i) => ({ shopSlug: i.shopSlug, productId: Number(i.productId) }));
  return {
    title: String(title).trim().slice(0, 60),
    intro: String(intro || "").slice(0, 1000),
    color: /^#[0-9a-fA-F]{6}$/.test(String(color || "")) ? String(color).toLowerCase() : "#7f1d2e",
    image: cleanImage(image),
    items: cleanItems,
    published: Boolean(published)
  };
}

// 催事の商品を、現在のお店・商品データと結びつけて返す（消えた商品は除く）
function resolveEvent(ev, shops) {
  const items = [];
  for (const ref of ev.items || []) {
    const shop = shops.find((s) => s.slug === ref.shopSlug);
    if (!shop) continue;
    const product = (shop.products || []).find((p) => p.id === ref.productId);
    if (!product) continue;
    items.push({
      shopSlug: shop.slug, shopName: shop.name, shopColor: shop.color || "#1d2a4a", floor: shop.floor,
      product: { id: product.id, name: product.name, price: product.price, description: product.description || "", image: product.image || "" }
    });
  }
  return {
    id: ev.id, title: ev.title, intro: ev.intro || "", color: ev.color || "#7f1d2e",
    image: ev.image || "", published: Boolean(ev.published), createdAt: ev.createdAt, items
  };
}

app.get("/api/events", (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const events = readJson(EVENTS_FILE, []);
  res.json(events.filter((e) => e.published).map((e) => resolveEvent(e, shops)).reverse());
});

app.get("/api/events/:id", (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const ev = readJson(EVENTS_FILE, []).find((e) => e.id === req.params.id && e.published);
  if (!ev) return res.status(404).json({ error: "催事が見つかりません" });
  res.json(resolveEvent(ev, shops));
});

app.get("/api/admin/events", requireAdmin, (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  res.json(readJson(EVENTS_FILE, []).map((e) => resolveEvent(e, shops)).reverse());
});

app.post("/api/admin/events", requireAdmin, (req, res) => {
  const cleaned = cleanEventInput(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  const events = readJson(EVENTS_FILE, []);
  const ev = { id: "evt-" + Date.now().toString(36), createdAt: new Date().toISOString(), ...cleaned };
  events.push(ev);
  writeJson(EVENTS_FILE, events);
  res.status(201).json({ ok: true, id: ev.id });
});

app.put("/api/admin/events/:id", requireAdmin, (req, res) => {
  const cleaned = cleanEventInput(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  const events = readJson(EVENTS_FILE, []);
  const ev = events.find((e) => e.id === req.params.id);
  if (!ev) return res.status(404).json({ error: "催事が見つかりません" });
  Object.assign(ev, cleaned);
  writeJson(EVENTS_FILE, events);
  res.json({ ok: true });
});

app.delete("/api/admin/events/:id", requireAdmin, (req, res) => {
  const events = readJson(EVENTS_FILE, []);
  if (!events.some((e) => e.id === req.params.id)) {
    return res.status(404).json({ error: "催事が見つかりません" });
  }
  writeJson(EVENTS_FILE, events.filter((e) => e.id !== req.params.id));
  res.json({ ok: true });
});

// ---- 決済（店舗ごと） ----
app.post("/api/shops/:slug/create-checkout-session", async (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === req.params.slug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  const cart = (req.body && req.body.cart) || [];
  if (!Array.isArray(cart) || cart.length === 0) {
    return res.status(400).json({ error: "カートが空です" });
  }

  const lineItems = [];
  const itemsMeta = [];
  let total = 0;
  for (const item of cart) {
    const product = shop.products.find((p) => p.id === Number(item.id));
    if (!product) return res.status(400).json({ error: "商品が見つかりません: " + item.id });
    const qty = Math.max(1, Math.min(10, Number(item.quantity) || 1));
    if (typeof product.stock === "number" && product.stock < qty) {
      return res.status(400).json({ error: product.stock <= 0
        ? "「" + product.name + "」は売り切れです"
        : "「" + product.name + "」の在庫は残り" + product.stock + "点です" });
    }
    total += product.price * qty;
    itemsMeta.push({ id: product.id, name: product.name, qty, price: product.price });
    lineItems.push({
      price_data: {
        currency: "jpy",
        product_data: { name: product.name, description: product.description || undefined },
        unit_amount: product.price
      },
      quantity: qty
    });
  }

  if (!stripe) {
    return res.status(501).json({ error: "決済はまだ設定されていません（STRIPE_SECRET_KEY未設定）" });
  }
  const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get("host")}`;
  const memberEmail = String((req.body || {}).memberEmail || "").trim();
  const params = {
    payment_method_types: ["card"],
    customer_email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(memberEmail) ? memberEmail : undefined,
    line_items: lineItems,
    mode: "payment",
    success_url: `${baseUrl}/shop.html?slug=${shop.slug}&paid=1`,
    cancel_url: `${baseUrl}/shop.html?slug=${shop.slug}`,
    shipping_address_collection: { allowed_countries: ["JP"] },
    phone_number_collection: { enabled: true },
    metadata: {
      shop_slug: shop.slug,
      shop_name: shop.name,
      cart_summary: itemsMeta.map((i) => i.name + "×" + i.qty).join("、").slice(0, 480),
      items_json: JSON.stringify(itemsMeta).length <= 480 ? JSON.stringify(itemsMeta) : ""
    }
  };

  // テナントがStripe連携済みなら、売上はテナントへ・手数料は百貨店へ（Stripe Connect）
  if (shop.stripeAccountId) {
    params.payment_intent_data = { transfer_data: { destination: shop.stripeAccountId } };
    if (FEE_PERCENT > 0) {
      params.payment_intent_data.application_fee_amount = Math.floor(total * FEE_PERCENT / 100);
    }
  }

  try {
    const session = await stripe.checkout.sessions.create(params);
    res.json({ url: session.url });
  } catch (e) {
    res.status(500).json({ error: "決済セッションの作成に失敗しました" });
  }
});

// 応援チップ：店主70％・運営30％（決済手数料は別途Stripeが差し引く）
app.post("/api/shops/:slug/tip", async (req, res) => {
  const shops = readJson(SHOPS_FILE, []);
  const shop = shops.find((s) => s.slug === req.params.slug);
  if (!shop) return res.status(404).json({ error: "お店が見つかりません" });
  const amount = Math.floor(Number((req.body || {}).amount) || 0);
  if (amount < 100 || amount > 100000) return res.status(400).json({ error: "チップは100円から100,000円までです" });
  if (!stripe) return res.status(501).json({ error: "決済はまだ設定されていません" });
  const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get("host")}`;
  const returnTo = String((req.body || {}).returnTo || "").startsWith("/") ? String(req.body.returnTo) : "/shop.html?slug=" + shop.slug;
  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [{
        price_data: {
          currency: "jpy",
          product_data: { name: "応援チップ｜" + shop.name, description: "店主70％・百貨店の運営30％で分け合います" },
          unit_amount: amount
        },
        quantity: 1
      }],
      mode: "payment",
      success_url: baseUrl + returnTo + (returnTo.includes("?") ? "&" : "?") + "tip=thanks",
      cancel_url: baseUrl + returnTo,
      metadata: {
        type: "tip",
        shop_slug: shop.slug,
        shop_name: shop.name,
        supporter_name: String((req.body || {}).name || "").slice(0, 50),
        message: String((req.body || {}).message || "").slice(0, 400)
      }
    });
    res.json({ url: session.url });
  } catch (e) {
    res.status(500).json({ error: "決済セッションの作成に失敗しました" });
  }
});

initData()
  .catch((e) => {
    console.error("[db] 初期化に失敗しました: " + e.message + "（JSONファイル保存に切り替えて起動します）");
    USE_DB = false;
  })
  .finally(() => {
    app.listen(PORT, () => {
      console.log("つどい百貨店サーバー起動: port " + PORT + " / stripe: " + (stripe ? "設定済み" : "未設定") + " / 手数料: " + FEE_PERCENT + "%" + " / mail: " + (mailer || BREVO_API_KEY ? "設定済み（通知先: " + NOTIFY_EMAIL + "）" : "未設定") + " / webhook: " + (WEBHOOK_SECRET ? "設定済み" : "未設定") + " / data: " + (USE_DB ? "データベース" : "JSONファイル"));
    });
  });
