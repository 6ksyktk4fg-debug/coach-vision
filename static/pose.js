// Chargement de MediaPipe (assets vendorisés, repli CDN) et gestion caméra.
// L'inférence tourne entièrement dans le navigateur : rien n'est envoyé au serveur.

const VERSION = "1.1.1";
const LOCAL = new URL("./vision/", import.meta.url).href; // respecte le préfixe /vision
const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}`;
const CDN_MODEL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task";

const SOURCES = [
  { mode: "local", bundle: `${LOCAL}vision_bundle.mjs`, wasm: `${LOCAL}wasm`, model: `${LOCAL}pose_landmarker_lite.task` },
  { mode: "cdn", bundle: `${CDN}/vision_bundle.mjs`, wasm: `${CDN}/wasm`, model: CDN_MODEL },
];

function options(modelAssetPath, delegate) {
  return { runningMode: "VIDEO", numPoses: 1, baseOptions: { modelAssetPath, delegate } };
}

/** Retourne { landmarker, mode: "local"|"cdn", delegate: "GPU"|"CPU", loadMs }. */
export async function createPoseLandmarker() {
  const t0 = performance.now();
  let lastError = null;
  for (const src of SOURCES) {
    try {
      const mod = await import(src.bundle);
      const vision = await mod.FilesetResolver.forVisionTasks(src.wasm);
      let delegate = "GPU";
      let landmarker;
      try {
        landmarker = await mod.PoseLandmarker.createFromOptions(vision, options(src.model, "GPU"));
      } catch (gpuError) {
        delegate = "CPU";
        landmarker = await mod.PoseLandmarker.createFromOptions(vision, options(src.model, "CPU"));
      }
      return { landmarker, mode: src.mode, delegate, loadMs: Math.round(performance.now() - t0) };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("MediaPipe indisponible");
}

export function cameraSupported() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

export async function startCamera(video, { facing = "environment", deviceId = "" } = {}) {
  const base = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } };
  const video_c = deviceId ? { ...base, deviceId: { exact: deviceId } } : { ...base, facingMode: { ideal: facing } };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: video_c });
  } catch (err) {
    if (deviceId && err && err.name === "OverconstrainedError") {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...base, facingMode: { ideal: facing } } });
    } else {
      throw err;
    }
  }
  video.muted = true;
  video.setAttribute("playsinline", "");
  video.setAttribute("muted", "");
  video.srcObject = stream;
  await video.play();
  if (!video.videoWidth) {
    await new Promise((resolve) => video.addEventListener("loadedmetadata", resolve, { once: true }));
  }
  return stream;
}

export function stopCamera(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch { /* ignoré */ }
  }
}

export async function listCameras() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "videoinput");
  } catch {
    return [];
  }
}

/** Devine l'orientation d'une caméra d'après son libellé (FR/EN). */
export function guessFacing(label = "") {
  const l = label.toLowerCase();
  if (/(back|rear|arri[eè]re|environment|trasera)/.test(l)) return "environment";
  if (/(front|avant|user|facetime|frontale)/.test(l)) return "user";
  return "";
}

export const SKELETON = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28],
];
