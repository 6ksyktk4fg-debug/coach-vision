// Coach Vision — moteur de comptage. Zéro dépendance au DOM : tourne dans Safari et dans node:test.
//
// Interface générique :
//   ExerciseDetector { reset(); processFrame(landmarks, timestampMs) -> {state, angle, repCompleted, quality, ...} }
// Exercices de flexion du coude (pompes, dips) : FlexionDetector + seuils propres à chaque exercice.

export const STATES = Object.freeze({
  NOT_READY: "NOT_READY",
  UP: "UP",
  DESCENDING: "DESCENDING",
  DOWN: "DOWN",
  ASCENDING: "ASCENDING",
  REP_COMPLETED: "REP_COMPLETED", // transitoire : renvoyé sur la seule frame qui valide la répétition
});

// Indices MediaPipe Pose (33 points)
export const LM = Object.freeze({
  NOSE: 0,
  L_SHOULDER: 11, R_SHOULDER: 12,
  L_ELBOW: 13, R_ELBOW: 14,
  L_WRIST: 15, R_WRIST: 16,
  L_HIP: 23, R_HIP: 24,
  L_KNEE: 25, R_KNEE: 26,
  L_ANKLE: 27, R_ANKLE: 28,
});

const SIDES = {
  left: { shoulder: LM.L_SHOULDER, elbow: LM.L_ELBOW, wrist: LM.L_WRIST, hip: LM.L_HIP, knee: LM.L_KNEE, ankle: LM.L_ANKLE },
  right: { shoulder: LM.R_SHOULDER, elbow: LM.R_ELBOW, wrist: LM.R_WRIST, hip: LM.R_HIP, knee: LM.R_KNEE, ankle: LM.R_ANKLE },
};

export const QUALITY = Object.freeze({
  OK: "ok",
  TOO_CLOSE: "too_close",
  BODY_PARTLY_OUT: "body_partly_out",
  LOW_VISIBILITY: "low_visibility",
});

/** Visibilité d'un landmark ; certaines versions ne la renseignent pas → 1 par défaut. */
export function vis(l) {
  if (!l) return 0;
  return typeof l.visibility === "number" ? l.visibility : 1;
}

/** Si le modèle renvoie visibility=0 partout (champ non supporté), on la considère inconnue (=1). */
function normaliseVisibility(landmarks) {
  let max = 0;
  for (const l of landmarks) if (l && typeof l.visibility === "number" && l.visibility > max) max = l.visibility;
  if (max > 0) return landmarks;
  return landmarks.map((l) => (l ? { ...l, visibility: 1 } : l));
}

/** Angle ABC en degrés, en 2D. `aspect` = largeur/hauteur de l'image (les coordonnées sont normalisées). */
export function angleDeg(a, b, c, aspect = 1) {
  const abx = (a.x - b.x) * aspect, aby = a.y - b.y;
  const cbx = (c.x - b.x) * aspect, cby = c.y - b.y;
  const n1 = Math.hypot(abx, aby), n2 = Math.hypot(cbx, cby);
  if (n1 === 0 || n2 === 0) return NaN;
  let cos = (abx * cbx + aby * cby) / (n1 * n2);
  cos = Math.max(-1, Math.min(1, cos));
  return (Math.acos(cos) * 180) / Math.PI;
}

/** Côté du corps dont épaule+coude+poignet ont la visibilité cumulée la plus forte. */
export function pickSide(landmarks) {
  const score = (s) => vis(landmarks[s.shoulder]) + vis(landmarks[s.elbow]) + vis(landmarks[s.wrist]);
  const l = score(SIDES.left), r = score(SIDES.right);
  return l >= r ? { name: "left", idx: SIDES.left, armVisibility: l / 3 } : { name: "right", idx: SIDES.right, armVisibility: r / 3 };
}

