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

/* الإجمالي الحالي: سعر الإصلاح + الشحن بعد ما العميل يوافق على سطر الشحن */
function effTotal(o) {
  var repair = round2(o && o.totalPi);
  var ship = round2(o && o.shipPi);
  var shipOk = !!(o && o.shipApproval && o.shipApproval.status === "approved");
  return round2(repair + (shipOk ? ship : 0));
}

function statusOf(o) {
  var total = effTotal(o);
  var paid = round2((o && o.paidPi) || 0);
  var review = (o && o.review) || "new";
  if (o && o.cancelled) return "cancelled";
  if (review === "rejected") return "rejected";
  if (review !== "accepted") return "new";
  if (!(total > 0)) return "accepted";
  /* السعر بيتعرض للعميل لحد ما يوافق عليه — والحالة دي بتظهر طول ما مفيش دفع */
  if (o && o.approval && o.approval.status === "pending" && paid <= 0) return "awaiting_approval";
  if (paid <= 0) return "priced";
  if (paid + 1e-9 < total) return "partial";
  return "paid";
}

/* الشكل اللي بيروح للمتصفح: الباقي والحالة محسوبين هنا، مش في المتصفح */
function decorate(o) {
  if (!o) return null;
  var repair = round2(o.totalPi);
  var ship = round2(o.shipPi);
  var shipOk = !!(o.shipApproval && o.shipApproval.status === "approved");
  var total = round2(repair + (shipOk ? ship : 0));
  var paid = round2(o.paidPi || 0);
  var out = {};
  for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) out[k] = o[k];
  /* سطرين الفلوس: الإصلاح والشحن. totalPi اللي بيروح للمتصفح هو الإجمالي الحالي */
  out.repairPi = repair > 0 ? repair : null;
  out.shipPi = ship > 0 ? ship : 0;
  out.shipApproved = shipOk;
  out.shipPending = !!(ship > 0 && o.shipApproval && o.shipApproval.status === "pending");
  /* الطلبات القديمة (قبل فيرجن ٥) ملهاش deliveryMode: بنستنتجه من نص طريقة التسليم */
  out.deliveryMode = (o.deliveryMode === "pickup" || o.deliveryMode === "branch")
    ? o.deliveryMode
    : ((!o.delivery || /المركز|branch|centre|center|drop/i.test(String(o.delivery))) ? "branch" : "pickup");
  out.deviceBack = !!o.deviceBack;
  out.deviceBackAt = o.deviceBackAt || null;
  out.complaints = Array.isArray(o.complaints) ? o.complaints.slice(-30) : [];
  out.totalPi = total > 0 ? round2(total) : null;
  out.paidPi = paid;
  out.remainingPi = total > 0 ? Math.max(0, round2(total - paid)) : 0;
  out.status = statusOf(o);
  out.stage = Math.max(0, Math.min(3, Number(o && o.stage) || 0));
  out.review = (o && o.review) || "new";
  /* الطلب بيقفل لما المالك يقفله، أو لما يتسلم وفلوسه تخلص والعميل يأكد الاستلام.
     الطلبات القديمة اللي ملهاش customerConfirmed بتفضل على القاعدة القديمة. */
  var hasConfirm = !!(o && Object.prototype.hasOwnProperty.call(o, "customerConfirmed"));
  var autoClose = out.stage === 3 && total > 0 && paid + 1e-9 >= total && (!hasConfirm || !!o.customerConfirmed);
  out.closed = !!(o && o.closed) || (!(o && o.forceOpen) && autoClose);
  out.cancelled = !!(o && o.cancelled);
  out.awaitingCustomer = !!(hasConfirm && !o.customerConfirmed && out.stage === 3 && !out.cancelled && !out.closed);
  out.customerConfirmed = hasConfirm ? !!o.customerConfirmed : true;
  out.canPrice = out.review === "accepted" && paid <= total;
  /* موافقة العميل على السعر: الطلبات القديمة اللي اتسعرت قبل القاعدة دي بتتحسب موافق عليها */
  out.approval = (o && o.approval) || null;
  out.thread = Array.isArray(o && o.thread) ? o.thread : [];
  out.approvalRejected = !!(out.approval && out.approval.status === "rejected");
  out.awaitingApproval = !!(out.approval && out.approval.status === "pending");
  out.priceApproved = !out.awaitingApproval && (!!(out.approval && out.approval.status === "approved") || (!out.approval && total > 0));
  /* مفيش دفع قبل ما العميل يوافق على السعر اللي المالك بعته */
  out.canPay = !out.closed && !out.cancelled && out.review === "accepted" && total > 0 && paid + 1e-9 < total && out.priceApproved;
  out.canApprove = !!(out.awaitingApproval && total > 0 && !out.cancelled);
  /* الإلغاء متاح لحد ما العميل يوافق على السعر (وقبل أي دفع) */
  out.canCancel = !out.cancelled && !out.closed && paid <= 0 && !out.priceApproved;
  out.deliveredAt = (o && o.deliveredAt) || null;
  out.customerHidden = !!(o && o.customerHidden);
  out.complaint = (o && o.complaint) || null;
  /* تكلفة الإصلاح الجديد في الشكوى: حساب مستقل تمامًا عن حساب الطلب */
  if (out.complaint) {
    var csrc = out.complaint, cp = {};
    for (var ck in csrc) if (Object.prototype.hasOwnProperty.call(csrc, ck)) cp[ck] = csrc[ck];
    cp.price = (cp.price === null || cp.price === undefined || cp.price === "") ? null : round2(cp.price);
    cp.paid = round2(cp.paid || 0);
    cp.remaining = (cp.price && cp.price > 0) ? Math.max(0, round2(cp.price - cp.paid)) : 0;
    cp.free = !!cp.free;
    cp.settled = !!(cp.free || (cp.price && cp.price > 0 && cp.paid + 1e-9 >= cp.price));
    cp.payments = Array.isArray(cp.payments) ? cp.payments : [];
    cp.messages = Array.isArray(cp.messages) ? cp.messages : [];
    cp.state = cp.state || (cp.free ? "free" : (cp.resolved ? "closed" : "open"));
    cp.awaiting = cp.state === "awaiting";
    cp.canAnswer = !!(cp.awaiting);
    cp.payable = !!(cp.state === "accepted" && cp.remaining > 0);
    out.complaint = cp;
  }
  var dms = out.deliveredAt ? Date.parse(out.deliveredAt) : 0;
  out.complaintWindowOpen = !!(dms && (Date.now() - dms) < 48 * 60 * 60 * 1000);
  /* الشكوى بتتفتح لكل تسليم: شكوى قديمة مقفولة مش بتمنع شكوى جديدة طول ما النافذة مفتوحة */
  out.liveComplaint = !!(out.complaint && !out.complaint.resolved);
  out.canComplain = !!(out.closed && out.complaintWindowOpen && !out.liveComplaint && !out.customerHidden);
  out.custLocked = !!(out.closed && !out.complaintWindowOpen && !out.liveComplaint);
  out.complaintsHistory = out.complaints.length;
  /* الشحن سطر لوحده، والعميل بيوافق عليه لوحده — والإجمالي بيزيد بس بعد موافقته */
  out.canApproveShip = !!(out.shipPending && !out.closed && !out.cancelled && !out.customerConfirmed);
  /* مدفوع بالكامل ومسلّم: المرحلة مقفولة ومفيش رجوع لورا */
  out.stageLocked = !!(out.stage === 3 && total > 0 && paid + 1e-9 >= total);
  out.canHide = !!(out.closed && !out.customerHidden);
  /* العميل مالوش أي زرار بعد ما الجهاز يتستلم، لحد ما الطلب يخلص */
  out.customerHasActions = !!(out.canCancel || out.canApprove);
  out.overpaid = total > 0 && paid > total + 1e-9;
  return out;
}

module.exports = { send: send, str: str, round2: round2, readBody: readBody, statusOf: statusOf, decorate: decorate, effTotal: effTotal };
