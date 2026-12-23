/* Egytech — إتمام دفعة Pi (Vercel Serverless Function)
   POST /api/pi/complete   { paymentId, txid }   + Authorization: Bearer <توكن المستخدم>

   الترتيب مقصود: بنكمّل الدفعة عند Pi الأول، وبعد ما Pi يقبل، بس، بنسجلها على الطلب.
   لو Pi رفض، الطلب ما بيتغيرش خالص — يعني مفيش دفعة وهمية بتتسجل.

   التسجيل مرة واحدة بس: مفتاح egytech:pay:<paymentId> بيتقفل بـ NX،
   فلو نفس الدفعة وصلت مرتين (إعادة إرسال أو onIncompletePaymentFound) ما بتتحسبش مرتين. */

const auth = require("../_auth");
const store = require("../_store");
const U = require("../_util");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return U.send(res, 405, { ok: false, error: "method_not_allowed" });

  const body = U.readBody(req);
  const paymentId = U.str(body.paymentId, 200);
  const txid = U.str(body.txid, 200);
  if (!paymentId || !txid) return U.send(res, 400, { ok: false, error: "missing_paymentId_or_txid" });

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

  /* الإتمام عند Pi */
  try {
    await piPost(key, "/payments/" + encodeURIComponent(paymentId) + "/complete", { txid: txid });
  } catch (e) {
    return U.send(res, 502, {
      ok: false,
      error: "complete_failed",
      message: String((e && e.message) || e).slice(0, 160)
    });
  }

  const meta = (pay.metadata && typeof pay.metadata === "object") ? pay.metadata : {};
  const orderId = U.str(body.orderId, 40) || U.str(meta.orderId, 40);
  if (!orderId) return U.send(res, 200, { ok: true, order: null, note: "no_order_linked" });

  const order = await store.getOrder(orderId);
  if (!order) return U.send(res, 200, { ok: true, order: null, note: "order_not_found" });
  if (order.uid !== user.uid) return U.send(res, 200, { ok: true, order: null, note: "not_your_order" });

  /* لو الدفعة اتسجلت قبل كده، بنرجّع الطلب زي ما هو */
  const first = await store.claimPayment(paymentId);
  if (!first) return U.send(res, 200, { ok: true, order: U.decorate(order), note: "already_recorded" });

  const amount = U.round2(pay.amount);
  if (!(amount > 0)) {
    await store.releasePayment(paymentId);
    return U.send(res, 400, { ok: false, error: "bad_amount" });
  }

  /* دفعة على تكلفة الإصلاح الجديد: بتتسجل على الشكوى، مش على حساب الطلب */
  const target = U.str(body.target, 20) || U.str(meta.target, 20);
  if (target === "complaint") {
    const cp = order.complaint;
    if (!cp) { await store.releasePayment(paymentId); return U.send(res, 409, { ok: false, error: "no_complaint" }); }
    cp.payments = Array.isArray(cp.payments) ? cp.payments : [];
    cp.payments.push({ paymentId: paymentId, kind: "pi", amount: amount, at: new Date().toISOString() });
    cp.paid = U.round2(U.round2(cp.paid || 0) + amount);
    const savedC = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: U.decorate(savedC) });
  }

  order.payments = Array.isArray(order.payments) ? order.payments : [];
  order.payments.push({
    paymentId: paymentId,
    txid: txid,
    amount: amount,
    at: new Date().toISOString()
  });
  order.paidPi = U.round2((Number(order.paidPi) || 0) + amount);

  const saved = await store.saveOrder(order);
  return U.send(res, 200, { ok: true, order: U.decorate(saved) });
};

async function piGet(key, paymentId) {
  const r = await fetch(auth.PI_BASE + "/payments/" + encodeURIComponent(paymentId), {
    headers: { Authorization: "Key " + key }
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("pi_" + r.status);
  return await r.json();
}

async function piPost(key, path, payload) {
  const r = await fetch(auth.PI_BASE + path, {
    method: "POST",
    headers: { Authorization: "Key " + key, "Content-Type": "application/json" },
    body: JSON.stringify(payload || {})
  });
  if (!r.ok) {
    let msg = "pi_" + r.status;
    try { const j = await r.json(); if (j && (j.message || j.error)) msg = String(j.message || j.error); } catch (e) {}
    throw new Error(msg);
  }
  return await r.json().catch(function () { return {}; });
}
