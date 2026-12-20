"""Base SQLite : migration v1 → v2 idempotente, édition, suppression, filtres de date."""
import os
import sqlite3
import tempfile
import unittest
import uuid

from app import calories, config, db
from app.schemas import validate_session

V1_SCHEMA = """
CREATE TABLE vision_sessions(id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
  exercise_type TEXT NOT NULL DEFAULT 'pushup', target_sets INT, target_reps INT,
  started_at TEXT, completed_at TEXT, status TEXT, total_reps INT, total_duration_s REAL,
  sync_status TEXT DEFAULT 'synced', created_at TEXT);
CREATE TABLE vision_sets(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, set_number INT NOT NULL,
  target_reps INT, completed_reps INT, duration_s REAL, rest_duration_s REAL,
  manual_corrections INT DEFAULT 0, UNIQUE(session_id, set_number));
CREATE TABLE vision_events(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
  event_type TEXT, ts_ms INT, metadata_json TEXT);
INSERT INTO vision_sessions VALUES('s1','owner','pushup',3,12,'2026-10-23T04:10:30.892Z','2026-10-23T04:14:08.457Z','completed',36,217.6,'synced','2026-10-23T04:14:08+00:00');
INSERT INTO vision_sessions VALUES('s2','owner','pushup',3,10,'2026-10-22T04:50:00Z','2026-10-22T04:56:00Z','completed',28,360.0,'synced','2026-10-22T04:48:40+00:00');
INSERT INTO vision_sets VALUES(1,'s1',1,12,12,41.7,34.0,0);
INSERT INTO vision_sets VALUES(2,'s1',2,12,12,29.9,60.2,0);
INSERT INTO vision_sets VALUES(3,'s1',3,12,12,32.8,0.0,0);
INSERT INTO vision_sets VALUES(4,'s2',1,10,10,70,60,0);
INSERT INTO vision_sets VALUES(5,'s2',2,10,10,65,60,0);
INSERT INTO vision_sets VALUES(6,'s2',3,10,8,55,0,1);
INSERT INTO vision_events VALUES(1,'s1','set_start',9352,'{"set":1}');
"""


def payload(exercise="pushup", reps=(10, 8), completed="2026-10-23T09:00:00Z", **kw):
    b = {"id": str(uuid.uuid4()), "exercise_type": exercise, "target_sets": len(reps), "target_reps": 10,
         "started_at": completed, "completed_at": completed, "status": "completed",
         "total_reps": sum(reps), "total_duration_s": 60,
         "sets": [{"set_number": i + 1, "target_reps": 10, "completed_reps": r, "duration_s": 20}
                  for i, r in enumerate(reps)],
         "events": [{"event_type": "set_end", "ts_ms": 1, "metadata": {}}]}
    b.update(kw)
    s = validate_session(b)
    s["kcal"] = calories.estimate_kcal(s["exercise_type"], s["variant"], s["total_reps"], s["body_weight_kg"])
    return s


class DbTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self._old = config.DB_PATH
        config.DB_PATH = os.path.join(self.tmp, "vision.db")

    def tearDown(self):
        config.DB_PATH = self._old

    def raw(self):
        return sqlite3.connect(config.DB_PATH)


class MigrationTest(DbTestBase):
    def test_v1_to_v2_keeps_rows_and_is_idempotent(self):
        c = self.raw(); c.executescript(V1_SCHEMA); c.close()
        changes = db.init()
        self.assertIn("+vision_sessions.variant", changes)
        self.assertIn("+vision_sessions.kcal", changes)
        c = self.raw()
        cols = [r[1] for r in c.execute("PRAGMA table_info(vision_sessions)")]
        for col in ("variant", "body_weight_kg", "kcal"):
            self.assertIn(col, cols)
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_sessions").fetchone()[0], 2)
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_sets").fetchone()[0], 6)
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_events").fetchone()[0], 1)
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_audit").fetchone()[0], 0)
        row = c.execute("SELECT variant, body_weight_kg, kcal, total_reps FROM vision_sessions WHERE id='s1'").fetchone()
        self.assertEqual(row, ("classic", 70.0, 16.2, 36))
        c.close()
        self.assertEqual(db.init(), [])  # 2e passage : rien à faire
        self.assertEqual(db.init(), [])
        c = self.raw()
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_sessions").fetchone()[0], 2)
        c.close()

    def test_fresh_database(self):
        db.init()
        sid, created, stored = db.save_session("owner", payload("dips", (12, 10), variant="knees_bent"), "local")
        self.assertTrue(created)
        self.assertEqual(stored, {"variant": "knees_bent", "kcal": calories.estimate_kcal("dips", "knees_bent", 22, 70.0),
                                  "sync_status": "local"})


