// Coach Vision — application (vanilla, ES modules, sans build, sans service worker).
// Aucun appel réseau entre le départ et la fin de séance. Le serveur ne reçoit que des métriques.
import {
  SetCounter, STATES, QUALITY, canEndSet, assessQuality, vis,
  EXERCISES, makeDetector, resolveVariant, positionCheck, exerciseLabel, estimateKcal,
} from "./detector.mjs";
import { Voice, repAnnouncement, PHRASES } from "./voice.js";
import { createPoseLandmarker, startCamera, stopCamera, listCameras, guessFacing, cameraSupported, SKELETON } from "./pose.js";

const $ = (id) => document.getElementById(id);
const DEBUG = new URLSearchParams(location.search).get("debug") === "1";
const QUEUE_KEY = "cv_queue";
const REJECTED_KEY = "cv_rejected";
const SETTINGS_KEY = "cv_settings";

// ------------------------------------------------------------------ stockage tolérant
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
  },
};

const DEFAULT_WEIGHT = 70.0;
const settings = Object.assign(
  { sets: 3, reps: 10, rest: 60, facing: "environment", deviceId: "", skeleton: true,
    exercise: "pushup", variant: "classic", weight: DEFAULT_WEIGHT },
  store.get(SETTINGS_KEY, {}));
if (!EXERCISES[settings.exercise]) settings.exercise = "pushup";
settings.variant = resolveVariant(settings.exercise, settings.variant);
if (!(settings.weight >= 30 && settings.weight <= 200)) settings.weight = DEFAULT_WEIGHT;
const saveSettings = () => store.set(SETTINGS_KEY, settings);
const round1 = (x) => Math.round(x * 10) / 10;

const voice = new Voice();

// ------------------------------------------------------------------ bandeau (jamais d'alert())
let bannerTimer = null;
function banner(text, { kind = "error", ms = 7000 } = {}) {
  const el = $("banner");
  $("banner-text").textContent = text;
  el.classList.toggle("info", kind === "info");
  el.classList.add("show");
  clearTimeout(bannerTimer);
  if (ms) bannerTimer = setTimeout(() => el.classList.remove("show"), ms);
}
$("banner-close").addEventListener("click", () => $("banner").classList.remove("show"));
window.addEventListener("error", (e) => { if (DEBUG) banner(`Erreur : ${e.message}`); });
window.addEventListener("unhandledrejection", (e) => { if (DEBUG) banner(`Erreur : ${e.reason && e.reason.message || e.reason}`); });

function setView(name) {
  document.body.dataset.view = name;
  window.scrollTo(0, 0);
}

// ------------------------------------------------------------------ PREP : réglages
const PREP_SUB = {
  pushup: "Pose le téléphone au sol à 2 m, de profil. Tout le corps doit être visible.",
  dips: "Chaise stable derrière toi, téléphone à 2 m, de profil. Corps et mains visibles.",
};
function renderSettings() {
  for (const st of document.querySelectorAll(".stepper")) {
    const key = st.dataset.key;
    const out = st.querySelector("output");
    if (out) out.textContent = settings[key] + (st.dataset.suffix || "");
    const input = st.querySelector("input");
    if (input && document.activeElement !== input) input.value = settings[key].toFixed(Number(st.dataset.decimals || 0)).replace(".", ",");
  }
  for (const b of document.querySelectorAll("[data-ex]")) b.setAttribute("aria-pressed", String(b.dataset.ex === settings.exercise));
  const variants = EXERCISES[settings.exercise].variants;
  const group = $("variant-group");
  group.innerHTML = "";
  for (const [key, v] of Object.entries(variants)) {
    const b = document.createElement("button");
    b.type = "button"; b.dataset.variant = key; b.textContent = v.label;
    b.setAttribute("aria-pressed", String(key === settings.variant));
    group.append(b);
  }
  $("prep-sub").textContent = PREP_SUB[settings.exercise];
  $("cam-back").setAttribute("aria-pressed", String(settings.facing === "environment"));
  $("cam-front").setAttribute("aria-pressed", String(settings.facing === "user"));
  renderSoundButton();
}
function stepSetting(st, dir) {
  const key = st.dataset.key, step = Number(st.dataset.step), min = Number(st.dataset.min), max = Number(st.dataset.max);
  const dec = Number(st.dataset.decimals || 0), f = 10 ** dec;
  settings[key] = Math.min(max, Math.max(min, Math.round((settings[key] + dir * step) * f) / f));
  saveSettings(); renderSettings();
}
for (const st of document.querySelectorAll(".stepper")) {
  // appui maintenu = répétition accélérée (utile pour le poids, pas de 0,1 kg)
  let timer = null, delay = 0;
  const stop = () => { clearTimeout(timer); timer = null; };
  st.addEventListener("pointerdown", (e) => {
    const b = e.target.closest("button[data-d]");
    if (!b) return;
    e.preventDefault();
    const dir = Number(b.dataset.d);
    stepSetting(st, dir);
    delay = 450;
    const again = () => { stepSetting(st, dir); delay = Math.max(40, delay * 0.8); timer = setTimeout(again, delay); };
    timer = setTimeout(again, delay);
  });
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) st.addEventListener(ev, stop);
  st.addEventListener("click", (e) => {   // clavier (Entrée/Espace) : pas de pointerdown
    const b = e.target.closest("button[data-d]");
    if (b && e.detail === 0) stepSetting(st, Number(b.dataset.d));
  });
  const input = st.querySelector("input");
  if (input) {
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
    input.addEventListener("change", () => {
      const v = Number(String(input.value).replace(",", "."));
      const min = Number(st.dataset.min), max = Number(st.dataset.max);
      if (Number.isFinite(v)) settings[st.dataset.key] = round1(Math.min(max, Math.max(min, v)));
      saveSettings(); renderSettings();
    });
  }
}
for (const b of document.querySelectorAll("[data-ex]")) {
  b.addEventListener("click", () => {
    if (settings.exercise === b.dataset.ex) return;
    settings.exercise = b.dataset.ex;
    settings.variant = EXERCISES[settings.exercise].defaultVariant;
    saveSettings(); renderSettings();
  });
}
$("variant-group").addEventListener("click", (e) => {
  const b = e.target.closest("[data-variant]");
  if (!b) return;
  settings.variant = resolveVariant(settings.exercise, b.dataset.variant);
  saveSettings(); renderSettings();
});
function chooseFacing(facing) {
  settings.facing = facing; settings.deviceId = ""; saveSettings(); renderSettings();
  const sel = $("cam-device"); if (sel) sel.value = "";
  if (cam.stream) restartCamera();
}
$("cam-back").addEventListener("click", () => chooseFacing("environment"));
$("cam-front").addEventListener("click", () => chooseFacing("user"));
$("cam-device").addEventListener("change", (e) => {
  settings.deviceId = e.target.value;
  const opt = e.target.selectedOptions[0];
  const f = opt ? guessFacing(opt.textContent) : "";
  if (f) settings.facing = f;
  saveSettings(); renderSettings();
  if (cam.stream) restartCamera();
});

