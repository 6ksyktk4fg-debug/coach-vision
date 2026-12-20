// Voix (Web Speech API, fr-FR). Toute erreur est avalée : le comptage ne dépend jamais de la voix.
const KEY = "cv_sound";

function readPref() {
  try { return localStorage.getItem(KEY) === "on"; } catch { return false; }
}
function writePref(on) {
  try { localStorage.setItem(KEY, on ? "on" : "off"); } catch { /* stockage indisponible */ }
}

export class Voice {
  constructor() {
    this.enabled = readPref();
    this.voice = null;
    this._pick();
    try {
      if (this.supported) window.speechSynthesis.addEventListener("voiceschanged", () => this._pick());
    } catch { /* ignoré */ }
  }

  get supported() {
    return typeof window !== "undefined" && "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
  }

  _pick() {
    try {
      if (!this.supported) return;
      const voices = window.speechSynthesis.getVoices() || [];
      const fr = voices.filter((v) => (v.lang || "").replace("_", "-").toLowerCase().startsWith("fr"));
      this.voice =
        fr.find((v) => v.lang.replace("_", "-") === "fr-FR" && v.localService) ||
        fr.find((v) => v.lang.replace("_", "-") === "fr-FR") ||
        fr[0] || null;
    } catch { this.voice = null; }
  }

  /** À appeler dans un geste utilisateur (exigence iOS). */
  unlock() {
    try {
      if (!this.supported) return;
      const u = new SpeechSynthesisUtterance(" ");
      u.volume = 0;
      u.lang = "fr-FR";
      window.speechSynthesis.speak(u);
    } catch { /* ignoré */ }
  }

  setEnabled(on) {
    this.enabled = !!on;
    writePref(this.enabled);
    if (this.enabled) this.unlock();
    else this.cancel();
  }

  cancel() {
    try { if (this.supported) window.speechSynthesis.cancel(); } catch { /* ignoré */ }
  }

  say(text) {
    if (!this.enabled || !text || !this.supported) return;
    try {
      window.speechSynthesis.cancel(); // sinon la file prend du retard sur iOS
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "fr-FR";
      if (this.voice) u.voice = this.voice;
      u.rate = 1.05;
      u.onerror = () => {};
      window.speechSynthesis.speak(u);
    } catch { /* la voix peut échouer, le comptage continue */ }
  }
}

/** Une répétition sur deux, plus chaque chiffre à l'approche de l'objectif. */
export function repAnnouncement(n, target) {
  if (n <= 0 || n >= target) return null; // l'objectif est annoncé avec « Série terminée »
  if (n % 2 === 0 || n >= target - 3) return String(n);
  return null;
}

export const PHRASES = Object.freeze({
  prepare: "Prépare-toi.",
  go: "Trois, deux, un, commence !",
  setDone: "Série terminée.",
  rest: "Récupération.",
  next: "Prochaine série.",
  sessionDone: "Séance terminée.",
});
