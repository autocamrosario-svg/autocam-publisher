// Publica en Instagram las publicaciones aprobadas (status "scheduled") cuya hora ya llegó.
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";

const { FIREBASE_SA, IG_TOKEN, IG_USER_ID, DRY_RUN } = process.env;
if (!FIREBASE_SA || !IG_TOKEN || !IG_USER_ID) throw new Error("Faltan secretos: FIREBASE_SA, IG_TOKEN, IG_USER_ID");

initializeApp({ credential: cert(JSON.parse(FIREBASE_SA)) });
const db = getFirestore();
const G = "https://graph.facebook.com/v23.0";
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(path, params = {}, method = "POST") {
  const body = new URLSearchParams({ ...params, access_token: IG_TOKEN });
  const url = method === "GET" ? `${G}/${path}?${body}` : `${G}/${path}`;
  const r = await fetch(url, method === "GET" ? {} : { method, body });
  const j = await r.json();
  if (j.error) throw new Error(j.error.error_user_msg || j.error.message);
  return j;
}

async function publishToIG(p) {
  const params = p.format === "story"
    ? { image_url: p.url, media_type: "STORIES" }
    : { image_url: p.url, caption: p.caption || "" };
  const { id: creation } = await api(`${IG_USER_ID}/media`, params);
  // esperar a que Instagram procese la imagen
  for (let i = 0; i < 20; i++) {
    const s = await api(creation, { fields: "status_code" }, "GET");
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error("Instagram no pudo procesar la imagen (" + s.status_code + ")");
    await sleep(3000);
  }
  const { id } = await api(`${IG_USER_ID}/media_publish`, { creation_id: creation });
  const m = await api(id, { fields: "permalink" }, "GET").catch(() => ({}));
  return { id, permalink: m.permalink || null };
}

const now = Timestamp.now();
const snap = await db.collection("posts").where("status", "==", "scheduled").get();
const due = snap.docs.filter(d => d.data().scheduledAt && d.data().scheduledAt.toMillis() <= now.toMillis())
  .sort((a, b) => a.data().scheduledAt.toMillis() - b.data().scheduledAt.toMillis());
console.log(`Aprobadas pendientes: ${snap.size} · Para publicar ahora: ${due.length}`);

for (const d of due) {
  // bloqueo: pasar a "publishing" solo si sigue "scheduled" (evita publicar dos veces)
  const ok = await db.runTransaction(async t => {
    const cur = await t.get(d.ref);
    if (cur.data().status !== "scheduled") return false;
    t.update(d.ref, { status: "publishing", updatedAt: FieldValue.serverTimestamp() });
    return true;
  });
  if (!ok) continue;
  const p = d.data();
  try {
    if (DRY_RUN) { console.log("[prueba] publicaría", d.id, p.url); await d.ref.update({ status: "scheduled" }); continue; }
    const r = await publishToIG(p);
    await d.ref.update({ status: "published", igMediaId: r.id, permalink: r.permalink, publishedAt: FieldValue.serverTimestamp(), error: null, updatedAt: FieldValue.serverTimestamp() });
    console.log("Publicada", d.id, r.permalink || r.id);
  } catch (e) {
    await d.ref.update({ status: "error", error: String(e.message).slice(0, 300), updatedAt: FieldValue.serverTimestamp() });
    console.error("Error", d.id, e.message);
  }
}