function renderSoundButton() {
  const b = $("btn-sound");
  b.textContent = voice.enabled ? "🔊 Son activé" : "🔇 Activer le son";
  b.setAttribute("aria-pressed", String(voice.enabled));
  b.classList.toggle("primary", voice.enabled);
  b.classList.toggle("ghost", !voice.enabled);
  $("btn-mute").textContent = voice.enabled ? "🔊" : "🔇";
  $("btn-mute").setAttribute("aria-label", voice.enabled ? "Couper le son" : "Activer le son");
}
$("btn-sound").addEventListener("click", () => {
  voice.setEnabled(!voice.enabled);
  if (voice.enabled) voice.say("Son activé.");
  renderSoundButton();
});
$("btn-mute").addEventListener("click", () => { voice.setEnabled(!voice.enabled); renderSoundButton(); });
$("btn-skel").addEventListener("click", () => {
  settings.skeleton = !settings.skeleton; saveSettings();
  $("btn-skel").setAttribute("aria-pressed", String(settings.skeleton));
  $("btn-skel").style.opacity = settings.skeleton ? "1" : ".5";
  if (!settings.skeleton) clearOverlay();
});

// ------------------------------------------------------------------ moteur + caméra
const engine = { promise: null, landmarker: null, mode: null, delegate: null };
const cam = { stream: null, facing: null };
const video = $("video");
const canvas = $("overlay");
const ctx = canvas.getContext("2d");

function ensureEngine() {
  if (engine.promise) return engine.promise;
  $("engine-status").textContent = "Chargement du modèle…";
  engine.promise = createPoseLandmarker()
    .then((r) => {
      Object.assign(engine, r);
      $("engine-status").textContent = `Modèle prêt (${r.delegate}, ${r.loadMs} ms).`;
      $("cdn-badge").classList.toggle("show", r.mode === "cdn");
      return r;
    })
    .catch((err) => {
      engine.promise = null;
      $("engine-status").textContent = "Modèle indisponible.";
      throw err;
    });
  return engine.promise;
}

async function ensureCamera() {
  if (!cameraSupported()) throw Object.assign(new Error("camera"), { name: "NoCamera" });
  if (cam.stream && cam.stream.active) return cam.stream;
  cam.stream = await startCamera(video, { facing: settings.facing, deviceId: settings.deviceId });
  const track = cam.stream.getVideoTracks()[0];
  const actualFacing = (track && track.getSettings && track.getSettings().facingMode) || settings.facing;
  cam.facing = actualFacing;
  $("stage").classList.toggle("mirror", actualFacing === "user");
  populateDevices();
  return cam.stream;
}
async function restartCamera() {
  stopCamera(cam.stream); cam.stream = null;
  try { await ensureCamera(); } catch (err) { reportCameraError(err); }
}
async function populateDevices() {
  const cams = await listCameras();
  const sel = $("cam-device");
  if (cams.length <= 2) { sel.hidden = true; return; }
  sel.innerHTML = "";
  const auto = document.createElement("option"); auto.value = ""; auto.textContent = "Caméra : automatique"; sel.append(auto);
  cams.forEach((c, i) => {
    const o = document.createElement("option");
    o.value = c.deviceId; o.textContent = c.label || `Caméra ${i + 1}`;
    sel.append(o);
  });
  sel.value = settings.deviceId || "";
  sel.hidden = false;
}
function reportCameraError(err) {
  const name = err && err.name;
  if (name === "NoCamera") banner("Caméra indisponible : ouvre l'application en HTTPS dans Safari.");
  else if (name === "NotAllowedError") banner("Accès caméra refusé. Autorise-le dans Réglages › Safari › Caméra, puis réessaie.");
  else if (name === "NotReadableError") banner("Caméra occupée par une autre application.");
  else banner("Impossible de démarrer la caméra.");
}
function reportEngineError() {
  banner("Impossible de charger le modèle de détection (local et CDN). Vérifie la connexion puis réessaie.");
}

// ------------------------------------------------------------------ boucle d'inférence
const loop = { running: false, lastVideoTime: -1, handler: null, msPerFrame: 0, fps: 0, lastTs: 0 };
function startLoop(handler) {
  loop.handler = handler;
  if (loop.running) return;
  loop.running = true;
  requestAnimationFrame(tick);
}
function stopLoop() { loop.running = false; loop.handler = null; clearOverlay(); }
function tick() {
  if (!loop.running) return;
  requestAnimationFrame(tick);
  if (!engine.landmarker || video.readyState < 2 || video.currentTime === loop.lastVideoTime) return;
  loop.lastVideoTime = video.currentTime;
  const now = performance.now();
  let lms = null;
  try {
    const res = engine.landmarker.detectForVideo(video, now);
    lms = res && res.landmarks && res.landmarks[0] ? res.landmarks[0] : null;
  } catch (err) {
    if (DEBUG) banner(`Inférence : ${err.message}`, { ms: 3000 });
    return;
  }
  const dt = performance.now() - now;
  loop.msPerFrame = loop.msPerFrame ? loop.msPerFrame * 0.9 + dt * 0.1 : dt;
  if (loop.lastTs) loop.fps = loop.fps ? loop.fps * 0.9 + (1000 / (now - loop.lastTs)) * 0.1 : 1000 / (now - loop.lastTs);
  loop.lastTs = now;
  if (loop.handler) loop.handler(lms, now);
}

