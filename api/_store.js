/* Egytech — تخزين الطلبات على Upstash Redis عبر REST، من غير أي مكتبة.
   متغيرات البيئة على Vercel: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
   (تكامل Upstash من Vercel Marketplace بيحطّهم لوحده، وساعات باسم KV_REST_API_URL / KV_REST_API_TOKEN).

   المفاتيح:
   egytech:orders        sorted set — score = وقت الإنشاء، member = رقم الطلب
   egytech:order:<id>    نص JSON فيه الطلب
   egytech:pay:<id>      علامة إن دفعة Pi اتسجلت على الطلب (منع التسجيل مرتين) */

const crypto = require("crypto");

const BASE = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "").replace(/\/+$/, "");
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";

const INDEX = "egytech:orders";
const OP = "egytech:order:";
const PP = "egytech:pay:";
const REQ = "egytech:req:";
const PAY = "egytech:payouts";
const USERS = "egytech:users";
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function configured() { return !!(BASE && TOKEN); }

async function cmd(args) {
  const r = await fetch(BASE, {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(args)
  });
  let j = null;
  try { j = await r.json(); } catch (e) { throw new Error("redis_bad_response"); }
  if (!r.ok || (j && j.error)) throw new Error("redis_error:" + ((j && j.error) || r.status));
  return j ? j.result : null;
}

async function pipe(cmds) {
  const r = await fetch(BASE + "/pipeline", {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(cmds)
  });
  let j = null;
  try { j = await r.json(); } catch (e) { throw new Error("redis_bad_pipeline"); }
  if (!Array.isArray(j)) throw new Error("redis_bad_pipeline");
  return j.map(function (x) {
    if (x && typeof x === "object" && "result" in x) return x.result;
    return x;
  });
}

async function getJson(key) {
  const raw = await cmd(["GET", key]);
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function newId() {
  const b = crypto.randomBytes(8);
  let s = "";
  for (let i = 0; i < 6; i++) s += ALPHA[b[i] % ALPHA.length];
  return "EG-" + s;
}

async function createOrder(order) {
  for (let i = 0; i < 6; i++) {
    const id = newId();
    const full = Object.assign({}, order, { id: id, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    const set = await cmd(["SET", OP + id, JSON.stringify(full), "NX"]);
    if (set === "OK") {
      await cmd(["ZADD", INDEX, String(Date.now()), id]);
      return full;
    }
  }
  throw new Error("id_collision");
}

async function getOrder(id) {
  if (!id) return null;
  return await getJson(OP + id);
}

async function saveOrder(o) {
  if (!o || !o.id) throw new Error("no_id");
  o.updatedAt = new Date().toISOString();
  await cmd(["SET", OP + o.id, JSON.stringify(o)]);
  return o;
}

/* الأحدث الأول. بنقرا كل الأرقام في طلب واحد (pipeline) بدل ما نعمل رحلة لكل طلب. */
async function listOrders(limit) {
  const n = Math.max(1, Math.min(500, Number(limit) || 100));
  const ids = await cmd(["ZREVRANGE", INDEX, "0", String(n - 1)]);
  if (!ids || !ids.length) return [];
  const res = await pipe(ids.map(function (id) { return ["GET", OP + id]; }));
  const out = [];
  for (const raw of res) {
    if (!raw) continue;
    try { out.push(JSON.parse(raw)); } catch (e) {}
  }
  return out;
}

async function deleteOrder(id) {
  if (!id) return false;
  await cmd(["DEL", OP + id]);
  await cmd(["ZREM", INDEX, id]);
  return true;
}

/* مفاتيح منع تكرار الطلب: egytech:req:<uid>:<token> */
async function claimRequest(key, ttlSeconds) {
  const r = await cmd(["SET", REQ + key, "pending", "NX", "EX", String(ttlSeconds || 600)]);
  return r === "OK";
}

async function getRequest(key) {
  return await cmd(["GET", REQ + key]);
}

async function setRequest(key, value, ttlSeconds) {
  await cmd(["SET", REQ + key, String(value), "EX", String(ttlSeconds || 600)]);
  return true;
}

/* لوج الدفعات التجريبية (A2U) */
async function addPayout(rec) {
  await cmd(["LPUSH", PAY, JSON.stringify(rec)]);
  await cmd(["LTRIM", PAY, "0", "199"]);
  return rec;
}

async function listPayouts(limit) {
  const n = Math.max(1, Math.min(200, Number(limit) || 20));
  const raw = await cmd(["LRANGE", PAY, "0", String(n - 1)]);
  const out = [];
  (raw || []).forEach(function (r) { try { out.push(JSON.parse(r)); } catch (e) {} });
  return out;
}

/* المستخدمين اللي سجلوا دخول — عشان المالك يختار uid من غير ما يكتبه */
async function recordUser(uid, username) {
  if (!uid) return false;
  await cmd(["HSET", USERS, uid, JSON.stringify({ uid: uid, username: username || "", at: new Date().toISOString() })]);
  return true;
}

async function listUsers(limit) {
  const n = Math.max(1, Math.min(200, Number(limit) || 20));
  const raw = await cmd(["HGETALL", USERS]);
  const out = [];
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 2) {
      try { out.push(JSON.parse(raw[i + 1])); } catch (e) {}
    }
  }
  out.sort(function (a, b) { return String(b.at || "").localeCompare(String(a.at || "")); });
  return out.slice(0, n);
}

/* true = أول مرة نشوف الدفعة دي، false = اتسجلت قبل كده */
async function claimPayment(paymentId) {
  if (!paymentId) return false;
  const r = await cmd(["SET", PP + paymentId, "1", "NX", "EX", String(60 * 60 * 24 * 365)]);
  return r === "OK";
}

async function releasePayment(paymentId) {
  if (!paymentId) return;
  await cmd(["DEL", PP + paymentId]);
}

module.exports = {
  configured: configured,
  createOrder: createOrder,
  getOrder: getOrder,
  saveOrder: saveOrder,
  listOrders: listOrders,
  addPayout: addPayout,
  listPayouts: listPayouts,
  recordUser: recordUser,
  listUsers: listUsers,
  claimRequest: claimRequest,
  getRequest: getRequest,
  setRequest: setRequest,
  claimPayment: claimPayment,
  releasePayment: releasePayment,
  deleteOrder: deleteOrder
};
