/* Egytech — طلبات العملاء (Vercel Serverless Function)

   GET  /api/orders?action=session      مين المستخدم الحالي، وهل هو المالك
   GET  /api/orders?scope=mine          طلبات المستخدم الحالي
   GET  /api/orders?scope=all           كل الطلبات — للمالك بس
   GET  /api/orders?id=EG-XXXXXX        طلب واحد (صاحبه أو المالك)
   POST /api/orders  {action:"create", order:{...}, reqId}  إنشاء طلب (reqId بيمنع التكرار لو اتبعت مرتين)
   POST /api/orders  {action:"price", id, totalPi}      المالك بيحدد الإجمالي
   POST /api/orders  {action:"archive", id, archived}   المالك بيأرشف الطلب (بيختفي من لوحته بس)
   POST /api/orders  {action:"archiveDone"}             أرشفة كل الطلبات اللي نافذة الشكوى بتاعتها خلصت
   GET  /api/orders?scope=all&archived=1                الطلبات المؤرشفة (المالك بس)
   POST /api/orders  {action:"approve", id}             موافقة العميل على السعر
   POST /api/orders  {action:"hide", id}                العميل بيشيل طلب مكتمل من عنده (على السيرفر)
   POST /api/orders  {action:"complain", id, text}      شكوى بعد التسليم (٤٨ ساعة من وقت التسليم)

   الهوية من سيرفر Pi بالتوكن، والمبلغ المدفوع بيتحسب من دفعات Pi بس،
   ومفيش أي قيمة جاية من المتصفح بتحدد السعر ولا المدفوع. */

const store = require("./_store");
const auth = require("./_auth");
const U = require("./_util");

/* علامة النسخة: بترجع في ردود السيرفر عشان نتأكد من بره أي نسخة شغالة */
const BUILD = "egytech-v8t-2026-12-26";

const MAX_PER_USER = 30;
const MAX_TOTAL = 100000;

module.exports = async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return U.send(res, 405, { ok: false, error: "method_not_allowed", build: BUILD });
  }
  if (!store.configured()) {
    return U.send(res, 503, {
      ok: false,
      error: "storage_not_configured",
      build: BUILD,
      message: "Server storage is not set up yet. Add the Upstash Redis integration in Vercel."
    });
  }

  const user = await auth.whoami(req);
  if (!user) return U.send(res, 401, { ok: false, error: "not_signed_in", build: BUILD });

  try {
    if (req.method === "GET") return await onGet(req, res, user);
    return await onPost(req, res, user);
  } catch (e) {
    return U.send(res, 500, {
      ok: false,
      error: "server_error",
      message: String((e && e.message) || e).slice(0, 200)
    });
  }
};

async function onGet(req, res, user) {
  const q = req.query || {};
  const owner = auth.isOwner(user);

  if (q.action === "session") {
    /* بنسجل الحسابات اللي بتدخل، عشان المالك يلاقي uid بتاعهم في شاشة تجربة الدفع */
    try { await store.recordUser(user.uid, user.username); } catch (e) {}
    return U.send(res, 200, { ok: true, signedIn: true, uid: user.uid, username: user.username || "", owner: owner, build: BUILD });
  }

  if (q.scope === "all") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const wantArchived = q.archived === "1" || q.archived === true;
    const orders = realOrders(await store.listOrders(200));
    /* الرصيد بيتخصم قبل العرض، فأي طلب أو شكوى متبقيها مغطى بالرصيد بتتقفل على طول */
    await settleCredits(orders, null);
    /* المؤرشف بيختفي من لوحة المالك، وبيظهر بس في عرض المؤرشفة */
    const list = orders.filter(function (o) { return !!o.archived === wantArchived; });
    /* رصيد كل عميل من سجله المخزّن، عشان الشاشة تعرض المتاح الحقيقي */
    const leftBy = {};
    for (const u of Object.keys(list.reduce(function (m, o) { if (o && o.uid) m[o.uid] = 1; return m; }, {}))) {
      leftBy[u] = creditLeftTotal(await loadCredit(u));
    }
    return U.send(res, 200, { ok: true, archived: wantArchived,
      orders: list.map(function (o) { const d = decorateOrder(o); d.creditLeft = leftBy[o.uid] || 0; return d; }) });
  }

  if (q.scope === "mine") {
    const orders = realOrders(await store.listOrders(200));
    await settleCredits(orders, user.uid);
    /* الطلب الملغي بيختفي من قايمة العميل */
    /* الملغي وكل اللي العميل شاله من عنده بيختفوا من قايمته */
    const mine = orders.filter(function (o) { return o && o.uid === user.uid && !o.cancelled && !o.customerHidden; });
    const left = creditLeftTotal(await loadCredit(user.uid));
    return U.send(res, 200, { ok: true, orders: mine.map(function (o) { const d = decorateOrder(o); d.creditLeft = left; return d; }) });
  }

  if (q.id) {
    let order = await store.getOrder(U.str(q.id, 40));
    if (!order || isCreditRec(order)) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (!owner && order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    /* التسوية على القراءة: قفل + قراءة حديثة + خصم، بس للسعر اللي العميل وافق عليه.
       السعر اللي لسه مستني موافقة ما بيلمسش الرصيد */
    await applyCredit(order, null, "credit");
    const dOne = decorateOrder(order);
    dOne.creditLeft = creditLeftTotal(await loadCredit(order.uid));
    return U.send(res, 200, { ok: true, order: dOne });
  }

  return U.send(res, 400, { ok: false, error: "bad_request" });
}

/* إضافة رسالة لخيط الطلب مع منع التكرار: دوسة زرار مرتين بتبعت نفس الرسالة
   في نفس اللحظة، وكانت بتتسجل مرتين في الخيط. */