// ------------------------------------------------------------------ squelette
function resizeCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w, h };
}
function clearOverlay() { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height); }
function drawSkeleton(lms, side) {
  const { w, h } = resizeCanvas();
  ctx.clearRect(0, 0, w, h);
  if (!lms || !settings.skeleton) return;
  const vw = video.videoWidth || 640, vh = video.videoHeight || 480;
  const scale = Math.max(w / vw, h / vh);
  const dx = (w - vw * scale) / 2, dy = (h - vh * scale) / 2;
  const P = (l) => [l.x * vw * scale + dx, l.y * vh * scale + dy];
  const active = side === "right" ? new Set([12, 14, 16]) : new Set([11, 13, 15]);
  ctx.lineCap = "round";
  for (const [a, b] of SKELETON) {
    const la = lms[a], lb = lms[b];
    if (!la || !lb || vis(la) < 0.5 || vis(lb) < 0.5) continue;
    const hot = active.has(a) && active.has(b);
    ctx.strokeStyle = hot ? "#3ddc84" : "rgba(255,255,255,.75)";
    ctx.lineWidth = hot ? 9 : 5;
    const [x1, y1] = P(la), [x2, y2] = P(lb);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  }
  for (const i of [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]) {
    const l = lms[i];
    if (!l || vis(l) < 0.5) continue;
    const [x, y] = P(l);
    ctx.fillStyle = active.has(i) ? "#3ddc84" : "#ffffff";
    ctx.beginPath(); ctx.arc(x, y, active.has(i) ? 9 : 6, 0, Math.PI * 2); ctx.fill();
  }
}

// ------------------------------------------------------------------ wake lock
const wake = { lock: null, wanted: false };
async function acquireWakeLock() {
  wake.wanted = true;
  try {
    if (!("wakeLock" in navigator) || wake.lock) return;
    wake.lock = await navigator.wakeLock.request("screen");
    wake.lock.addEventListener("release", () => { wake.lock = null; });
  } catch { /* échec silencieux */ }
}
function releaseWakeLock() {
  wake.wanted = false;
  try { if (wake.lock) wake.lock.release(); } catch { /* ignoré */ }
  wake.lock = null;
}

// ------------------------------------------------------------------ messages
const QUALITY_MSG = {
  [QUALITY.TOO_CLOSE]: "Recule le téléphone",
  [QUALITY.BODY_PARTLY_OUT]: "Entre entièrement dans le cadre",
  [QUALITY.LOW_VISIBILITY]: "Je ne te vois pas bien",
};
const STATE_TEXT = {
  pushup: { notReady: "Bras tendus", up: "Monte" },
  dips: { notReady: "Mains sur la chaise", up: "Remonte" },
};
function stateLabel(out, total, exercise = "pushup") {
  const t = STATE_TEXT[exercise] || STATE_TEXT.pushup;
  if (out.paused) return ["Pause", "warn"];
  switch (out.state) {
    case STATES.REP_COMPLETED: return ["Bien !", "go"];
    case STATES.UP: return [total === 0 ? "Prêt" : "Descends", "go"];
    case STATES.DESCENDING: return ["Descends", "go"];
    case STATES.DOWN: case STATES.ASCENDING: return [t.up, "go"];
    default: return out.quality === QUALITY.OK ? [t.notReady, "warn"] : ["Hors cadre", "bad"];
  }
}

// ------------------------------------------------------------------ test de position
const testState = { okSince: 0 };
$("btn-test").addEventListener("click", async () => {
  voice.unlock(); // geste utilisateur
  try { await ensureCamera(); } catch (err) { reportCameraError(err); return; }
  setView("test");
  $("test-msg").textContent = "Chargement du modèle…";
  try { await ensureEngine(); } catch { reportEngineError(); setView("prep"); return; }
  $("test-msg").textContent = "Mets-toi en place…";
  testState.okSince = 0;
  startLoop(onTestFrame);
});
$("btn-test-done").addEventListener("click", () => { stopLoop(); setView("prep"); });
function renderLights(checks) {
  const box = $("lights");
  if (box.childElementCount !== checks.length) {
    box.innerHTML = "";
    for (const c of checks) {
      const d = document.createElement("div");
      d.className = "light" + (c.optional ? " optional" : "");
      d.innerHTML = "<i></i><span></span>";
      d.querySelector("span").textContent = c.label;
      box.append(d);
    }
  }
  checks.forEach((c, i) => {
    const d = box.children[i];
    d.classList.toggle("ok", c.ok);
    if (d.querySelector("span").textContent !== c.label) d.querySelector("span").textContent = c.label;
  });
}
function onTestFrame(lms, now) {
  const aspect = (video.videoWidth || 4) / (video.videoHeight || 3);
  const res = positionCheck(lms, settings.exercise, settings.variant, aspect);
  renderLights(res.checks);
  $("test-msg").textContent = res.message || "Mets-toi en place…";
  if (res.allOk) {
    if (!testState.okSince) { testState.okSince = now; voice.say("Position parfaite."); }
  } else testState.okSince = 0;
  drawSkeleton(lms, lms ? (vis(lms[12]) + vis(lms[14]) + vis(lms[16]) > vis(lms[11]) + vis(lms[13]) + vis(lms[15]) ? "right" : "left") : null);
  debugPanel({ mode: "test", quality: res.quality, align: res.checks.map((c) => (c.ok ? "✓" : "✗")).join("") });
}

