// Pedidos de cambios en la web de AutoCam.
// El panel guarda los mensajes de Marcelo en la colección `edits`; este script se los pasa
// a Claude Code sobre el repo de la web, arma una vista previa en Firebase y, cuando Marcelo
// aprueba, publica en autocamrosario.com.
//   node editor.js check  -> escribe has_work=true|false en $GITHUB_OUTPUT
//   node editor.js run    -> procesa descartes, aprobaciones y pedidos pendientes
// OJO: los logs de este repo son públicos. Solo se imprimen ids y estados, nunca textos.
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PROJECT = "autocam-rosario-web-83f35";
const MIN = 60_000;
const { FIREBASE_SA, CLAUDE_CODE_OAUTH_TOKEN, SITE_DIR, GITHUB_OUTPUT } = process.env;
if (!FIREBASE_SA) throw new Error("Falta el secreto FIREBASE_SA");

initializeApp({ credential: cert(JSON.parse(FIREBASE_SA)) });
const db = getFirestore();
const EDITS = db.collection("edits");
const SITE_REF = db.doc("site/content");
const ts = () => FieldValue.serverTimestamp();

/* ---------- utilidades ---------- */
const branchOf = t => `pedido/${t}`;
const channelOf = t => "p-" + t.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20);
const millis = v => (v && typeof v.toMillis === "function" ? v.toMillis() : 0);
const byDate = (a, b) => millis(a.data().createdAt) - millis(b.data().createdAt);
const threadOf = d => d.data().thread || d.id;
const tail = (s, n = 400) => String(s ?? "").trim().slice(-n);
// error con un mensaje amable para Marcelo (friendly) y el detalle técnico en message
const fail = (friendly, detail) => Object.assign(new Error(detail || friendly), { friendly });

// entorno sin secretos para git y para node build.js (el código lo puede tocar Claude)
const SECRET_VARS = ["FIREBASE_SA", "CLAUDE_CODE_OAUTH_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS"];
const SAFE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_VARS.includes(k)));

function run(cmd, args, { cwd = SITE_DIR, env = SAFE_ENV, input, timeout, ok = false } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, input, timeout, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error) {
    if (ok) return r;
    throw new Error(`${cmd} ${args[0] || ""}: ${r.error.code === "ETIMEDOUT" ? "tardó demasiado" : r.error.message}`);
  }
  if (r.status !== 0 && !ok) throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} salió con ${r.status}: ${tail(r.stderr || r.stdout)}`);
  return r;
}
const git = (...a) => run("git", a);
const gitOk = (...a) => run("git", a, { ok: true }).status === 0;
const hasChanges = () => git("status", "--porcelain").stdout.trim() !== "";
const remoteHas = b => gitOk("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`);