function pushThread(order, entry) {
  order.thread = Array.isArray(order.thread) ? order.thread : [];
  const last = order.thread[order.thread.length - 1];
  if (last && last.by === entry.by && String(last.text || "") === String(entry.text || "")
      && Math.abs(new Date(last.at || 0).getTime() - new Date(entry.at || 0).getTime()) < 5000) {
    return false;
  }
  order.thread.push(entry);
  return true;
}
/* العميل وافق على سعر قبل كده؟ (مش مجرد إن آخر حالة موافقة) */
function wasPriceAgreed(o) {
  if (!o) return false;
  if (o.priceApprovedAt) return true;
  const ap = o.approval;
  if (ap && ap.status === "approved") return true;
  /* رفض تعديل سعر على طلب متسعر: السعر القديم لسه ساري */
  if (ap && ap.status === "rejected" && ap.askedRepairPi !== undefined && U.round2(o.totalPi || 0) > 0) return true;
  return false;
}
/* كل رد بيعدي من هنا: تعديل السعر المرفوض ما بيخرّجش الطلب من كونه متسعر */
function decorateOrder(o) {
  const d = U.decorate(o);
  if (!d) return d;
  if (d.approvalRejected && wasPriceAgreed(o)) {
    d.priceApproved = true;
    d.awaitingApproval = false;
    d.canCancel = false;
  }
  return d;
}
async function onPost(req, res, user) {
  const body = U.readBody(req);
  const action = U.str(body.action, 20);
  const owner = auth.isOwner(user);

  if (action === "create") {
    const src = (body.order && typeof body.order === "object") ? body.order : {};

    /* نفس الطلب لو اتبعت مرتين بنفس التوكن بيرجع نفس الطلب، مش طلب جديد */
    const reqId = U.str(body.reqId, 64);
    const reqKey = reqId ? (user.uid + ":" + reqId) : "";
    if (reqKey) {
      const seen = await store.getRequest(reqKey);
      if (seen && seen !== "pending") {
        const old = await store.getOrder(seen);
        if (old) return U.send(res, 200, { ok: true, order: decorateOrder(old), deduped: true });
      }
      if (seen === "pending") return U.send(res, 409, { ok: false, error: "duplicate_in_flight" });
      const claimed = await store.claimRequest(reqKey, 600);
      if (!claimed) {
        const seen2 = await store.getRequest(reqKey);
        if (seen2 && seen2 !== "pending") {
          const old2 = await store.getOrder(seen2);
          if (old2) return U.send(res, 200, { ok: true, order: decorateOrder(old2), deduped: true });
        }
        return U.send(res, 409, { ok: false, error: "duplicate_in_flight" });
      }
    }
    const all = realOrders(await store.listOrders(500));
    const mine = all.filter(function (o) { return o && o.uid === user.uid; });
    if (mine.length >= MAX_PER_USER) return U.send(res, 429, { ok: false, error: "too_many_orders" });

    const order = {
      uid: user.uid,
      username: user.username || "",
      name: U.str(src.name, 80),
      phone: U.str(src.phone, 30),
      device: U.str(src.device, 120),
      service: U.str(src.service, 80),
      fault: U.str(src.fault, 400),
      delivery: U.str(src.delivery, 40),
      address: U.str(src.address, 200),
      note: U.str(src.note, 300),
      lang: U.str(src.lang, 2) === "en" ? "en" : "ar",
      review: "new",
      stage: 0,
      reviewedAt: null,
      reviewedBy: null,
      totalPi: null,
      paidPi: 0,
      closed: false,
      closedAt: null,
      customerConfirmed: false,
      forceOpen: false,
      cancelled: false,
      cancelledAt: null,
      payments: [],
      /* سعر الإصلاح في totalPi، والشحن في shipPi وبيتحسب في الإجمالي بعد ما العميل يوافق عليه */
      shipPi: 0,
      shipApproval: null,
      deliveryMode: (src.deliveryMode === "pickup") ? "pickup" : "branch",
      deviceBack: false,
      deviceBackAt: null,
      complaints: []
    };
    if (!order.name || !order.phone) return U.send(res, 400, { ok: false, error: "missing_contact" });
    /* رقم الموبايل: ١١ رقم ويبدأ بـ 010 أو 011 أو 012 أو 015 — الفحص هنا على السيرفر، مش في الصفحة بس */
    const phoneDigits = String(order.phone).replace(/[^\d]/g, "");
    if (!/^(010|011|012|015)\d{8}$/.test(phoneDigits)) {
      return U.send(res, 400, { ok: false, error: "bad_phone", message: "رقم الموبايل لازم ١١ رقم ويبدأ بـ 010 أو 011 أو 012 أو 015" });
    }
    order.phone = phoneDigits;
    /* طريقة التسليم: اللي جاي من الصفحة، أو من نص التسليم لو الطلب جاي من نسخة قديمة */
    if (src.deliveryMode !== "pickup" && src.deliveryMode !== "branch") {
      order.deliveryMode = (!order.delivery || /المركز|branch|centre|center|drop/i.test(String(order.delivery))) ? "branch" : "pickup";
    }
    /* العنوان: ١٠ حروف على الأقل، عشان النقط والكلام الفاضي ما يعدّيش */
    const addrClean = String(order.address || "").replace(/\s+/g, " ").trim();
    if (addrClean.length < 10) {
      return U.send(res, 400, { ok: false, error: "bad_address", message: "اكتب عنوان واضح، ١٠ حروف على الأقل" });
    }
    order.address = addrClean;

    const saved = await store.createOrder(order);
    if (reqKey) await store.setRequest(reqKey, saved.id, 600);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  if (action === "price") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const total = U.round2(body.totalPi);
    const shipRaw = body.shipPi;
    const ship = (shipRaw === undefined || shipRaw === null || shipRaw === "") ? 0 : U.round2(shipRaw);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!(total > 0) || total > MAX_TOTAL) return U.send(res, 400, { ok: false, error: "bad_price" });
    if (ship < 0 || ship > MAX_TOTAL) return U.send(res, 400, { ok: false, error: "bad_ship" });

    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.review === "rejected") return U.send(res, 409, { ok: false, error: "order_rejected" });
    if (order.review !== "accepted") return U.send(res, 409, { ok: false, error: "not_accepted" });
    const paid = U.round2(order.paidPi || 0);
    /* المدفوع ما يبقاش أكبر من الإجمالي الجديد: إصلاح + شحن لو الشحن موافق عليه أصلاً */
    const shipOkNow = !!(order.shipApproval && order.shipApproval.status === "approved");
    const newEff = U.round2(total + (shipOkNow ? ship : 0));
    if (paid > newEff + 1e-9) {
      return U.send(res, 409, { ok: false, error: "price_below_paid", paidPi: paid });
    }

    /* السعر اللي العميل وافق عليه هو المُلزم. أي تغيير بعده مش بينفذ على طول:
       الطلب بيرجع «بانتظار موافقة العميل»، والمبلغ القديم هو اللي بيفضل سارٍ
       (totalPi و shipPi ما بيتلمسوش) لحد ما العميل يوافق على الجديد. */
    const prevAppr = order.approval;
    /* «متفق عليه» مش معناها إن آخر حالة موافقة، لأن الرفض بيسيب الطلب متسعر.
       العلامة الحقيقية إن العميل وافق على سعر قبل كده (priceApprovedAt أو موافقة سارية). */
    const wasApproved = !!(order.priceApprovedAt || (prevAppr && prevAppr.status === "approved"));
    const atPrice = new Date().toISOString();
    const byPrice = user.username || "owner";
    const shipApprovedNow = !!(order.shipApproval && order.shipApproval.status === "approved");
    const sameAsBinding = (U.round2(order.totalPi || 0) === total) && (U.round2(order.shipPi || 0) === ship);
    if (wasApproved && !sameAsBinding) {
      /* التعديل على سعر الإصلاح بس: الشحن اللي العميل وافق عليه بيفضل زي ما هو */
      order.pendingPrice = {
        repairPi: total,
        fromRepairPi: U.round2(order.totalPi || 0),
        totalPi: total,
        shipPi: ship,
        fromTotalPi: U.round2(order.totalPi || 0),
        fromShipPi: U.round2(order.shipPi || 0),
        at: atPrice,
        by: byPrice
      };
      order.priceChange = null;
      order.priceReject = null;
      order.approval = {
        status: "pending",
        totalPi: total,
        requestedAt: prevAppr.at || null,
        at: atPrice,
        by: byPrice,
        isChange: true,
        bindingTotalPi: U.round2(order.totalPi || 0)
      };
    } else if (!wasApproved) {
      order.totalPi = total;
      order.shipPi = ship;
      order.pendingPrice = null;
      order.approval = { status: "pending", totalPi: total, at: atPrice, by: byPrice };
      if (ship > 0) {
        const prevShip = order.shipApproval;
        const same = !!(prevShip && prevShip.status === "approved" && U.round2(prevShip.shipPi || 0) === ship);
        if (!same) order.shipApproval = { status: "pending", shipPi: ship, at: atPrice, by: byPrice };
      } else {
        order.shipApproval = null;
      }
    } else {
      /* نفس السعر المتفق عليه: مفيش أي تغيير في الموافقة */
      order.totalPi = total;
      order.shipPi = ship;
      order.pendingPrice = null;
    }
    void shipApprovedNow;
    if (!(Number(order.stage) > 0)) order.stage = 1;
    order.pricedAt = new Date().toISOString();
    order.pricedBy = user.username || "owner";
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* إلغاء الطلب — العميل لطلبه، وبس وهو لسه في إيده */
  if (action === "cancel") {
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    if (order.cancelled) return U.send(res, 200, { ok: true, order: decorateOrder(order) });
    /* الإلغاء متاح لحد ما العميل يوافق على السعر */
    if (decorateOrder(order).priceApproved) return U.send(res, 409, { ok: false, error: "price_approved" });
    if (order.closed) return U.send(res, 409, { ok: false, error: "order_closed" });
    if (U.round2(order.paidPi || 0) > 0) return U.send(res, 409, { ok: false, error: "has_payments" });
    order.cancelled = true;
    order.cancelledAt = new Date().toISOString();
    order.cancelledBy = "customer";
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* موافقة العميل على السعر */
  if (action === "approve") {
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    if (order.cancelled) return U.send(res, 409, { ok: false, error: "cancelled" });
    if (!order.approval || order.approval.status !== "pending") {
      return U.send(res, 409, { ok: false, error: "not_pending" });
    }
    applyPendingPrice(order);
    order.approval = {
      status: "approved",
      totalPi: U.round2(order.totalPi),
      requestedAt: order.approval.at || null,
      at: new Date().toISOString(),
      by: user.username || ""
    };
    order.priceApprovedAt = new Date().toISOString();
    /* السعر بقى مُلزم: رصيد العميل بيتخصم منه على طول.
       بنحفظ الموافقة الأول عشان الخصم يقرا نسخة السيرفر اللي فيها الموافقة. */
    await store.saveOrder(order);
    await applyCredit(order, null, "credit");
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* موافقة العميل على سطر الشحن لوحده — الإجمالي بيبقى إصلاح + شحن */
  if (action === "approveShip") {
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    if (order.cancelled) return U.send(res, 409, { ok: false, error: "cancelled" });
    const dNow = decorateOrder(order);
    if (dNow.closed || order.customerConfirmed) return U.send(res, 409, { ok: false, error: "order_closed" });
    if (!order.shipApproval || order.shipApproval.status !== "pending") {
      return U.send(res, 200, { ok: true, order: dNow });
    }
    const at = new Date().toISOString();
    order.shipApproval = { status: "approved", shipPi: U.round2(order.shipPi), requestedAt: order.shipApproval.at || null, at: at, by: user.username || "" };
    await store.saveOrder(order);
    await applyCredit(order, at, "credit");
    order.thread = Array.isArray(order.thread) ? order.thread : [];
    order.thread.push({ by: "customer", text: "موافق على الشحن", at: at });
    const savedShip = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(savedShip) });
  }

  /* العميل بيشيل طلب مكتمل من عنده — على السيرفر، مش على الجهاز */
  if (action === "hide") {
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    if (!decorateOrder(order).closed) return U.send(res, 409, { ok: false, error: "not_completed" });
    order.customerHidden = true;
    order.customerHiddenAt = new Date().toISOString();
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* شكوى بعد التسليم — العميل، وفي أول ٤٨ ساعة من وقت التسليم بس */
  if (action === "complain") {
    const id = U.str(body.id, 40);
    const text = U.str(body.text, 600);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!text) return U.send(res, 400, { ok: false, error: "missing_text" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    const d = decorateOrder(order);
    if (!d.closed) return U.send(res, 409, { ok: false, error: "not_completed" });
    if (!d.complaintWindowOpen) return U.send(res, 409, { ok: false, error: "window_closed" });
    /* شكوى قديمة مفتوحة: بنرجّعها زي ما هي. مقفولة: بتتحفظ في التاريخ وبتتفتح شكوى جديدة */
    if (order.complaint && !order.complaint.resolved) return U.send(res, 200, { ok: true, order: d });
    if (order.complaint && order.complaint.resolved) {
      order.complaints = Array.isArray(order.complaints) ? order.complaints : [];
      order.complaints.push(order.complaint);
    }
    /* كل شكوى بتبدأ من الصفر: استلام الجهاز بعدين فحص، حتى لو دي الشكوى التانية
       أو التالتة على نفس الطلب — مفيش أي حاجة بتتسجل لوحدها. */
    order.complaint = {
      text: text,
      at: new Date().toISOString(),
      by: user.username || "",
      deliveryAt: order.deliveredAt || null,
      receivedAt: null,
      receivedBy: null,
      inspectedAt: null,
      inspectedBy: null,
      partPrice: null,
      partState: null,
      partPaid: 0
    };
    /* الجهاز رجع للمركز من جديد: العلامة دي بتتسجل لما المالك يدوس «استلام» في الشكوى الجديدة */
    order.deviceBack = false;
    order.deviceBackAt = null;
    order.deviceBackBy = null;
    order.forceOpen = false;
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* تكلفة الإصلاح الجديد في الشكوى — المالك بس. رقم مستقل عن حساب الطلب */
  if (action === "complaintPrice") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const total = U.round2(body.totalPi);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!(total > 0) || total > MAX_TOTAL) return U.send(res, 400, { ok: false, error: "bad_price" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    const cp = order.complaint;
    if (!cp) return U.send(res, 409, { ok: false, error: "no_complaint" });
    /* الشكوى لازم تكون عدّت استلام وفحص الأول */
    const gate = complaintGate(cp);
    if (gate) return U.send(res, 409, { ok: false, error: gate });
    /* الإصلاح مجاني وطلع محتاج قطعة غيار: التكلفة دي طلب موافقة لوحده،
       والإصلاح نفسه بيفضل مجاني زي ما هو. */
    if (cp.free) {
      cp.partPrice = total;
      cp.partState = "awaiting";
      cp.partAt = new Date().toISOString();
      cp.partBy = user.username || "owner";
      const savedPart = await store.saveOrder(order);
      return U.send(res, 200, { ok: true, order: decorateOrder(savedPart), part: true });
    }
    /* السعر اللي العميل وافق عليه هو المُلزم. تغييره بعد الموافقة مش بينفذ على طول:
       بيتسجل كطلب تعديل، والشكوى بترجع «بانتظار موافقة العميل»، والمبلغ القديم
       هو اللي بيفضل سارٍ (المتبقي، قفل الشكوى، الرصيد، والسجل كلهم بيقروا cp.price). */
    const agreedCmp = (cp.state === "accepted") || U.round2(cp.paid || 0) > 0;
    const bindingCmp = U.round2(cp.price);
    const atCmp = new Date().toISOString();
    const byCmp = user.username || "owner";
    if (agreedCmp && U.round2(total) !== bindingCmp) {
      cp.pendingPrice = {
        price: U.round2(total),
        fromPrice: bindingCmp,
        at: atCmp,
        by: byCmp
      };
      cp.state = "awaiting";
      cp.changeAt = atCmp;
      cp.changeBy = byCmp;
      cp.messages = Array.isArray(cp.messages) ? cp.messages : [];
      cp.messages.push({ by: "owner", text: "طلب تعديل تكلفة الإصلاح لـ " + U.round2(total) + " Pi، بانتظار موافقة العميل.", at: atCmp, kind: "priceChange" });
      const savedPend = await store.saveOrder(order);
      return U.send(res, 200, { ok: true, order: decorateOrder(savedPend), pending: true });
    }
    cp.price = total;
    cp.free = false;
    cp.pendingPrice = null;
    cp.pricedAt = atCmp;
    cp.pricedBy = byCmp;
    if (cp.state !== "accepted") cp.state = "awaiting";
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* عرض على العميل في الطلب: رسالة مكتوبة + السعر — المالك بس */
  if (action === "offer") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const text = U.str(body.text, 600);
    const total = U.round2(body.totalPi);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!text) return U.send(res, 400, { ok: false, error: "missing_text" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.review !== "accepted") return U.send(res, 409, { ok: false, error: "not_accepted" });
    if (order.cancelled) return U.send(res, 409, { ok: false, error: "cancelled" });
    /* الرسالة نص بس، دايمًا: السعر بيتحدد من خانة «سعر الإصلاح» وبزرار «احفظ السعر»
       (اللي بيروح كطلب موافقة لو السعر اتفق عليه قبل كده). الرسالة ما بتلمسش
       الإجمالي ولا المدفوع ولا حالة الموافقة، ومفيش أي رقم جاي معاها. */
    void total;
    pushThread(order, { by: "owner", text: text, at: new Date().toISOString() });
    const savedMsg = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(savedMsg), textOnly: true });
  }

  /* العميل بيسجل إنه دفع: ده ادعاء، والمالك بس اللي بيأكده */
  if (action === "claimPayment") {
    const id = U.str(body.id, 40);
    const amount = U.round2(body.amount);
    const target = body.target === "complaint" ? "complaint" : "order";
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!(amount > 0) || amount > MAX_TOTAL) return U.send(res, 400, { ok: false, error: "bad_amount" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    if (order.cancelled) return U.send(res, 409, { ok: false, error: "cancelled" });
    if (target === "complaint") {
      const cp = order.complaint;
      if (!cp) return U.send(res, 409, { ok: false, error: "no_complaint" });
      const cprice = complaintTotal(cp);
      if (!(cprice > 0)) return U.send(res, 409, { ok: false, error: "no_price" });
      /* مفيش رفض لدفعة زيادة: بتتسجل وبتتحسب رصيد للعميل */
      void complaintDue(order);
    } else {
      const total = U.effTotal(order);
      if (!(total > 0)) return U.send(res, 409, { ok: false, error: "no_price" });
      /* رفض تعديل سعر مش رفض للطلب: السعر القديم لسه ساري والعميل يقدر يدفع.
         الرفض بيمنع الدفع بس لو الطلب عمره ما اتفق على سعر. */
      if (order.approval && order.approval.status === "rejected" && !wasPriceAgreed(order)) {
        return U.send(res, 409, { ok: false, error: "not_accepted" });
      }
      /* الدفعة الزيادة مقبولة: بتتسجل «دفعة زائدة» وبتتحسب رصيد للعميل */
      void total;
    }
    order.claims = Array.isArray(order.claims) ? order.claims : [];
    const at = new Date().toISOString();
    order.claims.push({
      id: "cl" + at.replace(/[^0-9]/g, "").slice(-9) + Math.random().toString(36).slice(2, 5),
      amount: amount,
      target: target,
      status: "pending",
      at: at,
      by: user.username || ""
    });
    const savedClaim = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(savedClaim) });
  }

  /* المالك بيأكد الدفعة اللي العميل قال إنه دفعها، أو بيرفضها */
  if (action === "confirmPayment") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const claimId = U.str(body.claimId, 40);
    const decision = body.decision === "reject" ? "reject" : "accept";
    if (!id || !claimId) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    order.claims = Array.isArray(order.claims) ? order.claims : [];
    const claim = order.claims.filter(function (c) { return c && c.id === claimId; })[0];
    if (!claim) return U.send(res, 404, { ok: false, error: "claim_not_found" });
    if (claim.status !== "pending") return U.send(res, 409, { ok: false, error: "not_pending" });
    const at = new Date().toISOString();
    if (decision === "reject") {
      claim.status = "rejected";
      claim.decidedAt = at;
      claim.decidedBy = user.username || "owner";
      const savedRej = await store.saveOrder(order);
      return U.send(res, 200, { ok: true, order: decorateOrder(savedRej) });
    }
    const amount = U.round2(claim.amount);
    if (claim.target === "complaint") {
      const cp = order.complaint;
      if (!cp) return U.send(res, 409, { ok: false, error: "no_complaint" });
      const ctotal = complaintTotal(cp);
      const cpaid = U.round2(cp.paid || 0);
      const cover = ctotal > 0 ? Math.max(0, U.round2(amount - Math.max(0, U.round2(ctotal - cpaid)))) : U.round2(amount);
      cp.payments = Array.isArray(cp.payments) ? cp.payments : [];
      cp.payments.push({ kind: cover > 0 ? "over" : "claim", id: "ov" + String(Date.now()) + "-" + Math.random().toString(36).slice(2, 8), amount: amount, at: at, by: claim.by || "", claimId: claim.id, confirmedBy: user.username || "owner", overPi: cover });
      cp.paid = U.round2(cpaid + amount);
      /* الزيادة بتتسجل في رصيد العميل المخزّن على طول */
      if (cover > 0) await creditAddPiece(order.uid, overKey(order.id, cp.payments[cp.payments.length - 1]), cover, order.id, at);
      await applyCredit(order, at, "credit");
    } else {
      const paid = U.round2(order.paidPi || 0);
      const total = U.effTotal(order);
      const overOrd = total > 0 ? Math.max(0, U.round2(amount - Math.max(0, U.round2(total - paid)))) : U.round2(amount);
      order.payments = Array.isArray(order.payments) ? order.payments : [];
      order.payments.push({ kind: overOrd > 0 ? "over" : "claim", id: "ov" + String(Date.now()) + "-" + Math.random().toString(36).slice(2, 8), amount: amount, at: at, by: claim.by || "", claimId: claim.id, confirmedBy: user.username || "owner", overPi: overOrd });
      order.paidPi = U.round2(paid + amount);
      /* الزيادة بتتسجل في رصيد العميل المخزّن على طول */
      if (overOrd > 0) await creditAddPiece(order.uid, overKey(order.id, order.payments[order.payments.length - 1]), overOrd, order.id, at);
      await applyCredit(order, at, "credit");
    }
    claim.status = "accepted";
    claim.decidedAt = at;
    claim.decidedBy = user.username || "owner";
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* العميل بيأكد إنه استلم الجهاز: ده اللي بيقفل الطلب */
  if (action === "confirmReceipt") {
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    if (order.cancelled) return U.send(res, 409, { ok: false, error: "cancelled" });
    if (Number(order.stage) !== 3) return U.send(res, 409, { ok: false, error: "not_delivered" });
    /* «تم الاستلام» مقفول طول ما فيه مبلغ متبقي: على الطلب أو على شكوى مفتوحة */
    const dueTotal = U.effTotal(order);
    const duePaid = U.round2(order.paidPi || 0);
    if (dueTotal > 0 && duePaid + 1e-9 < dueTotal) {
      return U.send(res, 409, { ok: false, error: "unpaid", remainingPi: U.round2(dueTotal - duePaid) });
    }
    const openCmpDue = complaintDue(order);
    if (openCmpDue > 0) {
      return U.send(res, 409, { ok: false, error: "unpaid", remainingPi: openCmpDue });
    }
    order.customerConfirmed = true;
    order.confirmedAt = new Date().toISOString();
    order.forceOpen = false;
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* رد العميل على عرض الطلب: موافقة أو رفض */
  if (action === "answer") {
    const id = U.str(body.id, 40);
    const decision = U.str(body.decision, 20).toLowerCase();
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (decision !== "accept" && decision !== "reject") return U.send(res, 400, { ok: false, error: "bad_decision" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    if (!order.approval || order.approval.status !== "pending") return U.send(res, 409, { ok: false, error: "not_pending" });
    const at = new Date().toISOString();
    order.thread = Array.isArray(order.thread) ? order.thread : [];
    if (decision === "accept") {
      applyPendingPrice(order);
      order.approval = { status: "approved", totalPi: U.round2(order.totalPi), requestedAt: order.approval.at || null, at: at, by: user.username || "" };
      order.priceApprovedAt = at;
      order.thread.push({ by: "customer", text: "موافق على السعر", at: at });
      if (order.priceChange && order.priceChange.fromRepairPi !== order.priceChange.toRepairPi) {
        order.thread.push({ by: "system", kind: "priceChangeOk",
          text: "السعر الجديد " + piText(order.priceChange.toRepairPi) + " بقى نافذ — كان " + piText(order.priceChange.fromRepairPi), at: at });
      }
      await store.saveOrder(order);
      await applyCredit(order, at, "credit");
    } else {
      const askedReject = order.pendingPrice ? U.round2(order.pendingPrice.repairPi !== undefined ? order.pendingPrice.repairPi : order.pendingPrice.totalPi) : 0;
      const bindingReject = U.round2(order.totalPi || 0);
      order.approval = { status: "rejected", totalPi: bindingReject, requestedAt: order.approval.at || null, at: at, by: user.username || "", askedRepairPi: askedReject };
      /* السعر القديم هو اللي بيفضل ساري، وطلب التعديل المرفوض بيتشال من الفاتورة */
      order.pendingPrice = null;
      order.priceReject = { askedRepairPi: askedReject, bindingRepairPi: bindingReject, at: at };
      order.thread.push({ by: "customer", kind: "priceRejected",
        text: "رافض تعديل السعر — السعر المتفق عليه " + piText(bindingReject) + " هو اللي ساري", at: at });
    }
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* عرض على العميل في الشكوى: رسالة مكتوبة + تكلفة الإصلاح الجديد — المالك بس */
  if (action === "complaintOffer") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const text = U.str(body.text, 600);
    const total = U.round2(body.totalPi);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!text) return U.send(res, 400, { ok: false, error: "missing_text" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    const cp = order.complaint;
    if (!cp) return U.send(res, 409, { ok: false, error: "no_complaint" });
    /* سعر جديد في الشكوى مش بيتحدد غير بعد الاستلام والفحص. الرسالة النص بس مسموحة في أي وقت. */
    if (total > 0) {
      const gateOffer = complaintGate(cp);
      if (gateOffer) return U.send(res, 409, { ok: false, error: gateOffer });
    }
    /* تكلفة الإصلاح المتفق عليها أو المدفوعة مش بتتغير برسالة */
    const cmpAgreed = cp.state === "accepted" || U.round2(cp.paid || 0) > 0;
    cp.messages = Array.isArray(cp.messages) ? cp.messages : [];
    if (cmpAgreed) {
      const lastM = cp.messages[cp.messages.length - 1];
      if (!(lastM && lastM.by === "owner" && String(lastM.text || "") === String(text || ""))) {
        cp.messages.push({ by: "owner", text: text, at: new Date().toISOString() });
      }
      const savedMsg = await store.saveOrder(order);
      return U.send(res, 200, { ok: true, order: decorateOrder(savedMsg), textOnly: true });
    }
    /* تكلفة الإصلاح اختيارية: من غير رقم دي رسالة بس، ومابتحددش أي تكلفة */
    if (!(total > 0)) {
      cp.messages.push({ by: "owner", text: text, at: new Date().toISOString() });
      const savedPlainC = await store.saveOrder(order);
      return U.send(res, 200, { ok: true, order: decorateOrder(savedPlainC), textOnly: true });
    }
    if (total > MAX_TOTAL) return U.send(res, 400, { ok: false, error: "bad_price" });
    cp.price = total;
    cp.free = false;
    cp.state = "awaiting";
    cp.offeredAt = new Date().toISOString();
    cp.offeredBy = user.username || "owner";
    cp.messages = Array.isArray(cp.messages) ? cp.messages : [];
    cp.messages.push({ by: "owner", text: text, at: cp.offeredAt, price: total });
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* رد العميل على عرض الشكوى: موافق أو رافض */
  if (action === "complaintAnswer") {
    const id = U.str(body.id, 40);
    const decision = U.str(body.decision, 20).toLowerCase();
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (decision !== "accept" && decision !== "reject") return U.send(res, 400, { ok: false, error: "bad_decision" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.uid !== user.uid) return U.send(res, 403, { ok: false, error: "not_your_order" });
    const cp = order.complaint;
    if (!cp) return U.send(res, 409, { ok: false, error: "no_complaint" });
    /* موافقة/رفض تكلفة قطعة الغيار بعد إصلاح مجاني */
    if (body.scope === "part") {
      if (!cp.free || !(U.round2(cp.partPrice) > 0)) return U.send(res, 409, { ok: false, error: "no_part" });
      if (cp.partState !== "awaiting") return U.send(res, 409, { ok: false, error: "not_awaiting" });
      const atP = new Date().toISOString();
      cp.messages = Array.isArray(cp.messages) ? cp.messages : [];
      if (decision === "accept") {
        cp.partState = "accepted";
        cp.partAcceptedAt = atP;
        cp.messages.push({ by: "customer", text: partAnswerText(cp.partPrice, true), at: atP });
        await store.saveOrder(order);
        await applyCredit(order, atP, "credit");
      } else {
        cp.partState = "rejected";
        cp.partRejectedAt = atP;
        cp.messages.push({ by: "customer", text: partAnswerText(cp.partPrice, false), at: atP });
      }
      const savedPartAns = await store.saveOrder(order);
      return U.send(res, 200, { ok: true, order: decorateOrder(savedPartAns) });
    }
    if (cp.state !== "awaiting") return U.send(res, 409, { ok: false, error: "not_awaiting" });
    cp.messages = Array.isArray(cp.messages) ? cp.messages : [];
    cp.answeredAt = new Date().toISOString();
    /* تعديل سعر على شكوى متفق عليها: الموافقة هي اللي بتنفذ الجديد */
    const hadChange = !!(cp.pendingPrice && U.round2(cp.pendingPrice.price) > 0);
    const cmpOldPrice = U.round2(cp.price);
    if (decision === "accept") {
      if (hadChange) {
        cp.price = U.round2(cp.pendingPrice.price);
        cp.priceApprovedAt = cp.answeredAt;
        cp.pendingPrice = null;
      }
      cp.state = "accepted";
      cp.messages.push({ by: "customer", text: "موافق على الإصلاح", at: cp.answeredAt });
      if (hadChange) cp.messages.push({ by: "system", kind: "priceChangeOk", text: "السعر الجديد " + piText(cp.price) + " بقى نافذ — كان " + piText(cmpOldPrice), at: cp.answeredAt });
      /* تكلفة الإصلاح اتفق عليها: الرصيد بيتخصم منها على طول */
      await store.saveOrder(order);
      await applyCredit(order, cp.answeredAt, "credit");
    } else if (hadChange) {
      /* رفض التعديل: السعر القديم هو اللي بيفضل، والشكوى مابتتقفلش ومابتتلغيش */
      cp.pendingPrice = null;
      cp.state = "accepted";
      cp.messages.push({ by: "customer", text: "رافض تعديل السعر", at: cp.answeredAt });
    } else {
      cp.state = "rejected";
      cp.price = 0;
      cp.messages.push({ by: "customer", text: "رافض الإصلاح", at: cp.answeredAt });
      cp.resolved = true;
      cp.resolvedAt = cp.answeredAt;
      cp.resolvedBy = "customer";
    }
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* إصلاح مجاني: عيب في الصيانة نفسها — المالك بس */
  if (action === "complaintFree") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (!order.complaint) return U.send(res, 409, { ok: false, error: "no_complaint" });
    const gateFree = complaintGate(order.complaint);
    if (gateFree) return U.send(res, 409, { ok: false, error: gateFree });
    if (U.round2(order.complaint.paid || 0) > 0) {
      return U.send(res, 409, { ok: false, error: "has_payments", paidPi: U.round2(order.complaint.paid || 0) });
    }
    /* «مجاني» قرار جوه الشكوى بس: ما بيقفلش الشكوى ولا خيط الرسايل،
       وأي رسالة أو سعر بعد كده بيمشي عادي. الطلب نفسه ما بيتلمسش
       (لا مرحلة ولا تسليم ولا إغلاق) عشان الشكوى تفضل ظاهرة للعميل.
       وبيتبعت للعميل على طول: الجهاز رجع للمركز، عيب في الصيانة، التصليح مجانًا، والمدة المتوقعة. */
    const atFree = new Date().toISOString();
    const freeDur = U.str(body.duration, 40);
    const freeExtra = U.str(body.text, 400);
    order.complaint.free = true;
    order.complaint.price = 0;
    order.complaint.state = "free";
    order.complaint.freeAt = atFree;
    order.complaint.freeBy = user.username || "owner";
    order.complaint.freeDuration = freeDur || null;
    order.complaint.messages = Array.isArray(order.complaint.messages) ? order.complaint.messages : [];
    order.complaint.messages.push({ by: "owner", text: freeRepairMessage(freeDur), at: atFree, kind: "free" });
    if (freeExtra) order.complaint.messages.push({ by: "owner", text: freeExtra, at: atFree });
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* تسجيل دفعة على تكلفة الإصلاح الجديد — المالك بس */
  if (action === "complaintPayment") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const amount = U.round2(body.amount);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!(amount > 0) || amount > MAX_TOTAL) return U.send(res, 400, { ok: false, error: "bad_amount" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    const cp = order.complaint;
    if (!cp) return U.send(res, 409, { ok: false, error: "no_complaint" });
    const ctotal = complaintTotal(cp);
    if (!(ctotal > 0)) return U.send(res, 409, { ok: false, error: "no_price" });
    if (!cp.free && cp.state && cp.state !== "accepted") return U.send(res, 409, { ok: false, error: "not_accepted" });
    if (cp.free && cp.partState !== "accepted") return U.send(res, 409, { ok: false, error: "part_not_accepted" });
    const paid = U.round2(cp.paid || 0);
    const remaining = U.round2(ctotal - paid);
    /* أي دفعة بتتسجل زي ما هي — الزيادة عن الباقي بتبقى «دفعة زائدة» رصيد للعميل */
    const over = remaining > 0 ? Math.max(0, U.round2(amount - remaining)) : U.round2(amount);
    cp.payments = Array.isArray(cp.payments) ? cp.payments : [];
    cp.payments.push({ kind: over > 0 ? "over" : "manual", id: "ov" + String(Date.now()) + "-" + Math.random().toString(36).slice(2, 8), amount: amount, at: new Date().toISOString(), by: user.username || "owner", overPi: over });
    cp.paid = U.round2(paid + amount);
    if (over > 0) await creditAddPiece(order.uid, overKey(order.id, cp.payments[cp.payments.length - 1]), over, order.id, cp.payments[cp.payments.length - 1].at);
    await applyCredit(order, null, "credit");
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* قفل الشكوى — المالك بس. الشكوى بتتحفظ في سجل الطلب، والطلب بيرجع لمرحلة التسليم
     ومستني العميل يأكد الاستلام، وبعدها يروح للمكتملة. */
  if (action === "resolveComplaint") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (!order.complaint) return U.send(res, 200, { ok: true, order: decorateOrder(order) });
    /* تعديل سعر لسه مستني موافقة: مفيش إغلاق على رقم العميل ماوافقش عليه */
    if (order.complaint.pendingPrice && U.round2(order.complaint.pendingPrice.price) > 0) {
      return U.send(res, 409, { ok: false, error: "price_change_pending" });
    }
    /* مفيش إغلاق والجهاز عليه مبلغ متبقي في الشكوى، إلا بتسجيل يدوي صريح من المالك (force) */
    const cmpDue = complaintDue(order);
    const forced = body.force === true || body.force === "true";
    if (cmpDue > 0 && !forced) {
      return U.send(res, 409, { ok: false, error: "complaint_unpaid", remainingPi: cmpDue });
    }
    const at = new Date().toISOString();
    const rec = closeComplaintInto(order, user.username || "owner", at);
    if (rec) {
      rec.returnedToDelivery = true;
      if (cmpDue > 0) { rec.forcedClose = true; rec.unpaid = cmpDue; }
    }
    /* إغلاق الشكوى = الجهاز رجع للعميل: مرحلة التسليم، ونافذة ٤٨ ساعة جديدة من التسليم ده */
    order.stage = 3;
    order.stageAt = at;
    order.deliveredAt = at;
    order.customerConfirmed = false;
    order.confirmedAt = null;
    order.closed = false;
    order.closedAt = null;
    order.forceOpen = true;
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* استلام الجهاز وفحصه في الشكوى — المالك بس، وكل شكوى بتمر بالخطوتين
     حتى لو دي الشكوى التانية أو التالتة على نفس الطلب. */
  if (action === "complaintStage") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const stage = U.str(body.stage, 20);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (stage !== "intake" && stage !== "inspect") return U.send(res, 400, { ok: false, error: "bad_stage" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    const cp = order.complaint;
    if (!cp || cp.resolved) return U.send(res, 409, { ok: false, error: "no_complaint" });
    const atSt = new Date().toISOString();
    const whoSt = user.username || "owner";
    cp.messages = Array.isArray(cp.messages) ? cp.messages : [];
    if (stage === "intake") {
      if (!cp.receivedAt) {
        cp.receivedAt = atSt;
        cp.receivedBy = whoSt;
        cp.messages.push({ by: "owner", text: "استلمنا الجهاز في المركز.", at: atSt, kind: "intake" });
      }
    } else {
      if (!cp.receivedAt) return U.send(res, 409, { ok: false, error: "complaint_not_received" });
      if (!cp.inspectedAt) {
        cp.inspectedAt = atSt;
        cp.inspectedBy = whoSt;
        cp.messages.push({ by: "owner", text: "خلصنا فحص الجهاز.", at: atSt, kind: "inspect" });
      }
    }
    /* الجهاز رجع للمركز: علامة على الطلب نفسه كمان (زي الأول) */
    if (!order.deviceBack) { order.deviceBack = true; order.deviceBackAt = atSt; order.deviceBackBy = whoSt; }
    const savedSt = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(savedSt) });
  }

  /* أرشفة الطلب — المالك بس. بيختفي من لوحة المالك، والعميل لسه شايفه زي ما هو */
  if (action === "archive") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    const want = body.archived === false ? false : true;
    order.archived = want;
    order.archivedAt = want ? new Date().toISOString() : null;
    order.archivedBy = want ? "owner" : null;
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* أرشفة كل الطلبات اللي خلصت ونافذة الشكوى بتاعتها عدّت — المالك بس، مرة واحدة */
  if (action === "archiveDone") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const all = realOrders(await store.listOrders(200));
    const at = new Date().toISOString();
    const done = [];
    for (const o of all) {
      if (!o || o.archived) continue;
      const d = decorateOrder(o);
      /* المقفول بس، ومفيش شكوى حية، ونافذة الشكوى عدّت */
      if (!d.closed || d.cancelled || d.liveComplaint) continue;
      if (d.complaintWindowOpen) continue;
      o.archived = true;
      o.archivedAt = at;
      o.archivedBy = "owner";
      const saved = await store.saveOrder(o);
      done.push(decorateOrder(saved));
    }
    return U.send(res, 200, { ok: true, count: done.length, orders: done });
  }

  /* حذف الطلب نهائيًا — المالك بس */
  if (action === "delete") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order || isCreditRec(order)) return U.send(res, 404, { ok: false, error: "order_not_found" });
    /* أي طلب عليه فلوس ما بيتحذفش: الحذف بيمسح سجل الدفعات، وده اللي رصيد العميل متبني عليه.
       المالك بينضّف بالأرشفة، والأرشيف مابيلمسش لا الدفعات ولا الرصيد. */
    if (orderHasMoney(order)) {
      return U.send(res, 409, { ok: false, error: "order_has_payments", paidPi: U.round2(order.paidPi || 0) });
    }
    await store.deleteOrder(id);
    return U.send(res, 200, { ok: true, deleted: id });
  }

  /* تسجيل دفعة (بيتسجل على الطلب كدفعة Pi) — المالك بس */
  if (action === "payment") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const amount = U.round2(body.amount);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!(amount > 0) || amount > MAX_TOTAL) return U.send(res, 400, { ok: false, error: "bad_amount" });

    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.review === "rejected") return U.send(res, 409, { ok: false, error: "order_rejected" });
    if (order.review !== "accepted") return U.send(res, 409, { ok: false, error: "not_accepted" });

    const total = U.effTotal(order);
    if (!(total > 0)) return U.send(res, 409, { ok: false, error: "no_price" });
    const paid = U.round2(order.paidPi || 0);
    const remaining = U.round2(total - paid);
    /* دفعة زيادة عن الباقي بتتقبل وبتتسجل «دفعة زائدة» رصيد للعميل */
    const overPay = remaining > 0 ? Math.max(0, U.round2(amount - remaining)) : U.round2(amount);

    order.payments = Array.isArray(order.payments) ? order.payments : [];
    /* هل الدفعة دي بتتسجل قبل ما العميل يوافق على السعر؟ السيرفر هو اللي بيحدد */
    const beforeApproval = !!(order.approval && order.approval.status === "pending");
    order.payments.push({
      id: "ov" + String(Date.now()) + "-" + Math.random().toString(36).slice(2, 8),
      kind: overPay > 0 ? "over" : "pi",
      amount: amount,
      at: new Date().toISOString(),
      by: user.username || "owner",
      recordedByOwner: true,
      beforeApproval: beforeApproval,
      overPi: overPay
    });
    order.paidPi = U.round2(paid + amount);
    if (overPay > 0) await creditAddPiece(order.uid, overKey(order.id, order.payments[order.payments.length - 1]), overPay, order.id, order.payments[order.payments.length - 1].at);
    await applyCredit(order, null, "credit");
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* إغلاق الطلب — المالك بس */
  if (action === "close") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    order.closed = body.open === true ? false : true;
    /* إعادة الفتح قرار صريح من المالك: بيمنع الإغلاق التلقائي لحد ما الطلب يتحرك تاني */
    order.forceOpen = body.open === true;
    order.closedAt = order.closed ? new Date().toISOString() : null;
    order.closedBy = order.closed ? (user.username || "owner") : null;
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  /* «الجهاز رجع للمركز» — حالة لوحدها، مش مرحلة.
     ما بتلمسش المدفوع ولا بتفتح طلب مقفول ولا بترجّع المرحلة لورا. */
  if (action === "deviceBack") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    if (order.deviceBack) return U.send(res, 200, { ok: true, order: decorateOrder(order), already: true });
    order.deviceBack = true;
    order.deviceBackAt = new Date().toISOString();
    order.deviceBackBy = user.username || "owner";
    const savedBack = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(savedBack) });
  }

  if (action === "stage") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const stage = Number(body.stage);
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (!isFinite(stage) || stage < 0 || stage > 3 || Math.floor(stage) !== stage) {
      return U.send(res, 400, { ok: false, error: "bad_stage" });
    }
    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });
    /* مدفوع بالكامل ومسلّم: المرحلة مقفولة، مفيش زرار بيرجّعها لورا */
    const effNow = U.effTotal(order);
    const paidNow = U.round2(order.paidPi || 0);
    if (stage < 3 && Number(order.stage) === 3 && effNow > 0 && paidNow + 1e-9 >= effNow) {
      return U.send(res, 409, { ok: false, error: "stage_locked", message: "الطلب مدفوع ومسلّم — المرحلة مقفولة." });
    }
    const prevStage = Number(order.stage) || 0;
    order.stage = stage;
    if (prevStage !== stage) order.stageAt = new Date().toISOString();
    /* وقت التسليم بيتسجل على السيرفر، ومنه بتتحسب الـ٤٨ ساعة */
    if (stage === 3) {
      if (!order.deliveredAt) order.deliveredAt = order.stageAt || new Date().toISOString();
      /* التسليم مش إكمال: الطلب بيستنى تأكيد العميل إنه استلم.
         بس إعادة إرسال نفس المرحلة (دوسة زيادة على شيب «تسليم» وهو مسلّم أصلاً)
         مش تسليم جديد، وتأكيد العميل ما يتلغيش عشان «تم الاستلام» مايرجعش تاني. */
      if (prevStage !== 3) {
        order.customerConfirmed = false;
        order.confirmedAt = null;
      }
    } else {
      order.deliveredAt = null;
    }
    order.forceOpen = false;
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  if (action === "review") {
    if (!owner) return U.send(res, 403, { ok: false, error: "not_owner" });
    const id = U.str(body.id, 40);
    const decision = U.str(body.decision, 20).toLowerCase();
    if (!id) return U.send(res, 400, { ok: false, error: "missing_id" });
    if (decision !== "accept" && decision !== "reject") return U.send(res, 400, { ok: false, error: "bad_decision" });

    const order = await store.getOrder(id);
    if (!order) return U.send(res, 404, { ok: false, error: "order_not_found" });

    const paid = U.round2(order.paidPi || 0);
    if (decision === "reject" && paid > 0) {
      return U.send(res, 409, { ok: false, error: "has_payments", paidPi: paid });
    }

    order.review = decision === "accept" ? "accepted" : "rejected";
    order.reviewedAt = new Date().toISOString();
    order.reviewedBy = user.username || "owner";
    if (decision === "reject") order.totalPi = null;
    const saved = await store.saveOrder(order);
    return U.send(res, 200, { ok: true, order: decorateOrder(saved) });
  }

  return U.send(res, 400, { ok: false, error: "bad_action" });
}