// ------------------------------------------------------------------ séance
let detector = makeDetector(settings.exercise, settings.variant);
let S = null; // séance en cours

function uuid4() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function logEvent(type, metadata = {}) {
  if (!S || S.events.length >= 300) return;
  S.events.push({ event_type: type, ts_ms: Math.max(0, Math.round(performance.now() - S.t0)), metadata });
}
function onDetectorEvent(e) {
  if (e.type === "lost_reset") logEvent("lost_reset", { gap_ms: e.gap_ms });
  else if (e.type === "too_fast") logEvent("too_fast", { duration_ms: e.duration_ms });
  else if (e.type === "partial_rep") logEvent("partial_rep", {});
  if (DEBUG) debugEvents.unshift(`${Math.round(e.ts)} ${e.type}${e.n ? " #" + e.n : ""}${e.duration_ms ? " " + e.duration_ms + "ms" : ""}`), debugEvents.splice(6);
}
/** Détecteur neuf pour l'exercice/variante de la séance (seuils propres à chacun). */
function newDetector() {
  detector = makeDetector(S.exercise, S.variant);
  detector.onEvent(onDetectorEvent);
  detector.setAspect((video.videoWidth || 4) / (video.videoHeight || 3));
}

$("btn-start").addEventListener("click", async () => {
  voice.unlock();                 // iOS : la synthèse vocale exige un geste
  acquireWakeLock();
  const btn = $("btn-start");
  btn.disabled = true;
  try {
    try { await ensureCamera(); } catch (err) { reportCameraError(err); releaseWakeLock(); return; }
    try { await ensureEngine(); } catch { reportEngineError(); releaseWakeLock(); return; }
    S = {
      id: uuid4(),
      startedAt: new Date(),
      t0: performance.now(),
      targetSets: settings.sets,
      targetReps: settings.reps,
      exercise: settings.exercise,
      variant: settings.variant,
      weight: settings.weight,
      restSec: settings.rest,
      sets: [],
      events: [],
      index: 0,
      mode: "idle",
      active: true,
    };
    if (engine.mode === "cdn") logEvent("model_cdn");
    if (engine.delegate === "CPU") logEvent("model_cpu");
    logEvent("session_start", { sets: S.targetSets, reps: S.targetReps, exercise: S.exercise, variant: S.variant });
    startSet(0);
  } finally {
    btn.disabled = false;
  }
});

let countdownTimers = [];
function clearCountdown() { countdownTimers.forEach(clearTimeout); countdownTimers = []; $("countdown").classList.remove("show"); }

function startSet(index) {
  S.index = index;
  S.counter = new SetCounter(S.targetReps);
  S.mode = "countdown";
  S.pausedMs = 0;
  newDetector();
  setView("session");
  renderSession({ state: STATES.NOT_READY, quality: QUALITY.OK });
  setPausedUI(false);

  const cd = $("countdown"), num = $("cd-num"), txt = $("cd-text");
  cd.classList.add("show"); num.textContent = ""; txt.textContent = PHRASES.prepare;
  voice.say(index > 0 ? `${PHRASES.next} ${PHRASES.prepare}` : PHRASES.prepare);
  startLoop(onSessionFrame);
  const at = (ms, fn) => countdownTimers.push(setTimeout(fn, ms));
  at(2200, () => { voice.say(PHRASES.go); num.textContent = "3"; txt.textContent = ""; });
  at(2900, () => { num.textContent = "2"; });
  at(3600, () => { num.textContent = "1"; });
  at(4300, () => { num.textContent = "Go"; });
  at(4800, () => {
    clearCountdown();
    newDetector();
    S.mode = "active";
    S.setStart = performance.now();
    logEvent("set_start", { set: index + 1 });
  });
}

function onSessionFrame(lms, now) {
  if (!S) return;
  if (S.mode === "active") {
    const out = detector.processFrame(lms, now); // feed suspendu pendant la pause : on n'arrive pas ici
    if (out.repCompleted) {
      S.counter.addAuto();
      bump();
      const say = repAnnouncement(S.counter.total, S.targetReps);
      if (say) voice.say(say);
    }
    renderSession(out);
    drawSkeleton(lms, out.side);
    maybeAutoEnd();
    if (!S) return; // la dernière série vient de clore la séance (S remis à null)
    debugPanel({ mode: S.mode, state: out.state, angle: out.angle, raw: out.rawAngle, vis: out.visibility, quality: out.quality, side: out.side });
  } else {
    // compte à rebours : on affiche seulement le cadrage, aucun comptage
    const quality = lms ? assessQuality(lms, null, detector.opts.minVisibility) : QUALITY.LOW_VISIBILITY;
    $("s-msg").textContent = quality === QUALITY.OK ? "" : QUALITY_MSG[quality];
    drawSkeleton(lms, null);
    debugPanel({ mode: S.mode, quality });
  }
}

function bump() {
  const el = $("s-count");
  el.classList.remove("bump"); void el.offsetWidth; el.classList.add("bump");
}

function renderSession(out) {
  const total = S.counter.total;
  $("s-set").textContent = `Série ${S.index + 1} / ${S.targetSets}`;
  $("s-count").innerHTML = `${total}<small> / ${S.targetReps}</small>`;
  $("s-progress").style.width = `${Math.min(100, (total / S.targetReps) * 100)}%`;
  const [label, tone] = stateLabel(out, total, S.exercise);
  const st = $("s-state");
  if (st.textContent !== label) st.textContent = label;
  st.dataset.tone = tone;
  if (S.mode === "active") $("s-msg").textContent = out.quality && out.quality !== QUALITY.OK ? QUALITY_MSG[out.quality] : "";
}

function maybeAutoEnd() {
  if (S && S.mode === "active" && S.counter.reached && canEndSet(detector.state)) endSet("auto");
}

