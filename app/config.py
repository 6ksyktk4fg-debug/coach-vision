"""Configuration par variables d'environnement, avec valeurs par défaut sûres.

Si les clés manquent ou sont invalides, l'application démarre quand même :
seule l'authentification échoue (401). /api/health répond toujours.
"""
import os
import re

VERSION = "2.0.0"

_HEX32 = re.compile(r"^[0-9a-fA-F]{32}$")


def _hex_key(name: str) -> bytes | None:
    value = os.environ.get(name, "").strip()
    if not _HEX32.match(value):
        return None
    return value.lower().encode()


def _prefix(value: str) -> str:
    value = (value or "").strip()
    if not value or value == "/":
        return ""
    return "/" + value.strip("/")


ACCESS_KEY: bytes | None = _hex_key("VISION_ACCESS_KEY")
SESSION_SECRET: bytes | None = _hex_key("VISION_SESSION_SECRET")
DB_PATH: str = os.environ.get("DB_PATH", "/data/vision.db")
PATH_PREFIX: str = _prefix(os.environ.get("PATH_PREFIX", "/vision"))

COOKIE_NAME = "cv_auth"
COOKIE_MAX_AGE = 30 * 24 * 3600  # 30 jours
TOKEN_TTL = 2 * 3600             # 2 h (jeton de séance)
DEFAULT_UID = "owner"            # utilisateur associé à la clé d'accès

# --- Webhook de synchronisation optionnel vers un service parent -------------
# Vide = désactivée. Le service doit accepter POST {user_id, session} avec
# l'en-tête X-Vision-Token et répondre {"status": "ok"} ou {"status": "duplicate"}.
SYNC_URL: str = os.environ.get("SYNC_URL", "").strip()
SYNC_TOKEN: str = os.environ.get("SYNC_TOKEN", "").strip()
