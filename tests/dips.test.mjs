// node --test tests/dips.test.mjs — dips sur chaise, variantes, test de position (landmarks synthétiques)
import { test } from "node:test";
import assert from "node:assert/strict";
import { Sim, run, makeDipsLandmarks, makeLandmarks } from "../static/scenarios.mjs";
import {
  DipsDetector, PushupDetector, FlexionDetector, DIPS_DEFAULTS, PUSHUP_DEFAULTS, EXERCISES,
  makeDetector, positionCheck, angleDeg, estimateKcal, exerciseLabel, resolveVariant,
} from "../static/detector.mjs";

const dips = (sim, detector = makeDetector("dips", "legs_straight")) => run(sim, { detector, makeLms: makeDipsLandmarks });
const top = (s) => s.hold(165, 500);

test("géométrie : makeDipsLandmarks produit l'angle demandé", () => {
  for (const a of [80, 105, 150, 170]) {
    const l = makeDipsLandmarks(a);
    assert.ok(Math.abs(angleDeg(l[11], l[13], l[15]) - a) < 1e-6);
  }
});

test("dips : 8 répétitions complètes (165° → 80°) → exactement 8", () => {
  const r = dips(top(new Sim({ noise: 3, seed: 11 })).reps(8, 1800, { bottom: 80 }));
  assert.equal(r.reps, 8);
  assert.ok(r.maxRepsInOneFrame <= 1);
});

test("dips : seuil bas 105° (une descente à 102° compte en dips, pas en pompes)", () => {
  const seq = () => top(new Sim()).reps(3, 1800, { bottom: 102 });
  assert.equal(dips(seq()).reps, 3);
  assert.equal(run(seq(), { detector: new PushupDetector(), makeLms: makeDipsLandmarks }).reps, 0);
});

test("dips : répétition trop rapide (< 500 ms) ignorée", () => {
  const r = dips(new Sim({ fps: 60 }).hold(165, 500).rep(450, { bottom: 80 }).rep(450, { bottom: 80 }));
  assert.equal(r.reps, 0);
  const ok = dips(new Sim({ fps: 60 }).hold(165, 500).rep(450, { bottom: 80 }).rep(1600, { bottom: 80 }));
  assert.equal(ok.reps, 1);
});

test("dips : demi-répétition (descente à 115°) non comptée", () => {
  const s = top(new Sim());
  for (let i = 0; i < 3; i++) s.move(165, 115, 700).move(115, 165, 700).hold(165, 300);
  assert.equal(dips(s).reps, 0);
});

test("dips : perte de suivi > 2 s en bas → reset, la remontée n'est pas comptée", () => {
  const s = top(new Sim()).reps(2, 1800, { bottom: 80 })
    .move(165, 80, 800).gap(2500).hold(80, 300).move(80, 165, 800).hold(165, 400)
    .reps(2, 1800, { bottom: 80 });
  const r = dips(s);
  assert.equal(r.reps, 4);
});

test("dips : hystérésis — oscillation 101°↔109° en bas = une seule répétition", () => {
  const s = top(new Sim()).move(165, 101, 800);
  for (let i = 0; i < 6; i++) s.move(101, 109, 150).move(109, 101, 150);
  s.move(101, 165, 800).hold(165, 400);
  const r = dips(s);
  assert.equal(r.reps, 1);
  assert.ok(r.maxRepsInOneFrame <= 1);
  // l'oscillation seule reste en DOWN : la sortie exige > 105 + 6 = 111°
  const osc = top(new Sim()).move(165, 101, 800);
  for (let i = 0; i < 6; i++) osc.move(101, 109, 150).move(109, 101, 150);
  const o = dips(osc);
  assert.equal(o.detector.state, "DOWN");
  assert.ok(!o.states.has("ASCENDING"));
});

