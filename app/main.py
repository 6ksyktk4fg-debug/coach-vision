"""Coach Vision — API FastAPI + service des fichiers statiques.

Le serveur ne reçoit que des métriques JSON : jamais d'image, de vidéo ni de landmark.
"""
import asyncio
import json
import logging
import mimetypes
import struct
import time
import zlib
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from . import auth, calories, config, db, sync
from .schemas import EXERCISES, ValidationError, validate_patch, validate_session

# Types MIME indispensables (modules ES et WebAssembly refusés par Safari sinon).
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/octet-stream", ".task")
mimetypes.add_type("application/manifest+json", ".webmanifest")

# Le log d'accès d'uvicorn écrirait les URLs complètes (?k= / ?t=) : on le coupe.
logging.getLogger("uvicorn.access").disabled = True
log = logging.getLogger("coach_vision")
log.setLevel(logging.INFO)
if not log.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    log.addHandler(_h)

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"
MAX_BODY = 64 * 1024


# ---------------------------------------------------------------- middlewares ASGI purs
class PrefixStripMiddleware:
    """Retire le préfixe (/vision) s'il est présent ; tolère les deux cas côté reverse proxy."""

    def __init__(self, app, prefix: str):
        self.app = app
        self.prefix = prefix

    async def __call__(self, scope, receive, send):
        if self.prefix and scope["type"] in ("http", "websocket"):
            path = scope.get("path", "")
            if path == self.prefix or path.startswith(self.prefix + "/"):
                new_path = path[len(self.prefix):] or "/"
                scope = dict(scope)
                scope["path"] = new_path
                scope["raw_path"] = new_path.encode()
                scope["state"] = {**scope.get("state", {}), "prefix_seen": True}
        await self.app(scope, receive, send)


class HeadersMiddleware:
    """Cache-Control + en-têtes de sécurité, sans bufferiser le corps (pas de BaseHTTPMiddleware)."""

    IMMUTABLE = b"public, max-age=31536000, immutable"
    NO_STORE = b"no-store, must-revalidate"

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        cache = self.IMMUTABLE if path.startswith("/static/vision/") else self.NO_STORE

        async def send_wrapper(message):
            if message["type"] == "http.response.start":
                headers = [(k, v) for k, v in message.get("headers", []) if k.lower() != b"cache-control"]
                headers += [
                    (b"cache-control", cache),
                    (b"x-content-type-options", b"nosniff"),
                    (b"referrer-policy", b"no-referrer"),
                    (b"x-frame-options", b"DENY"),
                    (b"permissions-policy", b"camera=(self), microphone=(), geolocation=()"),
                ]
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_wrapper)


# ---------------------------------------------------------------- icône PNG (générée, pas de binaire déployé)
def _make_icon(size: int = 180) -> bytes:
    bg, ring = (11, 13, 16), (61, 220, 132)
    cx = cy = (size - 1) / 2
    r_out, r_in = size * 0.36, size * 0.25
    rows = bytearray()
    for y in range(size):
        rows.append(0)
        for x in range(size):
            d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
            rows.extend(ring if r_in <= d <= r_out else bg)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(rows), 9)) + chunk(b"IEND", b"")


ICON = _make_icon()


# ---------------------------------------------------------------- application
@asynccontextmanager
async def lifespan(_app):
    changes = db.init()
    if changes:
        log.info("migration base : %s", " ; ".join(changes))
    log.info("coach-vision %s démarré (auth %s)", config.VERSION,
             "configurée" if config.ACCESS_KEY or config.SESSION_SECRET else "NON configurée")
    yield


app = FastAPI(title="Coach Vision", version=config.VERSION, docs_url=None, redoc_url=None,
              openapi_url=None, lifespan=lifespan)
app.add_middleware(HeadersMiddleware)
app.add_middleware(PrefixStripMiddleware, prefix=config.PATH_PREFIX)  # ajouté en dernier = exécuté en premier
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


def _unauthorized(detail: str = "non autorisé") -> JSONResponse:
    return JSONResponse({"error": detail}, status_code=401)


def _current_uid(request: Request) -> str | None:
    return auth.read_cookie(request.cookies.get(config.COOKIE_NAME))


def _home_url(request: Request) -> str:
    if request.scope.get("state", {}).get("prefix_seen"):
        return config.PATH_PREFIX + "/"
    return "./"


def _login_response(request: Request, uid: str) -> Response:
    value = auth.make_cookie(uid)
    if value is None:
        return _unauthorized_page()
    resp = RedirectResponse(_home_url(request), status_code=303)
    resp.set_cookie(config.COOKIE_NAME, value, max_age=config.COOKIE_MAX_AGE, path="/",
                    httponly=True, secure=True, samesite="lax")
    return resp


def _unauthorized_page() -> HTMLResponse:
    html = ("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>"
            "<title>Coach Vision</title><body style='background:#0b0d10;color:#f4f6f8;font:24px system-ui;"
            "padding:32px'><h1>Accès refusé</h1><p>Lien invalide ou expiré. Redemande un lien d'accès.</p>")
    return HTMLResponse(html, status_code=401)


@app.get("/api/health")
def health():
    ok = db.ping()
    return JSONResponse({"status": "ok" if ok else "degraded", "version": config.VERSION,
                         "db": "ok" if ok else "error"}, status_code=200 if ok else 503)