function adjust(delta) {
  if (!S || (S.mode !== "active" && S.mode !== "paused")) return;
  if (S.counter.adjust(delta)) {
    logEvent(delta > 0 ? "manual_plus" : "manual_minus", { set: S.index + 1 });
    renderSession({ state: detector.state, quality: QUALITY.OK, paused: S.mode === "paused" });
    if (S.mode === "active") maybeAutoEnd();
  }
}
$("btn-plus").addEventListener("click", () => adjust(+1));
$("btn-minus").addEventListener("click", () => adjust(-1));

function setPausedUI(paused) {
  const b = $("btn-pause");
  b.textContent = paused ? "Reprendre" : "Pause";
  b.classList.toggle("paused", paused);
  $("pause-panel").classList.toggle("show", paused);
}
function pause() {
  if (!S || S.mode !== "active") return;
  S.mode = "paused";
  S.pauseStart = performance.now();
  detector.pause(); // pause = feed suspendu, pas un reset
  logEvent("pause", { set: S.index + 1 });
  setPausedUI(true);
  renderSession({ state: detector.state, quality: QUALITY.OK, paused: true });
}
function resume() {
  if (!S || S.mode !== "paused") return;
  S.pausedMs += performance.now() - S.pauseStart;
  detector.resume();
  S.mode = "active";
  logEvent("resume", { set: S.index + 1 });
  setPausedUI(false);
}
$("btn-pause").addEventListener("click", () => (S && S.mode === "paused" ? resume() : pause()));
$("btn-resume").addEventListener("click", resume);
$("btn-abort").addEventListener("click", () => {
  if (!S) return;
  if (S.mode === "paused") S.pausedMs += performance.now() - S.pauseStart;
  S.mode = "active";
  endSet("abort", { abort: true });
});
$("btn-endset").addEventListener("click", () => {
  if (!S) return;
  if (S.mode === "countdown") { clearCountdown(); S.setStart = performance.now(); }
  endSet("manual");
});

function endSet(reason, { abort = false } = {}) {
  if (!S || S.mode === "idle" || S.mode === "rest") return;
  if (S.mode === "paused") S.pausedMs += performance.now() - S.pauseStart;
  clearCountdown();
  setPausedUI(false);
  const now = performance.now();
  const duration = S.setStart ? Math.max(0, (now - S.setStart - S.pausedMs) / 1000) : 0;
  S.sets.push({
    set_number: S.index + 1,
    target_reps: S.targetReps,
    completed_reps: Math.min(500, S.counter.total),
    duration_s: round1(Math.min(7200, duration)),
    rest_duration_s: 0,
    manual_corrections: Math.min(1000, S.counter.corrections),
  });
  logEvent("set_end", { set: S.index + 1, reps: S.counter.total, reason });
  S.mode = "idle";
  S.setStart = 0;
  const last = abort || S.index + 1 >= S.targetSets;
  const prefix = reason === "auto" ? `${S.counter.total}. ` : "";
  if (last) {
    voice.say(`${prefix}${PHRASES.sessionDone}`);
    finishSession(abort ? "aborted" : "completed");
  } else {
    voice.say(`${prefix}${PHRASES.setDone} ${PHRASES.rest}`);
    startRest();
  }
}

// ------------------------------------------------------------------ récupération
const RING = 2 * Math.PI * 88;
let restTimer = null;
function startRest() {
  stopLoop(); // pas d'inférence pendant la récup (batterie) ; la caméra reste ouverte
  S.mode = "rest";
  S.restStart = performance.now();
  logEvent("rest_start", { set: S.index + 1 });
  $("r-reps").textContent = S.sets[S.sets.length - 1].completed_reps;
  $("btn-next").textContent = `Démarrer la série ${S.index + 2}`;
  setView("rest");
  const bar = $("r-bar");
  bar.style.strokeDasharray = `${RING}`;
  const total = S.restSec * 1000;
  const update = () => {
    const left = Math.max(0, total - (performance.now() - S.restStart));
    $("r-sec").textContent = Math.ceil(left / 1000);
    bar.style.strokeDashoffset = `${total ? RING * (1 - left / total) : RING}`;
    if (left <= 0) endRest("timer");
  };
  update();
  clearInterval(restTimer);
  restTimer = setInterval(update, 250);
}
function endRest(reason) {
  if (!S || S.mode !== "rest") return;
  clearInterval(restTimer);
  const rest = (performance.now() - S.restStart) / 1000;
  S.sets[S.sets.length - 1].rest_duration_s = round1(Math.min(7200, rest));
  logEvent(reason === "skip" ? "rest_skipped" : "rest_end", { set: S.index + 1 });
  if (reason === "finish") { finishSession("completed_early"); return; }
  startSet(S.index + 1);
}
$("btn-next").addEventListener("click", () => endRest("next"));
$("btn-skip").addEventListener("click", () => endRest("skip"));
$("btn-finish").addEventListener("click", () => { voice.say(PHRASES.sessionDone); endRest("finish"); });

// ------------------------------------------------------------------ fin de séance
function fmtDur(s) {
  s = Math.round(s);
  const m = Math.floor(s / 60), r = s % 60;
  return m ? `${m} min ${String(r).padStart(2, "0")}` : `${r} s`;
}

function finishSession(status) {
  stopLoop();
  clearInterval(restTimer);
  clearCountdown();
  releaseWakeLock();
  stopCamera(cam.stream); cam.stream = null; // la caméra est coupée hors séance
  const completedAt = new Date();
  const totalReps = S.sets.reduce((a, s) => a + s.completed_reps, 0);
  const allDone = S.sets.length >= S.targetSets;
  logEvent("session_end", { sets: S.sets.length });
  const payload = {
    id: S.id,
    exercise_type: S.exercise,
    variant: S.variant,
    body_weight_kg: round1(S.weight),
    target_sets: S.targetSets,
    target_reps: S.targetReps,
    started_at: S.startedAt.toISOString(),
    completed_at: completedAt.toISOString(),
    status: status === "aborted" || !allDone ? "aborted" : "completed",
    total_reps: totalReps,
    total_duration_s: round1(Math.min(7200, (completedAt - S.startedAt) / 1000)),
    sets: S.sets.length ? S.sets : [{ set_number: 1, target_reps: S.targetReps, completed_reps: 0, duration_s: 0, rest_duration_s: 0, manual_corrections: 0 }],
    events: S.events,
  };
  S.active = false;
  enqueue(payload);
  renderResults(payload);
  S = null;
  setView("results");
  flushQueue(true);
}