/** Qualité du cadrage, pour piloter « recule le téléphone ». */
export function assessQuality(landmarks, side, minVisibility = 0.5) {
  if (!landmarks || landmarks.length < 29) return QUALITY.LOW_VISIBILITY;
  const s = side || pickSide(landmarks);
  if (s.armVisibility < minVisibility) return QUALITY.LOW_VISIBILITY;
  const pts = [LM.NOSE, s.idx.shoulder, s.idx.elbow, s.idx.wrist, s.idx.hip, s.idx.knee, s.idx.ankle]
    .map((i) => landmarks[i])
    .filter((l) => l && vis(l) >= minVisibility);
  if (pts.length >= 3) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
    if (maxX - minX > 0.92 || maxY - minY > 0.92) return QUALITY.TOO_CLOSE;
  }
  const inside = (l) => l && vis(l) >= minVisibility && l.x >= 0.01 && l.x <= 0.99 && l.y >= 0.01 && l.y <= 0.99;
  for (const i of [s.idx.shoulder, s.idx.wrist, s.idx.hip, s.idx.ankle]) {
    if (!inside(landmarks[i])) return QUALITY.BODY_PARTLY_OUT;
  }
  return QUALITY.OK;
}

/** Alignement du corps (épaule-hanche-cheville), utilisé par « Tester la position ». */
export function bodyAlignment(landmarks, aspect = 1) {
  if (!landmarks || landmarks.length < 29) return { angle: null, aligned: false };
  const s = pickSide(landmarks);
  const a = landmarks[s.idx.shoulder], h = landmarks[s.idx.hip], k = landmarks[s.idx.ankle];
  if (vis(a) < 0.5 || vis(h) < 0.5 || vis(k) < 0.5) return { angle: null, aligned: false };
  const ang = angleDeg(a, h, k, aspect);
  return { angle: ang, aligned: ang >= 155 };
}

export class ExerciseDetector {
  reset() { throw new Error("reset() non implémenté"); }
  // eslint-disable-next-line no-unused-vars
  processFrame(landmarks, timestampMs) { throw new Error("processFrame() non implémenté"); }
}

export const PUSHUP_DEFAULTS = Object.freeze({
  upThreshold: 150,      // ~165° mesuré en haut
  downThreshold: 100,    // ~30° mesuré en bas
  hysteresis: 6,
  minRepMs: 400,
  smoothWindow: 3,
  maxJumpDeg: 40,
  maxConsecutiveRejects: 3, // au-delà, on accepte le nouveau niveau (évite de rester bloqué)
  lostResetMs: 2000,
  minVisibility: 0.5,
  aspect: 1,
});

/** Seuils des dips sur chaise : le coude descend vers ~90°, tempo plus lent, mains derrière le corps. */
export const DIPS_DEFAULTS = Object.freeze({
  upThreshold: 150,      // bras tendus en haut
  downThreshold: 105,    // coudes pliés en bas (≈90° avec marge de tolérance)
  hysteresis: 6,
  minRepMs: 500,         // tempo plus lent que les pompes
  smoothWindow: 3,
  maxJumpDeg: 40,
  maxConsecutiveRejects: 3,
  lostResetMs: 2000,
  minVisibility: 0.45,   // les mains sont derrière le corps → confiance plus basse
  aspect: 1,
});

/**
 * Machine à états générique d'un exercice de flexion du coude (angle épaule-coude-poignet).
 * UP → DESCENDING → DOWN → ASCENDING → UP. Comportement identique à la v1 de PushupDetector.
 */
export class FlexionDetector extends ExerciseDetector {
  static DEFAULTS = PUSHUP_DEFAULTS;

  constructor(options = {}) {
    super();
    this.opts = { ...this.constructor.DEFAULTS, ...options };
    this.listeners = [];
    this.reset();
  }

  /** Abonnement aux événements de diagnostic (jamais de landmarks dedans). */
  onEvent(fn) { this.listeners.push(fn); }
  _emit(type, ts, meta = {}) {
    for (const fn of this.listeners) { try { fn({ type, ts, ...meta }); } catch { /* ignoré */ } }
  }

  setAspect(aspect) { if (aspect > 0 && Number.isFinite(aspect)) this.opts.aspect = aspect; }