@app.get("/")
@app.get("/index.html")
def index(request: Request):
    k = request.query_params.get("k")
    t = request.query_params.get("t")
    if k is not None:
        return _login_response(request, config.DEFAULT_UID) if auth.check_access_key(k) else _unauthorized_page()
    if t is not None:
        payload = auth.read_session_token(t)
        return _login_response(request, payload["uid"]) if payload else _unauthorized_page()
    return FileResponse(STATIC_DIR / "index.html", media_type="text/html")


@app.get("/icon.png")
def icon():
    return Response(ICON, media_type="image/png")


@app.get("/api/me")
def me(request: Request):
    uid = _current_uid(request)
    if not uid:
        return _unauthorized()
    return {"authenticated": True}


@app.post("/api/sessions")
async def create_session(request: Request):
    uid = _current_uid(request)
    if not uid:
        return _unauthorized()
    ctype = request.headers.get("content-type", "")
    if not ctype.startswith("application/json"):
        return JSONResponse({"error": "Content-Type application/json requis"}, status_code=415)
    raw = await request.body()
    if len(raw) > MAX_BODY:
        return JSONResponse({"error": "corps trop volumineux"}, status_code=413)
    try:
        body = json.loads(raw)
        session = validate_session(body)
    except json.JSONDecodeError:
        return JSONResponse({"error": "JSON invalide"}, status_code=400)
    except ValidationError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    # Calories : toujours calculées ici (le client ne peut pas en envoyer, cf. schemas).
    session["kcal"] = calories.estimate_kcal(session["exercise_type"], session["variant"],
                                             session["total_reps"], session["body_weight_kg"])
    is_pushup = session["exercise_type"] == "pushup"
    t0 = time.perf_counter()
    try:
        sid, created, stored = db.save_session(uid, session, sync_status="synced" if is_pushup else "local")
    except db.Conflict:
        return JSONResponse({"error": "identifiant déjà utilisé"}, status_code=409)
    log.info("session id=%s exo=%s created=%s duree_s=%.1f sets=%d db_ms=%.1f", sid, session["exercise_type"],
             created, session["total_duration_s"], len(session["sets"]), (time.perf_counter() - t0) * 1000)
    coach = "skipped"
    if is_pushup:
        # Synchro vers le service parent — pompes uniquement, hors boucle asyncio (urllib est bloquant) et
        # seulement après l'écriture locale : un échec ici ne remet pas en cause la séance.
        # Aucune calorie n'est envoyée au service parent.
        push = {k: v for k, v in session.items() if k != "kcal"}
        coach = await asyncio.to_thread(sync.push_session, uid, push)
        new_status = {"sent": "synced", "duplicate": "synced", "failed": "failed"}.get(coach, "local")
        if new_status != stored.get("sync_status"):
            db.set_sync_status(uid, sid, new_status)
    return JSONResponse({"id": sid, "created": created, "coach": coach,
                         "variant": stored["variant"], "kcal": stored["kcal"]},
                        status_code=201 if created else 200)


def _utc_bound(value: str | None, name: str) -> str | None:
    """ISO 8601 → instant UTC « YYYY-MM-DD HH:MM:SS.fff » (sans fuseau = UTC). ValueError si invalide."""
    if value is None or value == "":
        return None
    if len(value) > 40:
        raise ValueError(f"{name}: date ISO 8601 invalide")
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"{name}: date ISO 8601 invalide") from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]


@app.get("/api/sessions")
def get_sessions(request: Request, limit: int = Query(20, ge=1, le=100),
                 from_: str | None = Query(None, alias="from"), to: str | None = Query(None),
                 exercise: str | None = Query(None)):
    uid = _current_uid(request)
    if not uid:
        return _unauthorized()
    try:
        lo, hi = _utc_bound(from_, "from"), _utc_bound(to, "to")
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    if exercise is not None and exercise not in EXERCISES:
        return JSONResponse({"error": "exercise: valeur non supportée"}, status_code=422)
    return {"sessions": db.list_sessions(uid, limit, lo, hi, exercise)}


def _valid_sid(sid: str) -> bool:
    return 0 < len(sid) <= 64


@app.patch("/api/sessions/{sid}")
async def patch_session(sid: str, request: Request):
    uid = _current_uid(request)
    if not uid:
        return _unauthorized()
    if not request.headers.get("content-type", "").startswith("application/json"):
        return JSONResponse({"error": "Content-Type application/json requis"}, status_code=415)
    raw = await request.body()
    if len(raw) > 4096:
        return JSONResponse({"error": "corps trop volumineux"}, status_code=413)
    try:
        patch = validate_patch(json.loads(raw))
    except json.JSONDecodeError:
        return JSONResponse({"error": "JSON invalide"}, status_code=400)
    except ValidationError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    if not _valid_sid(sid):
        return JSONResponse({"error": "séance introuvable"}, status_code=404)
    try:
        res = db.update_session_reps(uid, sid, patch.get("total_reps"), patch.get("variant"))
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    if res is None:
        return JSONResponse({"error": "séance introuvable"}, status_code=404)
    log.info("session id=%s modifiée (total=%s)", sid, res["total_reps"])
    return res


@app.delete("/api/sessions/{sid}")
def delete_session(sid: str, request: Request):
    uid = _current_uid(request)
    if not uid:
        return _unauthorized()
    status = db.delete_session(uid, sid) if _valid_sid(sid) else False
    if status is False:
        return JSONResponse({"error": "séance introuvable"}, status_code=404)
    log.info("session id=%s supprimée", sid)
    return {"deleted": True, "sync_status": status}
