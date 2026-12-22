/* Egytech — مين اللي بيكلم السيرفر.
   الهوية بتتأكد من سيرفر Pi نفسه بالتوكن بتاع المستخدم (GET /v2/me)،
   ومفيش أي حاجة جاية من المتصفح بتحدد مين المستخدم ولا مين المالك. */

const PI_BASE = "https://api.minepi.com/v2";

/* اسم حساب المالك. الافتراضي saaid1984، وينفع يتغيّر من متغير بيئة على Vercel. */
const OWNER = String(process.env.PI_OWNER_USERNAME || process.env.OWNER_USERNAME || "saaid1984").trim().toLowerCase();

function tokenFrom(req) {
  const h = (req && req.headers) || {};
  const raw = h.authorization || h.Authorization || "";
  const m = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
  return m ? m[1].trim() : "";
}

async function piMe(token) {
  if (!token) return null;
  const r = await fetch(PI_BASE + "/me", { headers: { Authorization: "Bearer " + token } });
  if (!r.ok) return null;
  let j = null;
  try { j = await r.json(); } catch (e) { return null; }
  if (!j || !j.uid) return null;
  return { uid: String(j.uid), username: j.username ? String(j.username) : "" };
}

async function whoami(req) {
  const token = tokenFrom(req);
  if (!token) return null;
  try { return await piMe(token); } catch (e) { return null; }
}

function isOwner(user) {
  return !!(user && user.username && String(user.username).trim().toLowerCase() === OWNER);
}

module.exports = { whoami: whoami, isOwner: isOwner, tokenFrom: tokenFrom, piMe: piMe, PI_BASE: PI_BASE, OWNER: OWNER };