function renderResults(p) {
  $("res-ex").textContent = exerciseLabel(p.exercise_type, p.variant);
  renderResultKcal(p);
  $("res-date").textContent = new Date(p.completed_at).toLocaleString("fr-FR", { dateStyle: "full", timeStyle: "short" });
  $("res-sets").textContent = `${p.sets.length} / ${p.target_sets}`;
  $("res-reps").textContent = p.total_reps;
  $("res-dur").textContent = fmtDur(p.total_duration_s);
  $("res-rest").textContent = fmtDur(p.sets.reduce((a, s) => a + s.rest_duration_s, 0));
  $("res-corr").textContent = p.sets.reduce((a, s) => a + s.manual_corrections, 0);
  const tb = $("res-table"); tb.innerHTML = "";
  for (const s of p.sets) {
    const tr = document.createElement("tr");
    for (const v of [s.set_number, `${s.completed_reps} / ${s.target_reps}`, fmtDur(s.duration_s), s.rest_duration_s ? fmtDur(s.rest_duration_s) : "–", s.manual_corrections]) {
      const td = document.createElement("td"); td.textContent = v; tr.append(td);
    }
    tb.append(tr);
  }
  $("res-sync").dataset.sid = p.id;
  updateSyncUI();
}
const resultCtx = { payload: null };
function renderResultKcal(p) {
  if (p) resultCtx.payload = p;
  const cur = resultCtx.payload;
  if (!cur) return;
  const server = sync.kcal[cur.id];
  const kcal = typeof server === "number" ? server : estimateKcal(cur.exercise_type, cur.variant, cur.total_reps, cur.body_weight_kg);
  $("res-kcal").textContent = `≈ ${fmtKcal(kcal)} kcal`;
}
function fmtKcal(x) { return (Math.round(x * 10) / 10).toLocaleString("fr-FR", { maximumFractionDigits: 1 }); }
$("btn-new").addEventListener("click", () => { setView("prep"); updateQueueNote(); });
$("btn-results-today").addEventListener("click", () => openToday());

// ------------------------------------------------------------------ file d'envoi (une coupure réseau ne perd jamais une séance)
const sync = { busy: false, attempt: 0, timer: null, authorized: null, kcal: {} };

function getQueue() { const q = store.get(QUEUE_KEY, []); return Array.isArray(q) ? q : []; }
function enqueue(payload) {
  const q = getQueue();
  if (!q.some((x) => x.id === payload.id)) q.push(payload);
  if (!store.set(QUEUE_KEY, q)) banner("Stockage local indisponible : la séance sera perdue si l'envoi échoue.");
}
function dequeue(id) { store.set(QUEUE_KEY, getQueue().filter((x) => x.id !== id)); }

function scheduleRetry() {
  clearTimeout(sync.timer);
  const delay = Math.min(5 * 60_000, 2000 * 2 ** sync.attempt) * (0.8 + Math.random() * 0.4);
  sync.attempt = Math.min(sync.attempt + 1, 10);
  sync.timer = setTimeout(() => flushQueue(), delay);
}

async function flushQueue(resetBackoff = false) {
  if (S && S.active) return; // jamais d'appel réseau pendant la séance
  if (sync.busy) return;
  if (resetBackoff) sync.attempt = 0;
  const queue = getQueue();
  if (!queue.length) { updateSyncUI(); return; }
  sync.busy = true;
  let failed = false;
  for (const item of queue) {
    try {
      const res = await fetch("api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(item),
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res.ok) {
        try { const data = await res.json(); if (typeof data.kcal === "number") sync.kcal[item.id] = data.kcal; } catch { /* réponse sans corps */ }
        dequeue(item.id); sync.authorized = true; continue;
      }
      if (res.status === 401) { sync.authorized = false; failed = true; break; }
      if ([400, 409, 413, 415, 422].includes(res.status)) {
        // refus définitif : on le met de côté au lieu de boucler, sans le perdre
        const rejected = store.get(REJECTED_KEY, []);
        rejected.push({ item, status: res.status, at: new Date().toISOString() });
        store.set(REJECTED_KEY, rejected.slice(-20));
        dequeue(item.id);
        banner("Une séance a été refusée par le serveur (gardée sur le téléphone).");
        continue;
      }
      failed = true; break;
    } catch {
      failed = true; break;
    }
  }
  sync.busy = false;
  if (failed && getQueue().length) scheduleRetry(); else sync.attempt = 0;
  updateSyncUI();
  updateQueueNote();
  renderResultKcal();
  if (!failed) loadHistory();
  if (document.body.dataset.view === "today") loadToday();
}

function updateSyncUI() {
  const el = $("res-sync");
  const sid = el.dataset.sid;
  if (!sid) return;
  const pending = getQueue().some((x) => x.id === sid);
  el.dataset.state = pending ? "pending" : "ok";
  el.textContent = pending ? (sync.authorized === false ? "en attente (non connecté)" : "en attente") : "envoyé ✔";
}
function updateQueueNote() {
  const n = getQueue().length;
  $("queue-note").textContent = n ? `${n} séance${n > 1 ? "s" : ""} en attente d'envoi.` : "";
  $("auth-note").classList.toggle("show", sync.authorized === false);
}

