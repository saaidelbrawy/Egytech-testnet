/* Egytech — أدوات مشتركة بين دوال الـ API.
   ملف بيبدأ بـ _ مش بيتحوّل لدالة على Vercel، بيتعمل require عادي. */

function send(res, code, obj) {
  res.statusCode = code;
  try {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
  } catch (e) {}
  res.end(JSON.stringify(obj));
}

/* نص نضيف: من غير حروف تحكم، وبحد أقصى للطول */
function str(v, max) {
  if (v == null) return "";
  var s = String(v).replace(/[\u0000-\u001F\u007F]/g, " ").trim();
  if (max && s.length > max) s = s.slice(0, max);
  return s;
}

function round2(n) {
  var x = Number(n);
  if (!isFinite(x)) return 0;
  return Math.round(x * 100) / 100;
}

/* جسم الطلب: Vercel بيفك الـ JSON لوحده في req.body، وبنستقبل النص كمان */
function readBody(req) {
  var b = req && req.body;
  if (b && typeof b === "object" && !Buffer.isBuffer(b)) return b;
  if (Buffer.isBuffer(b)) { try { return JSON.parse(b.toString("utf8")); } catch (e) { return {}; } }
  if (typeof b === "string") { try { return JSON.parse(b); } catch (e) { return {}; } }
  return {};
}

function statusOf(o) {
  var total = Number(o && o.totalPi) || 0;
  var paid = round2((o && o.paidPi) || 0);
  var review = (o && o.review) || "new";
  if (o && o.cancelled) return "cancelled";
  if (review === "rejected") return "rejected";
  if (review !== "accepted") return "new";
  if (!(total > 0)) return "accepted";
  if (paid <= 0) return "priced";
  if (paid + 1e-9 < total) return "partial";
  return "paid";
}

/* الشكل اللي بيروح للمتصفح: الباقي والحالة محسوبين هنا، مش في المتصفح */
function decorate(o) {
  if (!o) return null;
  var total = Number(o.totalPi) || 0;
  var paid = round2(o.paidPi || 0);
  var out = {};
  for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) out[k] = o[k];
  out.totalPi = total > 0 ? round2(total) : null;
  out.paidPi = paid;
  out.remainingPi = total > 0 ? Math.max(0, round2(total - paid)) : 0;
  out.status = statusOf(o);
  out.stage = Math.max(0, Math.min(3, Number(o && o.stage) || 0));
  out.review = (o && o.review) || "new";
  /* الطلب بيقفل لما المالك يقفله، أو لما يوصل تسليم وفلوسه خلصت */
  out.closed = !!(o && o.closed) || (out.stage === 3 && total > 0 && paid + 1e-9 >= total);
  out.cancelled = !!(o && o.cancelled);
  out.canPrice = out.review === "accepted" && paid <= total;
  out.canPay = !out.closed && !out.cancelled && out.review === "accepted" && total > 0 && paid + 1e-9 < total;
  out.canCancel = !out.cancelled && !out.closed && out.stage < 3 && paid <= 0;
  out.overpaid = total > 0 && paid > total + 1e-9;
  return out;
}

module.exports = { send: send, str: str, round2: round2, readBody: readBody, statusOf: statusOf, decorate: decorate };
