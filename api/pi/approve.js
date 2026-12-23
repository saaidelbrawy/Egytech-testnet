/* Egytech — الموافقة على دفعة Pi (Vercel Serverless Function)
   POST /api/pi/approve   { paymentId, orderId? }   + Authorization: Bearer <توكن المستخدم>

   قبل أي موافقة السيرفر بيتأكد من:
   - مين اللي بيدفع (GET /v2/me بالتوكن)، وإن الدفعة بتاعته هو.
   - إن الطلب بتاعه، وإن المالك حدد له سعر.
   - إن مبلغ الدفعة (من Pi نفسه، مش من المتصفح) مش أكبر من الباقي عليه.

   المفتاح PI_API_KEY على السيرفر بس. مرجع Pi: platform_API.md
   GET /payments/{id} ، POST /payments/{id}/approve */

const auth = require("../_auth");
const store = require("../_store");
const U = require("../_util");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return U.send(res, 405, { ok: false, error: "method_not_allowed" });

  const body = U.readBody(req);
  const paymentId = U.str(body.paymentId, 200);
  if (!paymentId) return U.send(res, 400, { ok: false, error: "missing_paymentId" });

  const key = process.env.PI_API_KEY || "";
  if (!key) return U.send(res, 500, { ok: false, error: "pi_key_missing" });

  const user = await auth.whoami(req);
  if (!user) return U.send(res, 401, { ok: false, error: "not_signed_in" });

  if (!store.configured()) return U.send(res, 503, { ok: false, error: "storage_not_configured" });

  let pay = null;
  try { pay = await piGet(key, paymentId); } catch (e) {
    return U.send(res, 502, { ok: false, error: "pi_unreachable", message: String((e && e.message) || e).slice(0, 160) });
  }
  if (!pay) return U.send(res, 404, { ok: false, error: "payment_not_found" });
  if (pay.user_uid && String(pay.user_uid) !== user.uid) {
    return U.send(res, 403, { ok: false, error: "wrong_user" });
  }

  const amount = U.round2(pay.amount);
  if (!(amount > 0)) return U.send(res, 400, { ok: false, error: "bad_amount" });

  const meta = (pay.metadata && typeof pay.metadata === "object") ? pay.metadata : {};
  const orderId = U.str(body.orderId, 40) || U.str(meta.orderId, 40);
  if (!orderId) return U.send(res, 400, { ok: false, error: "missing_order" });

  const order = await store.getOrder(orderId);
  if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
  if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });

  /* دفعة على تكلفة الإصلاح الجديد في الشكوى: حساب مستقل، والطلب نفسه مقفول ومدفوع */
  const target = U.str(body.target, 20) || U.str(meta.target, 20);
  if (target === "complaint") {
    const cp = order.complaint;
    if (!cp) return U.send(res, 409, { ok: false, error: "no_complaint" });
    if (cp.free) return U.send(res, 409, { ok: false, error: "warranty_free" });
    if (cp.state && cp.state !== "accepted") return U.send(res, 409, { ok: false, error: "not_accepted" });
    const cprice = U.round2(cp.price);
    if (!(cprice > 0)) return U.send(res, 409, { ok: false, error: "no_price" });
    const cpaid = U.round2(cp.paid || 0);
    const crem = U.round2(cprice - cpaid);
    if (!(crem > 0)) return U.send(res, 409, { ok: false, error: "already_paid", remainingPi: 0 });
    if (amount > crem + 1e-9) {
      return U.send(res, 409, { ok: false, error: "over_balance", remainingPi: crem });
    }
    try {
      await piPost(key, "/payments/" + encodeURIComponent(paymentId) + "/approve");
    } catch (e) {
      return U.send(res, 502, { ok: false, error: "approve_failed", message: String((e && e.message) || e).slice(0, 160) });
    }
    return U.send(res, 200, { ok: true, amount: amount, remainingPi: crem, order: U.decorate(order) });
  }

  if (order.review === "rejected") return U.send(res, 409, { ok: false, error: "order_rejected" });
  const dcl = U.decorate(order);
  if (dcl.closed) return U.send(res, 409, { ok: false, error: "order_closed" });
  if (order.review !== "accepted") return U.send(res, 409, { ok: false, error: "not_accepted" });
  /* مفيش دفع قبل ما العميل يوافق على السعر: عرض مستني الرد أو مرفوض مش بيتدفع */
  if (!dcl.priceApproved) {
    return U.send(res, 409, { ok: false, error: "awaiting_approval", message: "The customer has not accepted this price yet." });
  }
  const total = U.round2(order.totalPi);
  if (!(total > 0)) {
    return U.send(res, 409, { ok: false, error: "no_price", message: "The owner has not set the price yet." });
  }
  const remaining = U.round2(total - U.round2(order.paidPi || 0));
  if (!(remaining > 0)) return U.send(res, 409, { ok: false, error: "already_paid", remainingPi: 0 });
  if (amount > remaining + 1e-9) {
    return U.send(res, 409, {
      ok: false,
      error: "over_balance",
      remainingPi: remaining,
      message: "The amount is more than what is left on this order."
    });
  }

  try {
    await piPost(key, "/payments/" + encodeURIComponent(paymentId) + "/approve");
  } catch (e) {
    return U.send(res, 502, {
      ok: false,
      error: "approve_failed",
      message: String((e && e.message) || e).slice(0, 160)
    });
  }

  return U.send(res, 200, { ok: true, amount: amount, remainingPi: remaining, order: U.decorate(order) });
};

async function piGet(key, paymentId) {
  const r = await fetch(auth.PI_BASE + "/payments/" + encodeURIComponent(paymentId), {
    headers: { Authorization: "Key " + key }
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("pi_" + r.status);
  return await r.json();
}

async function piPost(key, path) {
  const r = await fetch(auth.PI_BASE + path, {
    method: "POST",
    headers: { Authorization: "Key " + key, "Content-Type": "application/json" },
    body: JSON.stringify({})
  });
  if (!r.ok) {
    let msg = "pi_" + r.status;
    try { const j = await r.json(); if (j && (j.message || j.error)) msg = String(j.message || j.error); } catch (e) {}
    throw new Error(msg);
  }
  return await r.json().catch(function () { return {}; });
}