// firebase-tools con la cuenta de servicio: el archivo existe solo mientras corre el comando
function firebase(args, ok = false) {
  const f = path.join(os.tmpdir(), `fb-sa-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(f, FIREBASE_SA, { mode: 0o600 });
  try {
    return run("firebase", [...args, "--project", PROJECT, "--non-interactive"],
      { env: { ...SAFE_ENV, GOOGLE_APPLICATION_CREDENTIALS: f }, timeout: 10 * MIN, ok });
  } finally { fs.rmSync(f, { force: true }); }
}

async function readLive() {
  const s = await SITE_REF.get();
  const j = s.exists ? s.data().json : null;
  try { return j ? JSON.parse(j) : {}; } catch { return {}; }
}
const patchFile = () => path.join(SITE_DIR, ".draft", "patch.json");
function readPatch() {
  try { return JSON.parse(fs.readFileSync(patchFile(), "utf8")); } catch { return {}; }
}

// deja el repo limpio y con las ramas remotas al día
function prepare() {
  gitOk("merge", "--abort");
  git("reset", "-q", "--hard");
  git("clean", "-fdq");
  git("fetch", "-q", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*");
}

// archivos que Claude no puede tocar: se revierten (o se borran si son nuevos)
const FORBIDDEN = ["public/admin/", "firestore.rules", "firebase.json", ".firebaserc", ".github/", "android/",
  "publisher/", "CLAUDE.md", "public/.well-known/", "public/google3ef80471d92dae98.html"];
const isForbidden = p => FORBIDDEN.some(f => (f.endsWith("/") ? p.startsWith(f) : p === f));
function revertForbidden() {
  const out = git("status", "--porcelain", "-z", "-uall").stdout.split("\0");
  const bad = new Set();
  for (let i = 0; i < out.length; i++) {
    const e = out[i];
    if (!e) continue;
    const xy = e.slice(0, 2);
    const paths = [e.slice(3)];
    if (xy[0] === "R" || xy[0] === "C") paths.push(out[++i]); // con -z el origen del renombre va aparte
    for (const p of paths) if (p && isForbidden(p)) bad.add(p);
  }
  for (const p of bad) {
    gitOk("reset", "-q", "--", p);
    if (gitOk("cat-file", "-e", `HEAD:${p}`)) gitOk("checkout", "HEAD", "--", p);
    else fs.rmSync(path.join(SITE_DIR, p), { force: true, recursive: true });
  }
  return [...bad];
}

async function claim(ref, from, to) {
  return db.runTransaction(async t => {
    const c = await t.get(ref);
    if (c.data()?.status !== from) return false;
    t.update(ref, { status: to, startedAt: ts() });
    return true;
  });
}
async function markError(ref, e, def) {
  console.error("error", ref.id);
  await ref.update({ status: "error", error: e.friendly || def, errorDetail: tail(e.message, 500), doneAt: ts() })
    .catch(() => console.error("no se pudo marcar el error", ref.id));
}

/* ---------- Claude ---------- */
function buildPrompt(m, history) {
  const q = s => String(s ?? "").replace(/"""/g, '"”"');
  const photos = (Array.isArray(m.photos) ? m.photos : []).filter(u => /^https:\/\/res\.cloudinary\.com\//.test(String(u)));
  let p = `Marcelo, el dueño de AutoCam, te pide este cambio en la web desde el panel:\n"""\n${q(m.text)}\n"""\n`;
  if (photos.length) p += `\nFotos adjuntas (usalas tal cual, son URLs de Cloudinary):\n${photos.map(u => "- " + u).join("\n")}\n`;
  if (history.length) {
    p += `\nConversación anterior de este pedido (ya está aplicado en esta rama):\n`;
    p += history.map(h => `Marcelo: ${q(h.text)}\nVos: ${q(h.reply)}`).join("\n\n") + "\n";
  }
  p += `\nSeguí CLAUDE.md. Tu respuesta final es el mensaje que va a leer Marcelo.`;
  return p;
}

function askClaude(prompt, timeout) {
  if (!CLAUDE_CODE_OAUTH_TOKEN) throw fail("Falta configurar la conexión con Claude. Avisale a Facundo.", "falta CLAUDE_CODE_OAUTH_TOKEN");
  // entorno mínimo: nunca le llegan las credenciales de Firebase
  const env = { PATH: process.env.PATH, HOME: process.env.HOME || os.homedir(), CLAUDE_CODE_OAUTH_TOKEN, CI: "1", LANG: process.env.LANG || "C.UTF-8" };
  // el pedido va por stdin (evita límites de longitud y que se confunda con opciones)
  const r = spawnSync("claude", ["-p", "--output-format", "json", "--model", "sonnet", "--permission-mode", "acceptEdits",
    "--allowedTools", "Read,Edit,Write,Glob,Grep,Bash(node build.js:*)", "--max-turns", "60"],
  { cwd: SITE_DIR, env, input: prompt, timeout, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error) {
    if (r.error.code === "ETIMEDOUT") throw fail("Tardé demasiado con este pedido. Probá pedirlo más simple o en partes.", "claude: timeout");
    throw new Error("claude: " + r.error.message);
  }
  let j;
  try { j = JSON.parse(r.stdout.trim().split("\n").pop()); }
  catch { throw new Error(`claude no devolvió JSON (código ${r.status}): ${tail(r.stderr)}`); }
  if (j.is_error || j.subtype !== "success" || !j.result) {
    const friendly = j.subtype === "error_max_turns" ? "El pedido resultó muy largo. Probá dividirlo en partes más chicas." : undefined;
    throw fail(friendly, `claude terminó con error (${j.subtype || "?"}): ${tail(j.result || r.stderr, 300)}`);
  }
  return String(j.result).trim();
}

function previewUrl(out) {
  try {
    const res = JSON.parse(out).result || {};
    if (res[PROJECT]?.url) return res[PROJECT].url;
    for (const v of Object.values(res)) if (v && v.url) return v.url;
  } catch { /* abajo probamos con una expresión regular */ }
  const m = String(out).match(/https:\/\/[a-z0-9-]+--[a-z0-9-]+\.web\.app/);
  if (m) return m[0];
  throw new Error("no encontré la URL de la vista previa: " + tail(out, 200));
}

/* ---------- límite de uso: 3 mensajes a Claude por día (hora de Argentina) ----------
   El panel ya lo controla; esto es el respaldo para que nunca se gasten créditos de más. */
const MAX_PER_DAY = 3;
const LIMIT_MSG = "Excede el uso de tokens/créditos de hoy: se pueden hacer hasta 3 cambios por día. Mañana vas a poder pedir más.";
// inicio del día en Argentina (UTC-3, sin horario de verano)
const dayStartAR = ms => { const d = new Date(ms - 3 * 3600e3); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() + 3 * 3600e3); };
async function overLimit(d) {
  const t = millis(d.data().createdAt) || Date.now();
  const s = await EDITS.where("createdAt", ">=", dayStartAR(t)).get();
  return s.docs.filter(x => x.id !== d.id && !x.data().limited && millis(x.data().createdAt) < t).length >= MAX_PER_DAY;
}

/* ---------- pedido pendiente ---------- */
async function handlePending(d, claudeTimeout) {
  if (!(await claim(d.ref, "pending", "working"))) return;
  const m = d.data(), T = threadOf(d), B = branchOf(T);
  console.log("trabajando", d.id, "hilo", T);
  try {
    if (await overLimit(d)) {
      await d.ref.update({ status: "error", limited: true, error: LIMIT_MSG, doneAt: ts() });
      console.log("límite diario", d.id);
      return;
    }
    // 1) rama del hilo
    prepare();
    if (remoteHas(B)) git("checkout", "-q", "-f", "-B", B, `origin/${B}`);
    else git("checkout", "-q", "-f", "-B", B, "origin/main");

    // 2) contenido en vivo + lo que ya cambió este hilo
    const live = await readLive();
    const contentFile = path.join(SITE_DIR, "site-content.json");
    fs.writeFileSync(contentFile, JSON.stringify({ ...live, ...readPatch() }, null, 2));

    // 3) historial del hilo
    const prev = (await EDITS.where("thread", "==", T).get()).docs
      .filter(x => x.id !== d.id && millis(x.data().createdAt) < millis(m.createdAt) && x.data().reply)
      .sort(byDate).slice(-8).map(x => ({ text: x.data().text, reply: x.data().reply }));

    // 4) Claude trabaja
    let reply = askClaude(buildPrompt(m, prev), claudeTimeout);

    // 5) revertir lo prohibido
    if (revertForbidden().length) reply += "\n\n(Una parte tocaba archivos del panel que no se pueden cambiar desde acá, así que esa parte no se aplicó.)";

    // 6) cambios de contenido -> .draft/patch.json
    let after;
    try { after = JSON.parse(fs.readFileSync(contentFile, "utf8")); }
    catch { throw fail("No pude guardar los textos porque quedaron con un error. Probá mandarlo de nuevo.", "site-content.json inválido"); }
    const newPatch = {};
    for (const k of Object.keys(after)) if (JSON.stringify(after[k]) !== JSON.stringify(live[k])) newPatch[k] = after[k];
    const patchKeys = Object.keys(newPatch);
    if (patchKeys.length) {
      fs.mkdirSync(path.dirname(patchFile()), { recursive: true });
      fs.writeFileSync(patchFile(), JSON.stringify(newPatch, null, 2) + "\n");
    } else fs.rmSync(patchFile(), { force: true });

    // 7) guardar en la rama
    if (hasChanges()) {
      git("add", "-A");
      git("commit", "-q", "-m", "Pedido: " + String(m.text || "").replace(/\s+/g, " ").trim().slice(0, 70));
      git("push", "-q", "-u", "origin", B);
    }

    // 8) vista previa si el hilo cambió algo
    const files = git("diff", "--name-only", "origin/main...HEAD").stdout.split("\n").filter(Boolean);
    const code = files.filter(f => !f.startsWith(".draft/"));
    if (!files.length && !patchKeys.length) {
      await d.ref.update({ status: "answered", reply, error: null, doneAt: ts() });
      console.log("respondido", d.id);
      return;
    }
    run("node", ["build.js", "--draft", "site-content.json"], { timeout: 3 * MIN });
    const url = previewUrl(firebase(["hosting:channel:deploy", channelOf(T), "--expires", "7d", "--json"]).stdout);
    const changed = code.slice(0, 40);
    if (patchKeys.length) changed.push("contenido: " + patchKeys.join(", "));
    await d.ref.update({ status: "preview", previewUrl: url, reply, changed, error: null, doneAt: ts() });
    console.log("vista previa lista", d.id);
  } catch (e) {
    await markError(d.ref, e, "Algo falló mientras preparaba el cambio. Probá mandarlo de nuevo en un rato.");
  }
}

/* ---------- aprobar: publicar en la web ---------- */
async function approve(d) {
  if (!(await claim(d.ref, "approve", "publishing"))) return;
  const T = threadOf(d), B = branchOf(T);
  console.log("publicando", d.id, "hilo", T);
  try {
    prepare();
    git("checkout", "-q", "-f", "-B", "main", "origin/main");
    if (remoteHas(B)) {
      if (!gitOk("merge", "--no-ff", "-q", `origin/${B}`, "-m", `Publicar pedido ${T}`)) {
        gitOk("merge", "--abort");
        throw fail("Hubo un conflicto con otro cambio. Descartalo y pedilo de nuevo.", "conflicto al unir " + B);
      }
      const patch = readPatch();
      const keys = Object.keys(patch);
      run("node", ["build.js"], { timeout: 3 * MIN });
      if (fs.existsSync(path.join(SITE_DIR, ".draft"))) git("rm", "-r", "-q", "--ignore-unmatch", ".draft");
      fs.rmSync(path.join(SITE_DIR, ".draft"), { force: true, recursive: true });
      git("add", "-A");
      if (hasChanges()) git("commit", "-q", "-m", keys.length ? `Aplicar contenido del pedido ${T}` : `Build del pedido ${T}`);
      // primero se sube main (fuente de verdad) y después se publica: si el push falla no queda
      // en la web algo que no está en el repo
      git("push", "-q", "origin", "main");
      firebase(["deploy", "--only", "hosting"]);
      if (keys.length) {
        const live = await readLive();
        await SITE_REF.set({ json: JSON.stringify({ ...live, ...patch }), updatedAt: ts() }, { merge: true });
      }
    }
    run("git", ["push", "-q", "origin", "--delete", B], { ok: true });
    firebase(["hosting:channel:delete", channelOf(T), "--force"], true);
    await d.ref.update({ status: "published", publishedAt: ts(), error: null });
    console.log("publicado", d.id);
  } catch (e) {
    await markError(d.ref, e, "No pude publicar el cambio. Probá de nuevo en un rato.");
  }
}

/* ---------- descartar ---------- */
async function discard(d) {
  const T = threadOf(d);
  run("git", ["push", "-q", "origin", "--delete", branchOf(T)], { ok: true });
  firebase(["hosting:channel:delete", channelOf(T), "--force"], true);
  await d.ref.update({ status: "discarded", doneAt: ts() });
  console.log("descartado", d.id);
}

/* ---------- modos ---------- */
const mode = process.argv[2];
if (mode === "check") {
  // trabajos que quedaron colgados (el job se cortó)
  const stuck = await EDITS.where("status", "in", ["working", "publishing"]).get();
  for (const d of stuck.docs) {
    if (Date.now() - millis(d.data().startedAt) > 40 * MIN) {
      await d.ref.update({ status: "error", error: "Se cortó mientras trabajaba. Probá mandarlo de nuevo.", doneAt: ts() });
      console.log("colgado -> error", d.id);
    }
  }
  const s = await EDITS.where("status", "in", ["pending", "approve", "discard"]).limit(1).get();
  const has = !s.empty;
  if (GITHUB_OUTPUT) fs.appendFileSync(GITHUB_OUTPUT, `has_work=${has}\n`);
  console.log("has_work=" + has);
} else if (mode === "run") {
  if (!SITE_DIR || !fs.existsSync(path.join(SITE_DIR, ".git"))) throw new Error("Falta SITE_DIR con el repo de la web");
  git("config", "user.name", "Claude (pedidos web)");
  git("config", "user.email", "pedidos@autocamrosario.app");
  // el job tiene 35 min; dejamos margen para instalar y para el build/deploy del último pedido
  const DEADLINE = Date.now() + 30 * MIN;
  const seen = new Set();
  for (;;) {
    // primero descartes y aprobaciones (rápidos), en orden de llegada
    const dec = (await EDITS.where("status", "in", ["approve", "discard"]).get()).docs.sort(byDate);
    for (const d of dec) {
      if (d.data().status === "approve") await approve(d);
      else await discard(d).catch(e => markError(d.ref, e, "No pude descartar el cambio."));
    }
    // después un pedido pendiente, el más viejo (así los del mismo hilo van en orden)
    const left = DEADLINE - Date.now();
    if (left < 12 * MIN) break;
    const d = (await EDITS.where("status", "==", "pending").get()).docs.filter(x => !seen.has(x.id)).sort(byDate)[0];
    if (!d) break;
    seen.add(d.id);
    await handlePending(d, Math.min(20 * MIN, left - 4 * MIN));
  }
  console.log("listo");
} else {
  console.error("Uso: node editor.js check|run");
  process.exit(1);
}
