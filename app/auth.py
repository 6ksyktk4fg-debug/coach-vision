"""Authentification : cookie signé (HMAC-SHA256) et jeton de séance HMAC.

- Cookie  : base64url({"uid","exp"}).hex(hmac)  — clé dérivée de VISION_SESSION_SECRET
            (ou de VISION_ACCESS_KEY si le secret est absent).
- Jeton   : base64url({"uid","session","exp"}).hex(hmac) — signé avec VISION_SESSION_SECRET,
            TTL 2 h. Le uid vient TOUJOURS du jeton, jamais du body.

Générer un jeton (pour un service externe éventuel) :
    python -m app.auth token <uid> <session_id>
"""
import base64
import hashlib
import hmac
import json
import re
import sys
import time

from . import config

_UID_RE = re.compile(r"^[A-Za-z0-9_\-:.]{1,64}$")


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _b64d(text: str) -> bytes:
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + pad)


def _derive(purpose: bytes) -> bytes | None:
    base = config.SESSION_SECRET or config.ACCESS_KEY
    if base is None:
        return None
    return hmac.new(base, b"coach-vision:" + purpose, hashlib.sha256).digest()


def _sign(key: bytes, payload: dict) -> str:
    body = _b64e(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode())
    sig = hmac.new(key, body.encode(), hashlib.sha256).hexdigest()
    return f"{body}.{sig}"


def _verify(key: bytes | None, value: str | None, max_len: int = 1024) -> dict | None:
    if not key or not value or len(value) > max_len or value.count(".") != 1:
        return None
    body, sig = value.split(".", 1)
    expected = hmac.new(key, body.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, sig):
        return None
    try:
        payload = json.loads(_b64d(body))
    except (ValueError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    exp = payload.get("exp")
    if not isinstance(exp, int) or isinstance(exp, bool) or exp < int(time.time()):
        return None
    uid = payload.get("uid")
    if not isinstance(uid, str) or not _UID_RE.match(uid):
        return None
    return payload


def check_access_key(candidate: str | None) -> bool:
    if config.ACCESS_KEY is None or not candidate:
        return False
    return hmac.compare_digest(config.ACCESS_KEY, candidate.strip().lower().encode())


def make_cookie(uid: str, now: int | None = None) -> str | None:
    key = _derive(b"cookie")
    if key is None:
        return None
    now = int(time.time()) if now is None else now
    return _sign(key, {"uid": uid, "exp": now + config.COOKIE_MAX_AGE})


def read_cookie(value: str | None) -> str | None:
    payload = _verify(_derive(b"cookie"), value)
    return payload["uid"] if payload else None


def make_session_token(uid: str, session: str, ttl: int = config.TOKEN_TTL, now: int | None = None) -> str:
    if config.SESSION_SECRET is None:
        raise RuntimeError("VISION_SESSION_SECRET manquant ou invalide")
    if not _UID_RE.match(uid):
        raise ValueError("uid invalide")
    now = int(time.time()) if now is None else now
    return _sign(config.SESSION_SECRET, {"uid": uid, "session": str(session)[:64], "exp": now + ttl})


def read_session_token(value: str | None) -> dict | None:
    payload = _verify(config.SESSION_SECRET, value)
    if payload is None:
        return None
    # Le TTL du jeton ne peut pas dépasser 2 h, même si signé avec une exp plus lointaine.
    if payload["exp"] > int(time.time()) + config.TOKEN_TTL + 60:
        return None
    return payload


if __name__ == "__main__":  # pragma: no cover
    if len(sys.argv) == 4 and sys.argv[1] == "token":
        print(make_session_token(sys.argv[2], sys.argv[3]))
    else:
        print("usage: python -m app.auth token <uid> <session_id>", file=sys.stderr)
        sys.exit(2)