/* =====================================================================
   رصيد العميل من الدفعات الزيادة — على مستوى الحساب (uid) مش الطلب.
   كل دفعة زيادة ليها مفتاح ثابت، وكل خصم بيسجل أي دفعة زيادة استهلكها،
   فالرصيد المتاح بيتحسب من السجل نفسه ومستحيل يتخصم مرتين.
   ===================================================================== */
function overKey(orderId, p) {
  if (p && p.id) return String(p.id);
  return String(orderId) + "|" + String((p && p.at) || "") + "|" + U.round2(p && p.amount);
}
function paymentListsOf(o) {
  const lists = [];
  if (!o) return lists;
  if (Array.isArray(o.payments)) lists.push(o.payments);
  if (o.complaint && Array.isArray(o.complaint.payments)) lists.push(o.complaint.payments);
  if (Array.isArray(o.complaints)) {
    o.complaints.forEach(function (r) { if (r && Array.isArray(r.payments)) lists.push(r.payments); });
  }
  return lists;
}
/* ---------- رصيد العميل: سجل مخزّن لوحده لكل حساب ----------
   الرصيد بقى في سجل مستقل (id = CREDIT-<uid>) في نفس الستور، فيه القطع (pieces)
   واللي اتخصم منها (used). الطلبات بتشاور عليه ومش بتحسبه، فحذف أي طلب
   مش بيلمس رصيد العميل، والخصم مستحيل يتكرر. */