class EditDeleteTest(DbTestBase):
    def setUp(self):
        super().setUp()
        db.init()

    def test_idempotent_save_returns_stored(self):
        p = payload()
        a = db.save_session("owner", p)
        b = db.save_session("owner", p)
        self.assertEqual((a[0], a[1]), (p["id"], True))
        self.assertEqual((b[0], b[1]), (p["id"], False))
        self.assertEqual(b[2]["kcal"], a[2]["kcal"])
        with self.assertRaises(db.Conflict):
            db.save_session("autre", p)

    def test_patch_redistributes_from_last_set(self):
        p = payload(reps=(10, 10, 8)); db.save_session("owner", p)
        r = db.update_session_reps("owner", p["id"], total_reps=24)   # -4 sur la dernière série
        self.assertEqual([s["completed_reps"] for s in r["sets"]], [10, 10, 4])
        r = db.update_session_reps("owner", p["id"], total_reps=15)   # -9 : dernière à 0, report de 5
        self.assertEqual([s["completed_reps"] for s in r["sets"]], [10, 5, 0])
        r = db.update_session_reps("owner", p["id"], total_reps=17)   # +2 sur la dernière série
        self.assertEqual([s["completed_reps"] for s in r["sets"]], [10, 5, 2])
        self.assertEqual(r["total_reps"], 17)
        self.assertEqual(r["kcal"], calories.estimate_kcal("pushup", "classic", 17, 70.0))
        row = db.list_sessions("owner")[0]
        self.assertEqual((row["total_reps"], row["kcal"]), (17, r["kcal"]))

    def test_patch_clamps_and_carries_over(self):
        p = payload(reps=(499, 498)); db.save_session("owner", p)
        r = db.update_session_reps("owner", p["id"], total_reps=1000)
        self.assertEqual([s["completed_reps"] for s in r["sets"]], [500, 500])
        with self.assertRaises(ValueError):
            db.update_session_reps("owner", p["id"], total_reps=1001)

    def test_patch_variant_uses_stored_weight(self):
        p = payload(reps=(10,), body_weight_kg=100); db.save_session("owner", p)
        r = db.update_session_reps("owner", p["id"], variant="knee")
        self.assertEqual((r["variant"], r["kcal"]), ("knee", calories.estimate_kcal("pushup", "knee", 10, 100)))
        with self.assertRaises(ValueError):
            db.update_session_reps("owner", p["id"], variant="knees_bent")

    def test_patch_and_delete_other_user_is_none(self):
        p = payload(); db.save_session("owner", p)
        self.assertIsNone(db.update_session_reps("autre", p["id"], total_reps=1))
        self.assertIs(db.delete_session("autre", p["id"]), False)
        self.assertIs(db.delete_session("owner", "inconnu"), False)
        self.assertEqual(len(db.list_sessions("owner")), 1)

    def test_delete_cascades_and_audits(self):
        p = payload(reps=(10, 8)); db.save_session("owner", p, "synced")
        keep = payload(reps=(5,)); db.save_session("owner", keep)
        db.update_session_reps("owner", p["id"], total_reps=17)
        self.assertEqual(db.delete_session("owner", p["id"]), "synced")
        c = self.raw()
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_sessions WHERE id=?", (p["id"],)).fetchone()[0], 0)
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_sets WHERE session_id=?", (p["id"],)).fetchone()[0], 0)
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_events WHERE session_id=?", (p["id"],)).fetchone()[0], 0)
        self.assertEqual(c.execute("SELECT COUNT(*) FROM vision_sessions").fetchone()[0], 1)
        actions = [r[0] for r in c.execute("SELECT action FROM vision_audit WHERE session_id=? ORDER BY id", (p["id"],))]
        self.assertEqual(actions, ["update", "delete"])
        c.close()

    def test_date_filters_mixed_formats(self):
        a = payload(completed="2026-10-22T21:59:59.999Z")   # 23:59:59 à Paris le 22
        b = payload(completed="2026-10-22T22:00:00Z")       # 00:00 à Paris le 23
        c = payload(completed="2026-10-23T23:30:00+02:00")  # 23:30 à Paris le 23
        d = payload("dips", completed="2026-10-23T08:00:00.500Z")
        for p in (a, b, c, d):
            db.save_session("owner", p)
        day = db.list_sessions("owner", 20, "2026-10-22 22:00:00.000", "2026-10-23 22:00:00.000")
        self.assertEqual([s["id"] for s in day], [c["id"], d["id"], b["id"]])  # tri completed_at DESC
        dips = db.list_sessions("owner", 20, "2026-10-22 22:00:00.000", "2026-10-23 22:00:00.000", "dips")
        self.assertEqual([s["id"] for s in dips], [d["id"]])
        self.assertEqual(dips[0]["variant"], "legs_straight")
        self.assertIn("kcal", dips[0])


if __name__ == "__main__":
    unittest.main()
