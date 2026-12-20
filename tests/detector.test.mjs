// node --test tests/detector.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS, Sim, run, makeLandmarks } from "../static/scenarios.mjs";
import { PushupDetector, STATES, QUALITY, angleDeg, assessQuality, pickSide } from "../static/detector.mjs";

for (const sc of SCENARIOS) {
  test(`Scénario ${sc.id} — ${sc.name}`, () => {
    const res = sc.run();
    assert.ok(res.pass, res.detail);
  });
}

// --- Vérifications complémentaires du moteur ---

test("makeLandmarks produit l'angle demandé", () => {
  for (const a of [30, 100, 150, 165]) {
    const l = makeLandmarks(a);
    assert.ok(Math.abs(angleDeg(l[11], l[13], l[15]) - a) < 1e-6);
  }
});

test("REP_COMPLETED est transitoire (une seule frame), puis UP", () => {
  const r = run(new Sim().hold(165, 500).rep(1500));
  assert.equal(r.reps, 1);
  assert.ok(r.states.has(STATES.REP_COMPLETED));
  assert.equal(r.detector.state, STATES.UP);
});

test("aucun comptage si la visibilité du bras est < 0.5 (NOT_READY)", () => {
  const d = new PushupDetector();
  let t = 0;
  const feed = (a) => d.processFrame(makeLandmarks(a, { visibility: 0.3, otherSide: 0.3 }), (t += 33));
  for (let i = 0; i < 3; i++) { feed(165); feed(30); feed(165); }
  assert.equal(d.reps, 0);
  assert.equal(feed(165).state, STATES.NOT_READY);
});

test("choix du côté le plus visible", () => {
  const l = makeLandmarks(90);
  assert.equal(pickSide(l).name, "left");
  for (const i of [11, 13, 15]) l[i] = { ...l[i], visibility: 0.1 };
  for (const i of [12, 14, 16]) l[i] = { ...l[i], visibility: 0.95 };
  assert.equal(pickSide(l).name, "right");
});

test("qualité : ok / too_close / body_partly_out / low_visibility", () => {
  const ok = makeLandmarks(165);
  assert.equal(assessQuality(ok), QUALITY.OK);
  const close = ok.map((p) => ({ ...p, x: (p.x - 0.5) * 3 + 0.5 }));
  assert.equal(assessQuality(close), QUALITY.TOO_CLOSE);
  const out = makeLandmarks(165); out[27] = { ...out[27], x: 1.05 };
  assert.equal(assessQuality(out), QUALITY.BODY_PARTLY_OUT);
  assert.equal(assessQuality(makeLandmarks(165, { visibility: 0.2 })), QUALITY.LOW_VISIBILITY);
  assert.equal(assessQuality(null), QUALITY.LOW_VISIBILITY);
});

test("un saut isolé > 40° est rejeté sans comptage", () => {
  const d = new PushupDetector();
  let t = 0;
  for (let i = 0; i < 10; i++) d.processFrame(makeLandmarks(165), (t += 33));
  const out = d.processFrame(makeLandmarks(40), (t += 33)); // aberration d'une frame
  assert.equal(out.rejected, true);
  for (let i = 0; i < 10; i++) d.processFrame(makeLandmarks(165), (t += 33));
  assert.equal(d.reps, 0);
  assert.equal(d.state, STATES.UP);
});
