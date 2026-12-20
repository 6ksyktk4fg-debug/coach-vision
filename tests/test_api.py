"""Tests de l'API v2 contre l'application ASGI, sans réseau ni httpx.

Sautés si FastAPI n'est pas installé ; à lancer dans l'image :
    docker run --rm coach-vision:latest python -m unittest discover -s tests -p 'test_*.py' -v
"""
import asyncio
import importlib.util
import json
import os
import tempfile
import unittest
import uuid

HAS_FASTAPI = importlib.util.find_spec("fastapi") is not None


def _client(app):
    def call(method, path, body=None, cookie=None, ctype="application/json"):
        raw = b"" if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        path_only, _, qs = path.partition("?")
        headers = [(b"host", b"test")]
        if body is not None:
            headers.append((b"content-type", ctype.encode()))
        if cookie:
            headers.append((b"cookie", f"cv_auth={cookie}".encode()))
        scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
                 "scheme": "http", "path": path_only, "raw_path": path_only.encode(), "root_path": "",
                 "query_string": qs.encode(), "headers": headers, "client": ("127.0.0.1", 1),
                 "server": ("test", 80)}
        sent = {"status": None, "body": b""}
        messages = [{"type": "http.request", "body": raw, "more_body": False}]

        async def receive():
            return messages.pop(0) if messages else {"type": "http.disconnect"}

        async def send(msg):
            if msg["type"] == "http.response.start":
                sent["status"] = msg["status"]
            elif msg["type"] == "http.response.body":
                sent["body"] += msg.get("body", b"")

        asyncio.run(app(scope, receive, send))
        try:
            data = json.loads(sent["body"] or b"null")
        except ValueError:
            data = sent["body"]
        return sent["status"], data
    return call


def payload(exercise="pushup", reps=(10, 8), **kw):
    b = {"id": str(uuid.uuid4()), "exercise_type": exercise, "target_sets": len(reps), "target_reps": 10,
         "started_at": "2026-10-23T08:00:00Z", "completed_at": "2026-10-23T08:05:00Z", "status": "completed",
         "total_reps": sum(reps), "total_duration_s": 300,
         "sets": [{"set_number": i + 1, "target_reps": 10, "completed_reps": r, "duration_s": 20,
                   "rest_duration_s": 0, "manual_corrections": 0} for i, r in enumerate(reps)],
         "events": []}
    b.update(kw)
    return b


