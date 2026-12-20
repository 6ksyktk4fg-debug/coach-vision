// Scénarios simulés partagés entre tests/detector.test.mjs (node) et static/selftest.html (navigateur).
// On injecte des séquences d'angles : aucune caméra nécessaire.
import { PushupDetector, SetCounter } from "./detector.mjs";

/** PRNG déterministe (mulberry32) pour un bruit reproductible. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Corps de profil, côté gauche visible (côté droit à 0.3).
 * L'angle épaule-coude-poignet vaut exactement `angle`.
 */
export function makeLandmarks(angle, { visibility = 0.9, otherSide = 0.3 } = {}) {
  const lms = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: otherSide }));
  const set = (i, x, y, v = visibility) => { lms[i] = { x, y, z: 0, visibility: v }; };
  const ex = 0.42, ey = 0.55, r = 0.12;
  const th = (angle * Math.PI) / 180;
  set(0, 0.25, 0.5);            // nez
  set(11, ex - r, ey);          // épaule gauche
  set(13, ex, ey);              // coude gauche
  set(15, ex - r * Math.cos(th), ey + r * Math.sin(th)); // poignet gauche
  set(23, 0.6, 0.56);           // hanche
  set(25, 0.72, 0.58);          // genou
  set(27, 0.84, 0.6);           // cheville
  return lms;
}

/**
 * Dips sur chaise, vus de profil : torse vertical, mains en appui derrière les hanches.
 * L'angle épaule-coude-poignet vaut exactement `angle`. `legs` : "straight" | "bent".
 */
export function makeDipsLandmarks(angle, { visibility = 0.9, otherSide = 0.3, legs = "straight" } = {}) {
  const lms = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: otherSide }));
  const set = (i, x, y, v = visibility) => { lms[i] = { x, y, z: 0, visibility: v }; };
  const r = 0.12;
  const th = (angle * Math.PI) / 180;
  const sx = 0.45, sy = 0.30;            // épaule
  const ex = sx, ey = sy + r;            // coude sous l'épaule
  set(0, 0.47, 0.22);                    // nez
  set(11, sx, sy);
  set(13, ex, ey);
  set(15, ex - r * Math.sin(th), ey - r * Math.cos(th)); // poignet : sous le coude bras tendu, vers l'arrière en flexion
  set(23, 0.47, 0.46);                   // hanche (mains en appui plus bas, sur la chaise)
  if (legs === "bent") { set(25, 0.62, 0.47); set(27, 0.63, 0.68); }
  else { set(25, 0.65, 0.50); set(27, 0.82, 0.55); }
  return lms;
}

/** Générateur de flux de frames. */
export class Sim {
  constructor({ fps = 30, seed = 1, noise = 0 } = {}) {
    this.dt = 1000 / fps;
    this.t = 0;
    this.frames = [];
    this.noise = noise;
    this.rand = rng(seed);
  }
  _push(angle, opts) {
    const n = this.noise ? (this.rand() * 2 - 1) * this.noise : 0;
    this.frames.push({ kind: "frame", ts: this.t, angle: angle === null ? null : angle + n, opts });
    this.t += this.dt;
  }
  hold(angle, ms, opts) { const n = Math.round(ms / this.dt); for (let i = 0; i < n; i++) this._push(angle, opts); return this; }
  move(from, to, ms, opts) {
    const n = Math.max(1, Math.round(ms / this.dt));
    for (let i = 1; i <= n; i++) {
      const p = (1 - Math.cos((Math.PI * i) / n)) / 2;
      this._push(from + (to - from) * p, opts);
    }
    return this;
  }
  rep(ms = 1500, { top = 165, bottom = 30, rest = 300 } = {}) {
    this.move(top, bottom, ms / 2).move(bottom, top, ms / 2);
    if (rest) this.hold(top, rest);
    return this;
  }
  reps(n, ms, opts) { for (let i = 0; i < n; i++) this.rep(ms, opts); return this; }
  gap(ms) { return this.hold(null, ms); }
  lowVis(angle, ms) { return this.hold(angle, ms, { visibility: 0.2 }); }
  pause() { this.frames.push({ kind: "pause" }); return this; }
  resume(afterMs = 0) { this.t += afterMs; this.frames.push({ kind: "resume" }); return this; }
}

/** Rejoue un flux dans un détecteur + compteur de série. */
export function run(sim, { detector = new PushupDetector(), counter = new SetCounter(1000), makeLms = makeLandmarks } = {}) {
  const states = new Set();
  let maxRepsInOneFrame = 0;
  for (const f of sim.frames) {
    if (f.kind === "pause") { detector.pause(); continue; } // le feed s'arrête
    if (f.kind === "resume") { detector.resume(); continue; }
    const lms = f.angle === null ? null : makeLms(f.angle, f.opts);
    const before = detector.reps;
    const out = detector.processFrame(lms, f.ts);
    states.add(out.state);
    maxRepsInOneFrame = Math.max(maxRepsInOneFrame, detector.reps - before);
    if (out.repCompleted) counter.addAuto();
  }
  return { reps: detector.reps, counter, detector, states, maxRepsInOneFrame };
}