const CREDIT_PREFIX = "CREDIT-";
function creditRecId(uid) { return CREDIT_PREFIX + String(uid || ""); }
function isCreditRec(o) { return !!(o && o.creditRecord); }
/* قايمة الطلبات الحقيقية بس (سجل الرصيد مش طلب) */
function realOrders(list) {
  return (list || []).filter(function (o) { return o && !isCreditRec(o); });
}
function emptyCreditRec(uid) {
  return { id: creditRecId(uid), creditRecord: true, uid: uid, pieces: [], used: [] };
}
/* بناء الرصيد من سجل الطلبات — مرة واحدة لأي حساب قديم، وبعد كده السجل هو المرجع */
async function buildCreditRec(uid) {
  const all = realOrders(await store.listOrders(500));
  const rec = emptyCreditRec(uid);
  const seen = {};
  all.forEach(function (o) {
    if (!o || o.uid !== uid) return;
    paymentListsOf(o).forEach(function (list) {
      list.forEach(function (p) {
        if (!p) return;
        if (p.kind === "over") {
          const k = overKey(o.id, p);
          if (seen[k]) return;
          seen[k] = 1;
          rec.pieces.push({ key: k, amount: U.round2(p.overPi !== undefined ? p.overPi : p.amount), orderId: o.id, at: p.at || null });
        }
        if (p.kind === "credit" && Array.isArray(p.consumed)) {
          p.consumed.forEach(function (c) {
            if (c && c.key) rec.used.push({ key: c.key, amount: U.round2(c.amount), orderId: o.id, at: p.at || null });
          });
        }
      });
    });
  });
  rec.builtAt = new Date().toISOString();
  return rec;
}
async function loadCredit(uid) {
  if (!uid) return emptyCreditRec(uid);
  const rec = await store.getOrder(creditRecId(uid));
  if (rec && isCreditRec(rec)) return rec;
  const built = await buildCreditRec(uid);
  await saveCredit(built);
  return built;
}
async function saveCredit(rec) {
  if (!rec) return rec;
  rec.id = creditRecId(rec.uid);
  rec.creditRecord = true;
  await store.saveOrder(rec);
  return rec;
}
/* هل الطلب ده عليه فلوس مسجلة؟ الحذف النهائي ممنوع لو الإجابة آه */
function orderHasMoney(o) {
  if (!o) return false;
  if (U.round2(o.paidPi || 0) > 0) return true;
  const lists = paymentListsOf(o);
  for (let i = 0; i < lists.length; i++) {
    for (let j = 0; j < lists[i].length; j++) {
      const p = lists[i][j];
      if (p && U.round2(p.amount) > 0) return true;
    }
  }
  if (Array.isArray(o.claims) && o.claims.some(function (c) { return c && c.status === "accepted"; })) return true;
  return false;
}
/* قطع الرصيد المتاحة: كل دفعة زيادة ناقص اللي اتخصم منها */
function creditLeftPieces(rec) {
  const used = {};
  ((rec && rec.used) || []).forEach(function (u) {
    if (!u || !u.key) return;
    used[u.key] = U.round2((used[u.key] || 0) + U.round2(u.amount));
  });
  return ((rec && rec.pieces) || [])
    .map(function (p) { return { key: p.key, left: Math.max(0, U.round2(U.round2(p.amount) - (used[p.key] || 0))) }; })
    .filter(function (p) { return p.left > 0; })
    .sort(function (a, b) { return String(a.key).localeCompare(String(b.key)); });
}
function creditLeftTotal(rec) {
  return creditLeftPieces(rec).reduce(function (s, p) { return U.round2(s + p.left); }, 0);
}
/* تسجيل دفعة زيادة في رصيد العميل */
async function creditAddPiece(uid, key, amount, orderId, at) {
  const amt = U.round2(amount);
  if (!uid || !key || !(amt > 0)) return null;
  const rec = await loadCredit(uid);
  rec.pieces = Array.isArray(rec.pieces) ? rec.pieces : [];
  if (!rec.pieces.some(function (p) { return p && p.key === String(key); })) {
    rec.pieces.push({ key: String(key), amount: amt, orderId: orderId || null, at: at || new Date().toISOString() });
    await saveCredit(rec);
  }
  return rec;
}
/* تسجيل الخصم على الرصيد */
async function creditAddUsed(rec, consumed, orderId, at) {
  if (!rec) return rec;
  rec.used = Array.isArray(rec.used) ? rec.used : [];
  (consumed || []).forEach(function (c) {
    if (c && c.key && U.round2(c.amount) > 0) {
      rec.used.push({ key: String(c.key), amount: U.round2(c.amount), orderId: orderId || null, at: at || new Date().toISOString() });
    }
  });
  await saveCredit(rec);
  return rec;
}
function takeCredit(pieces, need) {
  const consumed = [];
  let left = U.round2(need);
  for (let i = 0; i < pieces.length && left > 0; i++) {
    const take = Math.min(left, pieces[i].left);
    if (take > 0) {
      consumed.push({ key: pieces[i].key, amount: U.round2(take) });
      pieces[i].left = U.round2(pieces[i].left - take);
      left = U.round2(left - take);
    }
  }
  const sum = consumed.reduce(function (s, c) { return U.round2(s + c.amount); }, 0);
  return { amount: sum, consumed: consumed };
}
/* نص المبلغ بالشكل اللي بيتكتب في الرسايل */
function piText(v) {
  const n = U.round2(v);
  return (Number.isInteger(n) ? String(n) : String(n)) + " Pi";
}
/* السعر بقى مُلزم بس لما العميل يوافق عليه (أو طلب قديم من غير طلب موافقة) */
function orderPriceApproved(o) {
  const ap = o && o.approval;
  return ap ? ap.status === "approved" : U.round2((o && o.totalPi) || 0) > 0;
}
/* الشكوى بقت مُلزمة بس بعد موافقة العميل على السعر، أو على تكلفة قطعة الغيار */
function complaintApproved(cp) {
  if (!cp || cp.resolved) return false;
  if (cp.free) return cp.partState === "accepted";
  return cp.state === "accepted";
}
/* خصم الرصيد من متبقي الطلب: بيتسجل دفعة حقيقية kind="credit" ومعاها المبلغ والتاريخ */
async function applyCreditToOrder(order, rec, at, who) {
  if (!order || !rec) return 0;
  const total = U.effTotal(order);
  if (!(total > 0)) return 0;
  /* مفيش خصم رصيد على سعر لسه العميل ماوافقش عليه */
  if (!orderPriceApproved(order)) return 0;
  const paid = U.round2(order.paidPi || 0);
  const rem = Math.max(0, U.round2(total - paid));
  if (!(rem > 0)) return 0;
  const pieces = creditLeftPieces(rec);
  if (!pieces.length) return 0;
  const got = takeCredit(pieces, rem);
  if (!(got.amount > 0)) return 0;
  const atIso = at || new Date().toISOString();
  order.payments = Array.isArray(order.payments) ? order.payments : [];
  order.payments.push({ kind: "credit", amount: got.amount, at: atIso, by: who || "credit", consumed: got.consumed });
  order.paidPi = U.round2(paid + got.amount);
  await creditAddUsed(rec, got.consumed, order.id, atIso);
  return got.amount;
}
/* خصم الرصيد من متبقي الشكوى */
async function applyCreditToComplaint(order, rec, at, who) {
  const cp = order && order.complaint;
  if (!cp || cp.resolved || !rec) return 0;
  const total = complaintTotal(cp);
  if (!(total > 0)) return 0;
  /* نفس القاعدة: الرصيد ما يتخصمش على شكوى غير بعد موافقة العميل على السعر */
  if (!complaintApproved(cp)) return 0;
  const paid = U.round2(cp.paid || 0);
  const rem = Math.max(0, U.round2(total - paid));
  if (!(rem > 0)) return 0;
  const pieces = creditLeftPieces(rec);
  if (!pieces.length) return 0;
  const got = takeCredit(pieces, rem);
  if (!(got.amount > 0)) return 0;
  const atIso = at || new Date().toISOString();
  cp.payments = Array.isArray(cp.payments) ? cp.payments : [];
  cp.payments.push({ kind: "credit", amount: got.amount, at: atIso, by: who || "credit", consumed: got.consumed });
  cp.paid = U.round2(paid + got.amount);
  await creditAddUsed(rec, got.consumed, order.id, atIso);
  return got.amount;
}
/* القفل: عملية واحدة atomic لكل حساب، عشان الخصم مايتنفذش مرتين */
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
async function creditLock(uid) {
  const key = "creditlock:" + String(uid || "");
  for (let i = 0; i < 4; i++) {
    const got = await store.claimRequest(key, 1);
    if (got) return true;
    await wait(40);
  }
  return false;
}
/* الخصم الآمن: قفل الحساب، قراءة حديثة للطلب وللرصيد، خصم، وبعدها حفظ */
async function applyCredit(order, at, who) {
  if (!order || !order.id) return 0;
  const needOrder = orderPriceApproved(order) ? Math.max(0, U.round2(U.effTotal(order) - U.round2(order.paidPi || 0))) : 0;
  const cpNow = (order.complaint && !order.complaint.resolved) ? order.complaint : null;
  const needCmp = (cpNow && complaintApproved(cpNow)) ? Math.max(0, U.round2(complaintTotal(cpNow) - U.round2(cpNow.paid || 0))) : 0;
  if (!(needOrder + needCmp > 0)) return 0;
  if (!(await creditLock(order.uid))) return 0;
  const fresh = await store.getOrder(order.id);
  if (!fresh || isCreditRec(fresh)) return 0;
  const rec = await loadCredit(fresh.uid);
  let did = await applyCreditToOrder(fresh, rec, at, who);
  did = U.round2(did + (await applyCreditToComplaint(fresh, rec, at, who)));
  if (did > 0) {
    await store.saveOrder(fresh);
    Object.keys(fresh).forEach(function (k) { order[k] = fresh[k]; });
  }
  return did;
}
async function settleCredits(list, uid) {
  const changed = [];
  const byUser = {};
  realOrders(list).forEach(function (o) {
    if (uid && o.uid !== uid) return;
    (byUser[o.uid] = byUser[o.uid] || []).push(o);
  });
  for (const u in byUser) {
    const mine = byUser[u];
    const need = mine.some(function (o) {
      const n1 = orderPriceApproved(o) ? Math.max(0, U.round2(U.effTotal(o) - U.round2(o.paidPi || 0))) : 0;
      const cp = (o.complaint && !o.complaint.resolved) ? o.complaint : null;
      const n2 = (cp && complaintApproved(cp)) ? Math.max(0, U.round2(complaintTotal(cp) - U.round2(cp.paid || 0))) : 0;
      return n1 + n2 > 0;
    });
    if (!need) continue;
    /* قفل واحد لكل حساب في اللفة الواحدة، وبعدها نسوّي كل طلباته جوه نفس القفل */
    if (!(await creditLock(u))) continue;
    const rec = await loadCredit(u);
    for (const o of mine) {
      const fresh = await store.getOrder(o.id);
      if (!fresh || isCreditRec(fresh)) continue;
      const idx = list.findIndex(function (x) { return x && x.id === fresh.id; });
      if (idx >= 0) list[idx] = fresh; else list.push(fresh);
      let did = await applyCreditToOrder(fresh, rec, null, "credit");
      did = U.round2(did + (await applyCreditToComplaint(fresh, rec, null, "credit")));
      if (did > 0) {
        await store.saveOrder(fresh);
        Object.keys(fresh).forEach(function (k) { o[k] = fresh[k]; });
        changed.push(o);
      }
    }
  }
  return changed;
}