  reset() {
    this.reps = 0;
    this.paused = false;
    this._softReset();
    this.lastSeenTs = null;
  }

  /** Retour à l'état non armé : il faudra revoir la position haute avant de compter. */
  _softReset() {
    this.state = STATES.NOT_READY;
    this.buffer = [];
    this.lastRaw = null;
    this.rejects = 0;
    this.cycleStartTs = null;
    this.angle = null;
  }

  /** Pause = le feed est suspendu. Pas de reset du compteur. */
  pause() { this.paused = true; }

  /** Reprise : jamais de répétition fictive. Un cycle entamé avant la pause est abandonné. */
  resume() {
    if (!this.paused) return;
    this.paused = false;
    const keepUp = this.state === STATES.UP;
    this._softReset();
    if (keepUp) this.state = STATES.UP;
    this.lastSeenTs = null;
  }

  _out(displayState, repCompleted, quality, extra = {}) {
    return {
      state: displayState,
      angle: this.angle,
      repCompleted,
      quality,
      reps: this.reps,
      ...extra,
    };
  }

  processFrame(landmarks, timestampMs) {
    const ts = timestampMs;
    if (this.paused) return this._out(this.state, false, QUALITY.OK, { paused: true });

    const lms = landmarks && landmarks.length >= 29 ? normaliseVisibility(landmarks) : null;
    const side = lms ? pickSide(lms) : null;
    const quality = lms ? assessQuality(lms, side, this.opts.minVisibility) : QUALITY.LOW_VISIBILITY;

    // Frame inexploitable : aucune mise à jour, mais le délai de perte court.
    if (!lms || side.armVisibility < this.opts.minVisibility) {
      this._checkLost(ts);
      return this._out(STATES.NOT_READY, false, quality, { side: side ? side.name : null, visibility: side ? side.armVisibility : 0 });
    }

    this._checkLost(ts);
    this.lastSeenTs = ts;

    const raw = angleDeg(lms[side.idx.shoulder], lms[side.idx.elbow], lms[side.idx.wrist], this.opts.aspect);
    if (!Number.isFinite(raw)) {
      return this._out(STATES.NOT_READY, false, quality, { side: side.name, visibility: side.armVisibility });
    }

    // Rejet des sauts > 40° entre deux frames.
    if (this.lastRaw !== null && Math.abs(raw - this.lastRaw) > this.opts.maxJumpDeg) {
      this.rejects += 1;
      if (this.rejects < this.opts.maxConsecutiveRejects) {
        this._emit("jump_rejected", ts, { delta: Math.round(raw - this.lastRaw) });
        return this._out(this.state, false, quality, { side: side.name, visibility: side.armVisibility, rawAngle: raw, rejected: true });
      }
      this.buffer = []; // nouveau niveau stable : on repart de là
    }
    this.rejects = 0;
    this.lastRaw = raw;
    this.buffer.push(raw);
    if (this.buffer.length > this.opts.smoothWindow) this.buffer.shift();
    const a = this.buffer.reduce((s, v) => s + v, 0) / this.buffer.length;
    this.angle = a;

    const { upThreshold: UP_T, downThreshold: DOWN_T, hysteresis: H, minRepMs } = this.opts;
    let repCompleted = false;
    let display = null;

    switch (this.state) {
      case STATES.NOT_READY:
        if (a >= UP_T) { this.state = STATES.UP; this._emit("armed", ts); }
        break;
      case STATES.UP:
        if (a < UP_T - H) { this.state = STATES.DESCENDING; this.cycleStartTs = ts; }
        break;
      case STATES.DESCENDING:
        if (a < DOWN_T) this.state = STATES.DOWN;
        else if (a >= UP_T) { this.state = STATES.UP; this._emit("partial_rep", ts, { reason: "pas assez bas" }); }
        break;
      case STATES.DOWN:
        if (a > DOWN_T + H) this.state = STATES.ASCENDING;
        break;
      case STATES.ASCENDING:
        if (a >= UP_T) {
          const dur = ts - this.cycleStartTs;
          this.state = STATES.UP; // verrou : il faudra redescendre pour un nouveau cycle
          if (dur >= minRepMs) {
            this.reps += 1;
            repCompleted = true;
            display = STATES.REP_COMPLETED;
            this._emit("rep", ts, { n: this.reps, duration_ms: Math.round(dur) });
          } else {
            this._emit("too_fast", ts, { duration_ms: Math.round(dur) });
          }
        } else if (a < DOWN_T) {
          this.state = STATES.DOWN;
        }
        break;
      default:
        break;
    }

    return this._out(display || this.state, repCompleted, quality, {
      side: side.name,
      visibility: side.armVisibility,
      rawAngle: raw,
    });
  }