const top = (s) => s.hold(165, 500);

/** Les 9 scénarios exigés (le 10e — idempotence API — se vérifie contre le serveur). */
export const SCENARIOS = [
  {
    id: 1, name: "10 pompes complètes → exactement 10",
    run() {
      const r = run(top(new Sim({ noise: 3, seed: 7 })).reps(10, 1500));
      return { pass: r.reps === 10 && r.counter.total === 10 && r.maxRepsInOneFrame <= 1, detail: `reps=${r.reps}` };
    },
  },
  {
    id: 2, name: "demi-pompe (descente à 120° puis remontée) → 0",
    run() {
      const s = top(new Sim());
      for (let i = 0; i < 3; i++) s.move(165, 120, 600).move(120, 165, 600).hold(165, 300);
      const r = run(s);
      return { pass: r.reps === 0, detail: `reps=${r.reps}` };
    },
  },
  {
    id: 3, name: "descente sans remontée → 0",
    run() {
      const r = run(top(new Sim()).move(165, 30, 700).hold(30, 2500));
      return { pass: r.reps === 0, detail: `reps=${r.reps}` };
    },
  },
  {
    id: 4, name: "remontée incomplète (bloquée à 140°) → 0",
    run() {
      const r = run(top(new Sim()).move(165, 30, 700).move(30, 140, 700).hold(140, 2000));
      return { pass: r.reps === 0, detail: `reps=${r.reps}` };
    },
  },
  {
    id: 5, name: "mouvement parasite (oscillation 160°–150°) → 0",
    run() {
      const s = top(new Sim());
      for (let i = 0; i < 15; i++) s.move(160, 150, 200).move(150, 160, 200);
      const r = run(s);
      return { pass: r.reps === 0, detail: `reps=${r.reps}` };
    },
  },
  {
    id: 6, name: "perte de visibilité 3 s au milieu → ni rep en plus, ni double comptage",
    run() {
      // A : perte totale (aucun landmark) entre deux répétitions
      const a = run(top(new Sim({ noise: 2, seed: 3 })).reps(5, 1500).gap(3000).hold(165, 400).reps(5, 1500));
      // B : visibilité faible pendant 3 s alors que la personne est en bas → le cycle entamé n'est pas compté
      const b = run(top(new Sim()).reps(3, 1500).move(165, 30, 700).lowVis(30, 3000).hold(30, 300).move(30, 165, 700).hold(165, 400).reps(2, 1500));
      const pass = a.reps === 10 && a.maxRepsInOneFrame <= 1 && b.reps === 5 && b.maxRepsInOneFrame <= 1;
      return { pass, detail: `A=${a.reps}/10, B=${b.reps}/5` };
    },
  },
  {
    id: 7, name: "pause au milieu de la série puis reprise → aucune rep fictive",
    run() {
      // pause en position basse, reprise 5 s plus tard, remontée : non comptée
      const s = top(new Sim()).reps(4, 1500).move(165, 30, 700).pause().resume(5000)
        .hold(30, 300).move(30, 165, 700).hold(165, 400)
        // pause en haut puis reprise : rien ne change
        .pause().resume(4000).hold(165, 400)
        // pause courte (1 s, sous le délai de perte) en bas : toujours non comptée
        .reps(2, 1500).move(165, 30, 700).pause().resume(1000).hold(30, 200).move(30, 165, 700).hold(165, 400)
        .reps(4, 1500);
      const r = run(s);
      return { pass: r.reps === 10, detail: `reps=${r.reps}/10` };
    },
  },
  {
    id: 8, name: "deux reps très rapides (< 400 ms) → rejetées",
    run() {
      const s = new Sim({ fps: 60 }).hold(165, 500).rep(300).rep(300);
      const fast = run(s);
      const s2 = new Sim({ fps: 60 }).hold(165, 500).rep(300).rep(300).rep(1500);
      const then = run(s2);
      return { pass: fast.reps === 0 && then.reps === 1, detail: `rapides=${fast.reps}, puis normale=${then.reps}` };
    },
  },
  {
    id: 9, name: "corrections manuelles +1/-1 → total et compteur de corrections",
    run() {
      const counter = new SetCounter(10);
      run(top(new Sim()).reps(7, 1500), { counter });
      counter.adjust(+1); counter.adjust(+1); counter.adjust(-1);
      const ok1 = counter.total === 8 && counter.corrections === 3 && counter.auto === 7;
      const empty = new SetCounter(10);
      const refused = empty.adjust(-1) === false && empty.total === 0 && empty.corrections === 0;
      counter.adjust(+1); counter.adjust(+1);
      const ok2 = counter.total === 10 && counter.reached && counter.corrections === 5;
      return { pass: ok1 && refused && ok2, detail: `total=${counter.total}, corrections=${counter.corrections}` };
    },
  },
];