@unittest.skipUnless(HAS_FASTAPI, "FastAPI absent : test exécuté dans l'image Docker")
class ApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.mkdtemp()
        os.environ.update(VISION_ACCESS_KEY="a" * 32, VISION_SESSION_SECRET="b" * 32,
                          DB_PATH=os.path.join(tmp, "vision.db"), PATH_PREFIX="/vision")
        from app import auth, config, db, main, sync
        config.ACCESS_KEY, config.SESSION_SECRET = b"a" * 32, b"b" * 32
        config.DB_PATH = os.environ["DB_PATH"]
        db.init()
        cls.db, cls.config, cls.sync = db, config, sync
        cls.call = staticmethod(_client(main.app))
        cls.cookie = auth.make_cookie("owner")
        cls.other = auth.make_cookie("intrus")
        # Synchro activée mais interceptée : on enregistre les appels, aucun réseau.
        cls.pushes = []
        config.SYNC_URL, config.SYNC_TOKEN = "http://sync.invalid/x", "t"

        class Resp:
            def __init__(self, data): self.data = data
            def read(self): return self.data
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def fake_urlopen(req, timeout=None):
            cls.pushes.append(json.loads(req.data))
            return Resp(b'{"status":"ok","reps":1}')
        sync.urllib.request.urlopen = fake_urlopen

    def setUp(self):
        self.pushes.clear()

    def test_auth_required_everywhere(self):
        sid = str(uuid.uuid4())
        for method, path, body in [("GET", "/api/sessions", None), ("POST", "/api/sessions", payload()),
                                   ("PATCH", f"/api/sessions/{sid}", {"total_reps": 1}),
                                   ("DELETE", f"/api/sessions/{sid}", None)]:
            self.assertEqual(self.call(method, path, body)[0], 401, path)
        self.assertEqual(self.call("GET", "/api/health")[0], 200)

    def test_v1_payload_defaults_and_kcal(self):
        st, data = self.call("POST", "/vision/api/sessions", payload(), self.cookie)
        self.assertEqual(st, 201)
        self.assertEqual((data["variant"], data["kcal"], data["coach"]), ("classic", 8.1, "sent"))  # 18×0.45×70/70 = 8.1
        self.assertEqual(len(self.pushes), 1)
        self.assertNotIn("kcal", self.pushes[0]["session"])  # aucune calorie vers le service parent
        st2, again = self.call("POST", "/api/sessions", payload(id=data["id"]), self.cookie)
        self.assertEqual((st2, again["created"], again["kcal"]), (200, False, 8.1))

    def test_dips_never_pushed_and_local(self):
        st, data = self.call("POST", "/api/sessions", payload("dips", (12,), variant="knees_bent", body_weight_kg=70), self.cookie)
        self.assertEqual((st, data["coach"], data["variant"], data["kcal"]), (201, "skipped", "knees_bent", 4.8))
        self.assertEqual(self.pushes, [])
        row = [s for s in self.db.list_sessions("owner", 100) if s["id"] == data["id"]][0]
        self.assertEqual(row["sync_status"], "local")

    def test_rejections(self):
        self.assertEqual(self.call("POST", "/api/sessions", payload(kcal=5), self.cookie)[0], 422)
        self.assertEqual(self.call("POST", "/api/sessions", payload("dips", variant="knee"), self.cookie)[0], 422)
        self.assertEqual(self.call("POST", "/api/sessions", payload(total_reps=3), self.cookie)[0], 422)
        self.assertEqual(self.call("GET", "/api/sessions?from=hier", None, self.cookie)[0], 422)
        self.assertEqual(self.call("GET", "/api/sessions?exercise=squat", None, self.cookie)[0], 422)
        self.assertEqual(self.call("DELETE", "/api/sessions", None, self.cookie)[0], 405)  # pas de suppression en masse

    def test_get_filters(self):
        mk = lambda ts, ex="pushup": self.call("POST", "/api/sessions", payload(ex, (5,), completed_at=ts, started_at=ts), self.cookie)[1]["id"]
        a, b, c = mk("2026-11-01T22:30:00Z"), mk("2026-11-02T10:00:00.250Z", "dips"), mk("2026-11-03T08:00:00Z")
        st, data = self.call("GET", "/api/sessions?from=2026-11-02T00:00:00%2B01:00&to=2026-11-03T00:00:00%2B01:00", None, self.cookie)
        self.assertEqual(st, 200)
        # a = 2026-11-01T22:30Z = 23:30 (+01:00) le 1er → exclu ; b = le 2 → inclus ; c = le 3 → exclu (to exclu)
        self.assertEqual([s["id"] for s in data["sessions"]], [b])
        st, data = self.call("GET", "/api/sessions?from=2026-11-02T00:00:00Z&exercise=dips", None, self.cookie)
        self.assertEqual([s["id"] for s in data["sessions"]], [b])
        for key in ("variant", "body_weight_kg", "kcal", "sets"):
            self.assertIn(key, data["sessions"][0])

    def test_patch_and_delete(self):
        sid = self.call("POST", "/api/sessions", payload("pushup", (10, 10, 8)), self.cookie)[1]["id"]
        st, r = self.call("PATCH", f"/api/sessions/{sid}", {"total_reps": 15}, self.cookie)
        self.assertEqual((st, r["total_reps"], [s["completed_reps"] for s in r["sets"]]), (200, 15, [10, 5, 0]))
        st, r = self.call("PATCH", f"/api/sessions/{sid}", {"variant": "knee"}, self.cookie)
        self.assertEqual((st, r["variant"], r["kcal"]), (200, "knee", 4.2))  # 15×0.28×70/70
        self.assertEqual(self.call("PATCH", f"/api/sessions/{sid}", {"variant": "knees_bent"}, self.cookie)[0], 422)
        self.assertEqual(self.call("PATCH", f"/api/sessions/{sid}", {"kcal": 1}, self.cookie)[0], 422)
        self.assertEqual(self.call("PATCH", f"/api/sessions/{sid}", {"total_reps": 1}, self.other)[0], 404)
        self.assertEqual(self.call("DELETE", f"/api/sessions/{sid}", None, self.other)[0], 404)
        self.assertEqual(self.call("DELETE", f"/api/sessions/{uuid.uuid4()}", None, self.cookie)[0], 404)
        st, r = self.call("DELETE", f"/api/sessions/{sid}", None, self.cookie)
        self.assertEqual((st, r), (200, {"deleted": True, "sync_status": "synced"}))
        self.assertEqual(self.call("DELETE", f"/api/sessions/{sid}", None, self.cookie)[0], 404)


if __name__ == "__main__":
    unittest.main()