  _checkLost(ts) {
    if (this.lastSeenTs !== null && ts - this.lastSeenTs > this.opts.lostResetMs) {
      if (this.state !== STATES.NOT_READY) this._emit("lost_reset", ts, { gap_ms: Math.round(ts - this.lastSeenTs) });
      this._softReset();
      this.lastSeenTs = null;
    }
  }
}

/** Pompes (signature et export inchangés depuis la v1). */
export class PushupDetector extends FlexionDetector {
  static DEFAULTS = PUSHUP_DEFAULTS;
}

/** Dips sur chaise : même machine à états, seuils DIPS_DEFAULTS. */
export class DipsDetector extends FlexionDetector {
  static DEFAULTS = DIPS_DEFAULTS;
}

// ------------------------------------------------------------------ exercices et variantes
/** Métadonnées UI + seuils. coefKcal = kcal par répétition pour 70 kg (estimation indicative). */
export const EXERCISES = Object.freeze({
  pushup: Object.freeze({
    label: "Pompes",
    defaultVariant: "classic",
    detector: PushupDetector,
    variants: Object.freeze({
      classic: Object.freeze({ label: "Classique", coefKcal: 0.45, thresholds: PUSHUP_DEFAULTS }),
      knee: Object.freeze({ label: "À genoux", coefKcal: 0.28, thresholds: Object.freeze({ ...PUSHUP_DEFAULTS, minRepMs: 350 }) }),
    }),
  }),
  dips: Object.freeze({
    label: "Dips",
    defaultVariant: "legs_straight",
    detector: DipsDetector,
    variants: Object.freeze({
      legs_straight: Object.freeze({ label: "Jambes tendues", coefKcal: 0.55, thresholds: DIPS_DEFAULTS }),
      knees_bent: Object.freeze({ label: "Genoux fléchis", coefKcal: 0.40, thresholds: DIPS_DEFAULTS }),
    }),
  }),
});

/** Variante valide pour l'exercice, sinon la variante par défaut. */
export function resolveVariant(exercise, variant) {
  const ex = EXERCISES[exercise];
  if (!ex) throw new Error(`exercice inconnu : ${exercise}`);
  return ex.variants[variant] ? variant : ex.defaultVariant;
}

/** Détecteur configuré pour un exercice + une variante. */
export function makeDetector(exercise, variant, options = {}) {
  const ex = EXERCISES[exercise];
  if (!ex) throw new Error(`exercice inconnu : ${exercise}`);
  const v = ex.variants[resolveVariant(exercise, variant)];
  return new ex.detector({ ...v.thresholds, ...options });
}

/** Libellé « Pompes · À genoux ». */
export function exerciseLabel(exercise, variant) {
  const ex = EXERCISES[exercise];
  if (!ex) return String(exercise);
  const v = ex.variants[variant] || ex.variants[ex.defaultVariant];
  return `${ex.label} · ${v.label}`;
}

/** Estimation indicative côté client (affichage hors ligne). Le serveur fait foi. */
export function estimateKcal(exercise, variant, reps, weightKg) {
  const ex = EXERCISES[exercise];
  if (!ex) return 0;
  const v = ex.variants[variant] || ex.variants[ex.defaultVariant];
  return Math.round(Math.max(0, reps) * v.coefKcal * (weightKg / 70) * 10) / 10;
}