async function loadHistory() {
  if (S && S.active) return;
  try {
    const res = await fetch("api/sessions?limit=5", { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    const ul = $("history"); ul.innerHTML = "";
    for (const s of data.sessions || []) {
      const li = document.createElement("li");
      const d = new Date(s.completed_at || s.created_at);
      const b = document.createElement("b"); b.textContent = `${s.total_reps} · ${exerciseLabel(s.exercise_type, s.variant)}`;
      li.append(b, ` · ${s.target_sets} × ${s.target_reps} · ${d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" })} ${d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}`);
      ul.append(li);
    }
    $("history-card").hidden = !(data.sessions && data.sessions.length);
  } catch { /* hors ligne */ }
}

async function checkAuth() {
  try {
    const res = await fetch("api/me", { credentials: "same-origin", cache: "no-store" });
    sync.authorized = res.ok;
  } catch { /* hors ligne : on ne conclut rien */ }
  updateQueueNote();
}

window.addEventListener("online", () => flushQueue(true));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (wake.wanted) acquireWakeLock(); // ré-acquis au retour
    if (cam.stream && video.paused) video.play().catch(() => {});
    flushQueue(true);
  } else if (S && S.mode === "active") {
    pause(); // l'app passe en arrière-plan : feed suspendu
  }
});

// ------------------------------------------------------------------ AUJOURD'HUI (historique du jour modifiable)
const today = { items: [], confirmTimers: {} };

function dayBounds(d = new Date()) {
  const a = new Date(d); a.setHours(0, 0, 0, 0);          // minuit local
  const b = new Date(a); b.setDate(b.getDate() + 1);       // lendemain minuit local (gère les changements d'heure)
  return [a, b];
}
function inDay(iso, a, b) { const t = new Date(iso); return t >= a && t < b; }

/** Séance encore en file locale → même forme qu'une séance renvoyée par l'API. */
function fromQueued(q) {
  const exercise = EXERCISES[q.exercise_type] ? q.exercise_type : "pushup";
  const variant = resolveVariant(exercise, q.variant);
  const weight = q.body_weight_kg || DEFAULT_WEIGHT;
  return {
    id: q.id, exercise_type: exercise, variant, total_reps: q.total_reps, completed_at: q.completed_at,
    body_weight_kg: weight, kcal: estimateKcal(exercise, variant, q.total_reps, weight),
    sync_status: "pending", pending: true,
  };
}

/** Même règle que le serveur : l'écart part de la dernière série (0–500 par série, report en amont). */
function redistribute(sets, target) {
  let diff = target - sets.reduce((a, st) => a + st.completed_reps, 0);
  for (let i = sets.length - 1; i >= 0 && diff !== 0; i--) {
    const cur = sets[i].completed_reps;
    const next = diff > 0 ? Math.min(500, cur + diff) : Math.max(0, cur + diff);
    diff -= next - cur;
    sets[i].completed_reps = next;
  }
  return diff === 0;
}

function openToday() { setView("today"); renderToday(); loadToday(); }
$("btn-today").addEventListener("click", openToday);
$("btn-today-back").addEventListener("click", () => { setView("prep"); updateQueueNote(); });
$("btn-today-new").addEventListener("click", () => { setView("prep"); updateQueueNote(); });

async function loadToday() {
  if (S && S.active) return; // jamais d'appel réseau pendant la séance
  const [a, b] = dayBounds();
  const label = a.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  $("today-date").textContent = label.charAt(0).toUpperCase() + label.slice(1);
  let server = [], problem = null;
  try {
    const qs = `limit=100&from=${encodeURIComponent(a.toISOString())}&to=${encodeURIComponent(b.toISOString())}`;
    const res = await fetch(`api/sessions?${qs}`, { credentials: "same-origin", cache: "no-store" });
    if (res.status === 401) { sync.authorized = false; problem = "auth"; }
    else if (res.ok) { server = (await res.json()).sessions || []; sync.authorized = true; }
    else problem = "server";
  } catch { problem = "offline"; }
  const serverIds = new Set(server.map((x) => x.id));
  const local = getQueue().filter((q) => !serverIds.has(q.id) && inDay(q.completed_at, a, b)).map(fromQueued);
  today.items = [...local, ...server.map((x) => ({ ...x, pending: false }))]
    .sort((x, y) => new Date(y.completed_at) - new Date(x.completed_at));
  renderToday();
  if (problem === "offline") banner("Hors ligne : seules les séances en attente sur ce téléphone sont affichées.");
  else if (problem === "auth") banner("Non connecté : ouvre le lien d’accès pour voir les séances envoyées.", { kind: "info" });
  else if (problem === "server") banner("Le serveur n'a pas pu charger les séances du jour.");
}

function kcalOf(item) {
  return typeof item.kcal === "number" ? item.kcal
    : estimateKcal(item.exercise_type, item.variant, item.total_reps, item.body_weight_kg || DEFAULT_WEIGHT);
}