/* المتبقي على الشكوى المفتوحة (تكلفة الإصلاح الجديد ناقص المدفوع) — صفر لو مفيش شكوى أو هي مجانية */
function complaintDue(order) {
  const cp = order && order.complaint;
  if (!cp || cp.resolved) return 0;
  const total = complaintTotal(cp);
  if (!(total > 0)) return 0;
  const paid = U.round2(cp.paid || 0);
  return Math.max(0, U.round2(total - paid));
}

/* إجمالي الشكوى: سعر الإصلاح (أو صفر لو مجاني) + تكلفة قطعة الغيار لو العميل وافق عليها */
function complaintTotal(cp) {
  if (!cp) return 0;
  let total = cp.free ? 0 : U.round2(cp.price);
  if (cp.free && cp.partState === "accepted") total = U.round2(total + U.round2(cp.partPrice));
  return U.round2(total);
}

/* الاستلام والفحص قبل أي تسعير: بترجع كود الخطأ أو null لو تمام */
function complaintGate(cp) {
  if (!cp) return "no_complaint";
  if (!cp.receivedAt) return "complaint_not_received";
  if (!cp.inspectedAt) return "complaint_not_inspected";
  return null;
}

function partAnswerText(amount, accepted) {
  const v = U.round2(amount);
  return accepted
    ? ("موافق على تكلفة قطعة الغيار " + v + " Pi")
    : ("رافض تكلفة قطعة الغيار " + v + " Pi");
}