/**
 * Vérifications du test de position.
 * Retourne { checks: [{label, ok, optional?}], allOk, message }. Les checks `optional` ne bloquent pas.
 */
export function positionCheck(landmarks, exercise = "pushup", variant = "classic", aspect = 1) {
  const minVis = exercise === "dips" ? DIPS_DEFAULTS.minVisibility : PUSHUP_DEFAULTS.minVisibility;
  const quality = landmarks ? assessQuality(landmarks, null, minVis) : QUALITY.LOW_VISIBILITY;
  const bodyOk = quality === QUALITY.OK;
  const checks = [{ label: "Corps entier visible", ok: bodyOk }];
  let message;
  const side = landmarks && landmarks.length >= 29 ? pickSide(landmarks) : null;
  const P = (key) => (side ? landmarks[side.idx[key]] : null);
  const seen = (l) => l && vis(l) >= minVis;

  if (exercise === "dips") {
    const sh = P("shoulder"), hip = P("hip"), wr = P("wrist"), el = P("elbow");
    const handsBehind = seen(wr) && seen(hip) && wr.y > hip.y + 0.02;
    const torsoUp = seen(sh) && seen(hip) && hip.y - sh.y >= 0.08;
    checks.push({ label: "Mains derrière les hanches, torse vertical", ok: bodyOk && handsBehind && torsoUp });
    const armAngle = seen(sh) && seen(el) && seen(wr) ? angleDeg(sh, el, wr, aspect) : null;
    checks.push({ label: "Bras tendus", ok: armAngle !== null && armAngle >= 140, optional: true });
    if (!bodyOk) message = null;
    else if (!torsoUp) message = "Redresse le torse, de profil";
    else if (!handsBehind) message = "Mains sur la chaise, derrière les hanches";
  } else if (variant === "knee") {
    const sh = P("shoulder"), hip = P("hip"), kn = P("knee");
    const ang = seen(sh) && seen(hip) && seen(kn) ? angleDeg(sh, hip, kn, aspect) : null;
    checks.push({ label: "Alignement épaule-hanche-genou", ok: bodyOk && ang !== null && ang >= 150 });
    if (bodyOk && !(ang !== null && ang >= 150)) message = "Corps pas aligné : épaules, hanches et genoux en ligne";
  } else {
    const align = bodyAlignment(landmarks, aspect);
    checks.push({ label: "Alignement épaule-hanche-cheville", ok: bodyOk && align.aligned });
    if (bodyOk && !align.aligned) message = "Corps pas aligné : mets-toi de profil, gainé";
  }

  const allOk = checks.every((c) => c.ok || c.optional);
  if (!bodyOk) {
    message = {
      [QUALITY.TOO_CLOSE]: "Recule le téléphone",
      [QUALITY.BODY_PARTLY_OUT]: "Entre entièrement dans le cadre",
      [QUALITY.LOW_VISIBILITY]: "Je ne te vois pas bien",
    }[quality];
  } else if (allOk) {
    message = "Position parfaite ✔";
  }
  return { checks, allOk, message, quality };
}

/**
 * Compteur d'une série : répétitions auto + corrections manuelles (+1/-1).
 * total = auto + corrections nettes (jamais < 0) ; `corrections` compte chaque appui appliqué.
 */
export class SetCounter {
  constructor(target) {
    this.target = target;
    this.auto = 0;
    this.manualDelta = 0;
    this.corrections = 0;
  }
  addAuto() { this.auto += 1; }
  adjust(delta) {
    if (delta !== 1 && delta !== -1) throw new Error("delta doit valoir +1 ou -1");
    if (delta < 0 && this.total <= 0) return false;
    this.manualDelta += delta;
    this.corrections += 1;
    return true;
  }
  get total() { return Math.max(0, this.auto + this.manualDelta); }
  get reached() { return this.total >= this.target; }
}

/** Fin de série autorisée seulement hors mouvement. */
export function canEndSet(detectorState) {
  return detectorState === STATES.UP || detectorState === STATES.NOT_READY;
}