test("dips : visibilité 0.47 suffit (seuil 0.45), insuffisante pour les pompes (0.5)", () => {
  const seq = () => top(new Sim()).reps(2, 1800, { bottom: 80 });
  const lowVis = (a, o) => makeDipsLandmarks(a, { ...o, visibility: 0.47 });
  assert.equal(run(seq(), { detector: makeDetector("dips", "knees_bent"), makeLms: lowVis }).reps, 2);
  assert.equal(run(seq(), { detector: new PushupDetector(), makeLms: lowVis }).reps, 0);
});

test("makeDetector : classes et seuils par exercice/variante", () => {
  const d = makeDetector("dips", "knees_bent");
  assert.ok(d instanceof DipsDetector && d instanceof FlexionDetector);
  assert.equal(d.opts.downThreshold, 105);
  assert.equal(d.opts.minRepMs, 500);
  assert.equal(d.opts.minVisibility, 0.45);
  assert.deepEqual({ ...d.opts }, { ...DIPS_DEFAULTS });

  const k = makeDetector("pushup", "knee");
  assert.ok(k instanceof PushupDetector);
  assert.equal(k.opts.minRepMs, 350);
  assert.equal(k.opts.downThreshold, 100);
  assert.equal(k.opts.upThreshold, 150);

  const c = makeDetector("pushup", "classic");
  assert.deepEqual({ ...c.opts }, { ...PUSHUP_DEFAULTS }); // pompes classiques : seuils v1 intacts
  assert.deepEqual({ ...new PushupDetector().opts }, { ...PUSHUP_DEFAULTS });

  assert.equal(resolveVariant("dips", "knee"), "legs_straight"); // variante incohérente → défaut
  assert.throws(() => makeDetector("squat", "x"));
});

test("pompes à genoux : une répétition mesurée à ~370 ms compte (min 350 ms), pas en classique (min 400 ms)", () => {
  const seq = () => new Sim({ fps: 60 }).hold(165, 500).rep(460).hold(165, 300);
  assert.equal(run(seq(), { detector: makeDetector("pushup", "knee") }).reps, 1);
  assert.equal(run(seq(), { detector: makeDetector("pushup", "classic") }).reps, 0);
});

test("positionCheck dips : mains sous les hanches + torse vertical ; bras tendus non bloquant", () => {
  const okTop = positionCheck(makeDipsLandmarks(170), "dips", "legs_straight");
  assert.equal(okTop.allOk, true, JSON.stringify(okTop));
  assert.equal(okTop.checks.find((c) => c.optional).ok, true);

  const bent = positionCheck(makeDipsLandmarks(125), "dips", "legs_straight"); // bras pliés, mains toujours sous les hanches
  assert.equal(bent.checks[1].ok, true);
  assert.equal(bent.checks[2].ok, false);
  assert.equal(bent.allOk, true); // information secondaire

  const lying = positionCheck(makeLandmarks(165), "dips", "legs_straight"); // corps horizontal (pompe)
  assert.equal(lying.checks[1].ok, false);
  assert.equal(lying.allOk, false);
});

test("positionCheck pompes : classique = épaule-hanche-cheville, à genoux = épaule-hanche-genou", () => {
  assert.equal(positionCheck(makeLandmarks(165), "pushup", "classic").allOk, true);
  const knee = makeLandmarks(165);
  knee[27] = { ...knee[27], x: 0.72, y: 0.30 }; // pieds relevés, genoux au sol
  assert.equal(positionCheck(knee, "pushup", "classic").allOk, false);
  assert.equal(positionCheck(knee, "pushup", "knee").allOk, true);
  assert.equal(positionCheck(null, "pushup", "classic").allOk, false);
});

test("EXERCISES / kcal client : coefficients et libellés", () => {
  assert.equal(EXERCISES.pushup.variants.classic.coefKcal, 0.45);
  assert.equal(EXERCISES.dips.variants.legs_straight.coefKcal, 0.55);
  assert.equal(estimateKcal("pushup", "classic", 30, 70), 13.5);
  assert.equal(estimateKcal("dips", "knees_bent", 20, 70), 8);
  assert.equal(exerciseLabel("pushup", "knee"), "Pompes · À genoux");
});