function renderToday() {
  // Totaux par exercice + variante, et total ≈ kcal
  const groups = new Map();
  let kcal = 0;
  for (const it of today.items) {
    const key = `${it.exercise_type}|${it.variant}`;
    groups.set(key, (groups.get(key) || 0) + (it.total_reps || 0));
    kcal += kcalOf(it);
  }
  const tot = $("today-totals"); tot.innerHTML = "";
  if (!groups.size) {
    const row = document.createElement("div"); row.className = "total-row";
    row.append("Aucune répétition pour l'instant"); tot.append(row);
  }
  for (const [key, reps] of groups) {
    const [ex, v] = key.split("|");
    const row = document.createElement("div"); row.className = "total-row";
    const label = document.createElement("span"); label.textContent = exerciseLabel(ex, v);
    const val = document.createElement("b"); val.textContent = `${reps} reps`;
    row.append(label, val); tot.append(row);
  }
  const krow = document.createElement("div"); krow.className = "total-row total-kcal";
  const kl = document.createElement("span"); kl.textContent = "Calories";
  const kv = document.createElement("b"); kv.textContent = `≈ ${fmtKcal(kcal)} kcal`;
  krow.append(kl, kv); tot.append(krow);

  // Liste, la plus récente en premier
  const ul = $("today-list"); ul.innerHTML = "";
  $("today-empty").hidden = today.items.length > 0;
  for (const it of today.items) {
    const li = document.createElement("li"); li.className = "entry"; li.dataset.id = it.id;
    const info = document.createElement("div"); info.className = "entry-info";
    const time = document.createElement("span"); time.className = "entry-time";
    time.textContent = new Date(it.completed_at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    const label = document.createElement("span"); label.className = "entry-label";
    label.textContent = exerciseLabel(it.exercise_type, it.variant);
    const reps = document.createElement("span"); reps.className = "entry-reps";
    reps.innerHTML = `${it.total_reps}<small> reps</small>`;
    const meta = document.createElement("div"); meta.className = "entry-meta";
    meta.append(`≈ ${fmtKcal(kcalOf(it))} kcal`);
    if (it.pending) { const bd = document.createElement("span"); bd.className = "badge"; bd.textContent = "en attente d'envoi"; meta.append(bd); }
    else if (it.sync_status === "local") { const bd = document.createElement("span"); bd.className = "badge local"; bd.textContent = "non synchronisée"; meta.append(bd); }
    info.append(time, label, reps, meta);
    const actions = document.createElement("div"); actions.className = "entry-actions";
    const mk = (act, text, aria, disabled = false) => {
      const b = document.createElement("button");
      b.type = "button"; b.dataset.act = act; b.textContent = text; b.setAttribute("aria-label", aria); b.disabled = disabled;
      return b;
    };
    actions.append(
      mk("minus", "−1", "Retirer une répétition", it.total_reps <= 0),
      mk("plus", "+1", "Ajouter une répétition"),
      mk("del", "🗑", "Supprimer la séance"),
    );
    li.append(info, actions);
    ul.append(li);
  }
}

$("today-list").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-act]");
  const li = e.target.closest("li.entry");
  if (btn && li) todayAction(li.dataset.id, btn.dataset.act, btn, li);
});

function disarm(id, btn) {
  clearTimeout(today.confirmTimers[id]);
  delete today.confirmTimers[id];
  if (btn) { btn.classList.remove("confirm"); btn.textContent = "🗑"; btn.setAttribute("aria-label", "Supprimer la séance"); }
}

async function todayAction(id, act, btn, li) {
  const item = today.items.find((x) => x.id === id);
  if (!item) return;

  // Suppression en deux temps, dans le bouton lui-même (jamais d'alert())
  if (act === "del" && !btn.classList.contains("confirm")) {
    btn.classList.add("confirm");
    btn.textContent = "Confirmer ?";
    btn.setAttribute("aria-label", "Confirmer la suppression");
    clearTimeout(today.confirmTimers[id]);
    today.confirmTimers[id] = setTimeout(() => disarm(id, btn), 4000);
    return;
  }
  disarm(id, null);
  const delta = act === "plus" ? 1 : act === "minus" ? -1 : 0;

  // Séance jamais envoyée : modification locale de cv_queue, aucun appel réseau
  if (item.pending) {
    if (sync.busy) { banner("Envoi en cours, réessaie dans un instant.", { kind: "info", ms: 3000 }); renderToday(); return; }
    const q = getQueue();
    const p = q.find((x) => x.id === id);
    if (!p) { loadToday(); return; }
    if (act === "del") {
      store.set(QUEUE_KEY, q.filter((x) => x.id !== id));
    } else {
      const target = Math.max(0, p.total_reps + delta);
      if (!redistribute(p.sets, target)) { banner("Correction impossible (500 répétitions maximum par série)."); return; }
      p.total_reps = p.sets.reduce((a, st) => a + st.completed_reps, 0);
      store.set(QUEUE_KEY, q);
    }
    updateQueueNote();
    loadToday();
    return;
  }

  if (item.sync_status === "synced") {
    banner("Déjà synchronisée : la ligne d'origine reste côté service parent.", { kind: "info" });
  }
  li.classList.add("busy");
  let res;
  try {
    const url = `api/sessions/${encodeURIComponent(id)}`;
    res = act === "del"
      ? await fetch(url, { method: "DELETE", credentials: "same-origin", cache: "no-store" })
      : await fetch(url, {
        method: "PATCH", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ total_reps: Math.max(0, item.total_reps + delta) }),
      });
  } catch {
    li.classList.remove("busy");
    banner("Hors ligne : modification impossible pour l'instant.");   // état intact
    if (act === "del") renderToday();
    return;
  }
  if (!res.ok) {
    li.classList.remove("busy");
    if (res.status === 401) banner("Non connecté : ouvre le lien d’accès pour modifier tes séances.");
    else if (res.status === 404) banner("Séance introuvable (déjà supprimée ?).");
    else banner("Modification refusée par le serveur.");
    if (act === "del") renderToday();
    if (res.status !== 404) return;
  }
  loadToday();
}

// ------------------------------------------------------------------ diagnostic (?debug=1)
const debugEvents = [];
function debugPanel(info) {
  if (!DEBUG) return;
  const el = $("debug");
  el.classList.add("show");
  const f = (v) => (typeof v === "number" ? v.toFixed(1) : v ?? "–");
  el.textContent =
    `mode ${f(info.mode)}  état ${f(info.state)}\n` +
    `angle ${f(info.angle)}°  brut ${f(info.raw)}°  côté ${f(info.side)}\n` +
    `visibilité ${f(info.vis)}  qualité ${f(info.quality)}${info.align ? "  align " + info.align + "°" : ""}\n` +
    `${loop.msPerFrame.toFixed(1)} ms/frame  ${loop.fps.toFixed(0)} fps  ${engine.delegate || "?"}/${engine.mode || "?"}\n` +
    debugEvents.join("\n");
}

// ------------------------------------------------------------------ démarrage
renderSettings();
$("btn-skel").style.opacity = settings.skeleton ? "1" : ".5";
setView("prep");
checkAuth().then(() => flushQueue(true));
updateQueueNote();
if (!cameraSupported()) banner("Caméra indisponible : ouvre l'application en HTTPS dans Safari.", { ms: 0 });
