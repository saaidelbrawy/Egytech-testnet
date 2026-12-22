/* Egytech — دفعات تجريبية من التطبيق للمستخدم (A2U).

   TestNet بس. الفحص بيحصل قبل أي حاجة:
   1) PI_NETWORK لازم يكون testnet
   2) الهوست ما يكونش هوست المين نت ولا wrappers بتاعته
   3) بعد إنشاء الدفعة، لو السيرفر رجّع الشبكة مش "Pi Testnet" بنلغي الدفعة فورًا
   المالك بس يقدر يستخدمها، والـ seed بيتقري من البيئة وعمره ما بيترجع ولا بيتكتب في لوج.

   GET  /api/payout?action=list     آخر الدفعات + الحسابات اللي سجلت دخول + رصيد المحفظة
   POST /api/payout  {uid, amount}  ينشئ الدفعة، يوقعها ويبعت المعاملة، وبعدين يكملها */

const store = require("./_store");
const auth = require("./_auth");
const U = require("./_util");

const BUILD = "egytech-v11c-2026-12-23";
const MAX_AMOUNT = 100;
const TESTNET_NAME = "Pi Testnet";
const MAINNET_HOST = /(mainnet|\.pinet\.com$|^pinet\.com$)/i;

/* بنسمح للاختبارات تحط عميل Pi وهمي */
let piFactory = null;
function setPiFactory(fn) { piFactory = fn; }

/* اسم المتغير من غير شرطة سفلية، عشان ينفع يتبعت في الشات ويتنسخ.
   وبنقبل الاسم القديم كمان. */
function seedValue() {
  return String(process.env.PIWALLETSEED || process.env.PI_WALLET_SEED || "").trim();
}

function envProblem() {
  const flag = String(process.env.PI_NETWORK || "").trim().toLowerCase();
  if (flag !== "testnet") return { ok: false, error: "not_testnet_project", detail: "PI_NETWORK must be set to testnet" };
  if (!process.env.PI_API_KEY) return { ok: false, error: "pi_key_missing", detail: "PI_API_KEY is not set" };
  if (!seedValue()) return { ok: false, error: "wallet_seed_missing", detail: "PIWALLETSEED is not set" };
  return { ok: true };
}

function hostOf(req) {
  const h = (req && req.headers) || {};
  return String(h.host || h["x-forwarded-host"] || "").toLowerCase().split(",")[0].trim();
}

function guard(req) {
  const env = envProblem();
  if (!env.ok) return env;
  const host = hostOf(req);
  if (host && MAINNET_HOST.test(host)) {
    return { ok: false, error: "mainnet_blocked", detail: "this endpoint only runs on the testnet project", host: host };
  }
  return { ok: true, host: host };
}

function piCtor() {
  const m = require("pi-backend");
  const C = m && m.default ? m.default : m;
  if (typeof C !== "function") throw new Error("pi_backend_unavailable");
  return C;
}

function defaultPi() {
  const PiNetwork = piCtor();
  const StellarSdk = require("stellar-sdk");
  const pi = new PiNetwork(process.env.PI_API_KEY, seedValue());
  return { pi: pi, StellarSdk: StellarSdk };
}

function getPi() {
  if (piFactory) return piFactory();
  return defaultPi();
}

function safeMsg(e) {
  /* من غير أي تفاصيل ممكن تحتوي على الـ seed */
  const m = String((e && e.message) || e || "");
  let extra = "";
  try {
    const d = e && e.response && e.response.data;
    if (d) extra = typeof d === "string" ? d : JSON.stringify(d);
  } catch (e2) {}
  const out = (m + (extra ? " | " + extra : "")).slice(0, 400);
  if (/^S[A-Z0-9]{55}$/.test(out)) return "sdk_error";
  return out.replace(/S[A-Z0-9]{55}/g, "[seed]");
}

async function walletInfo(pi, StellarSdk) {
  const seed = seedValue();
  if (!seed) return { ok: false, error: "wallet_seed_missing" };
  let publicKey = "";
  try { publicKey = StellarSdk.Keypair.fromSecret(seed).publicKey(); } catch (e) { return { ok: false, error: "bad_wallet_seed" }; }
  try {
    const horizon = pi.getHorizonClient(TESTNET_NAME);
    const acct = await horizon.loadAccount(publicKey);
    const native = (acct.balances || []).filter(function (b) { return b.asset_type === "native"; })[0];
    return { ok: true, publicKey: publicKey, balance: native ? U.round2(native.balance) : 0 };
  } catch (e) {
    return { ok: true, publicKey: publicKey, balance: 0, warning: "wallet_not_funded_or_unreachable" };
  }
}