/* السعر الجديد بعد موافقة العميل: بقى هو المُلزم، والطلب بيخرج من «بانتظار الموافقة» */
function applyPendingPrice(order) {
  const pp = order && order.pendingPrice;
  if (!pp) return false;
  const repair = U.round2(pp.repairPi !== undefined ? pp.repairPi : pp.totalPi);
  const from = U.round2(order.totalPi || 0);
  /* الشحن ما بيتلمسش: التعديل على سعر الإصلاح بس، والشحن المتفق عليه بيفضل فوقه */
  order.totalPi = repair;
  order.pendingPrice = null;
  order.priceApprovedAt = new Date().toISOString();
  order.priceChange = { fromRepairPi: from, toRepairPi: repair, shipPi: U.round2(order.shipPi || 0), at: order.priceApprovedAt };
  return true;
}

/* نص رسالة الإصلاح المجاني اللي بتوصل للعميل، ومعاها المدة المتوقعة */
function freeRepairMessage(duration) {
  const d = String(duration || "").trim();
  return "الجهاز رجع للمركز، والفحص طلع عيب في الصيانة، والتصليح علينا مجانًا"
    + (d ? ("، والمدة المتوقعة " + d) : "") + ".";
}

/* نقل الشكوى المفتوحة لسجل الشكاوي المقفولة: بتفضل على الطلب نفسه،
   والمالك والعميل بيشوفوها في سجل الطلب وفي قسم «شكاوي مقفولة». */
function closeComplaintInto(order, who, atIso) {
  const cp = order && order.complaint;
  if (!cp) return null;
  const at = atIso || new Date().toISOString();
  const price = U.round2(cp.price);
  const rec = {
    text: cp.text || "",
    at: cp.at || null,
    deliveryAt: cp.deliveryAt || null,
    price: price > 0 ? price : 0,
    paid: U.round2(cp.paid || 0),
    free: !!cp.free,
    freeDuration: cp.freeDuration || null,
    receivedAt: cp.receivedAt || null,
    inspectedAt: cp.inspectedAt || null,
    partPrice: U.round2(cp.partPrice || 0),
    partState: cp.partState || null,
    state: cp.state || (cp.free ? "free" : "closed"),
    messages: Array.isArray(cp.messages) ? cp.messages : [],
    payments: Array.isArray(cp.payments) ? cp.payments : [],
    closedAt: at,
    closedBy: who || "owner"
  };
  order.complaints = Array.isArray(order.complaints) ? order.complaints : [];
  order.complaints.push(rec);
  order.complaint = null;
  return rec;
}