module.exports = async function handler(req, res) {
  const g = guard(req);
  if (!g.ok) return U.send(res, 403, Object.assign({ build: BUILD }, g));

  const user = await auth.whoami(req);
  if (!user) return U.send(res, 401, { ok: false, error: "not_signed_in", build: BUILD });
  if (!auth.isOwner(user)) return U.send(res, 403, { ok: false, error: "not_owner", build: BUILD });

  if (req.method === "GET") {
    const q = req.query || {};
    if (q.action === "list") {
      const payouts = await store.listPayouts(20);
      const users = await store.listUsers(20);
      let wallet = { ok: false };
      try {
        const c = getPi();
        wallet = await walletInfo(c.pi, c.StellarSdk);
      } catch (e) {
        wallet = { ok: false, error: safeMsg(e) };
      }
      return U.send(res, 200, { ok: true, build: BUILD, testnet: true, payouts: payouts, users: users, wallet: wallet });
    }
    return U.send(res, 400, { ok: false, error: "bad_request", build: BUILD });
  }

  if (req.method !== "POST") return U.send(res, 405, { ok: false, error: "method_not_allowed", build: BUILD });

  const body = U.readBody(req);
  const uid = U.str(body.uid, 80);
  const amount = U.round2(body.amount);
  if (!uid) return U.send(res, 400, { ok: false, error: "missing_uid", build: BUILD });
  if (!(amount > 0) || amount > MAX_AMOUNT) return U.send(res, 400, { ok: false, error: "bad_amount", build: BUILD });

  const steps = [];
  let client = null;
  try {
    client = getPi();
  } catch (e) {
    return U.send(res, 500, { ok: false, error: "sdk_unavailable", message: safeMsg(e), build: BUILD, steps: steps });
  }
  const pi = client.pi, StellarSdk = client.StellarSdk;

  let paymentId = "";
  let txid = "";
  try {
    /* 1) إنشاء الدفعة عند Pi (لسه مفيش أي معاملة على الشبكة) */
    paymentId = await pi.createPayment({
      amount: amount,
      memo: "Egytech test payout",
      metadata: { app: "egytech", kind: "test_payout", by: user.username || "owner" },
      uid: uid
    });
    steps.push({ step: "create", ok: true, paymentId: paymentId });

    /* 2) تأكيد الشبكة قبل أي توقيع أو إرسال */
    const dto = await pi.getPayment(paymentId);
    const net = String((dto && dto.network) || "");
    if (net !== TESTNET_NAME) {
      try { await pi.cancelPayment(paymentId); } catch (e) {}
      steps.push({ step: "network", ok: false, network: net });
      return U.send(res, 403, { ok: false, error: "not_testnet_payment", network: net, paymentId: paymentId, build: BUILD, steps: steps });
    }
    steps.push({ step: "network", ok: true, network: net });

    /* 3) رصيد المحفظة قبل الإرسال */
    const wallet = await walletInfo(pi, StellarSdk);
    const balance = wallet.ok ? Number(wallet.balance) : 0;
    if (!(balance >= amount)) {
      try { await pi.cancelPayment(paymentId); } catch (e) {}
      steps.push({ step: "balance", ok: false, balance: balance, needed: amount });
      return U.send(res, 409, { ok: false, error: "insufficient_balance", balance: balance, needed: amount, wallet: wallet.publicKey || "", build: BUILD, steps: steps });
    }
    steps.push({ step: "balance", ok: true, balance: balance });

    /* 4) توقيع وإرسال المعاملة */
    txid = await pi.submitPayment(paymentId);
    steps.push({ step: "submit", ok: true, txid: txid });

    /* 5) إكمال الدفعة */
    await pi.completePayment(paymentId, txid);
    steps.push({ step: "complete", ok: true });

    /* 6) قراءة أخيرة للتأكيد */
    const fin = await pi.getPayment(paymentId);
    const verified = !!(fin && fin.transaction && fin.transaction.verified);
    steps.push({ step: "verify", ok: verified, verified: verified });

    await store.addPayout({
      uid: uid,
      amount: amount,
      paymentId: paymentId,
      txid: txid,
      status: verified ? "verified" : "submitted",
      network: net,
      at: new Date().toISOString(),
      by: user.username || "owner"
    });

    return U.send(res, 200, {
      ok: verified, verified: verified, paymentId: paymentId, txid: txid,
      amount: amount, uid: uid, build: BUILD, steps: steps
    });
  } catch (e) {
    const msg = safeMsg(e);
    if (paymentId) { try { await pi.cancelPayment(paymentId); } catch (e2) {} }
    await store.addPayout({
      uid: uid, amount: amount, paymentId: paymentId || "", txid: txid || "",
      status: "failed", error: msg, at: new Date().toISOString(), by: user.username || "owner"
    });
    steps.push({ step: "error", ok: false, message: msg });
    return U.send(res, 502, { ok: false, error: "payout_failed", message: msg, paymentId: paymentId, build: BUILD, steps: steps });
  }
};

module.exports.__setPiFactory = setPiFactory;
module.exports.BUILD = BUILD;
