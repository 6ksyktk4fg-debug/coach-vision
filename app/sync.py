"""Push d'une séance terminée vers un **service parent optionnel** (webhook).

Pourquoi côté serveur et pas depuis le navigateur : le téléphone n'a alors qu'un
seul appel à faire (`POST /api/sessions`) et la synchro peut emprunter un réseau
interne, sans repasser par Internet.

Contrat du webhook (voir README) :
- requête : `POST <SYNC_URL>` avec en-tête `X-Vision-Token: <SYNC_TOKEN>` et un
  corps JSON `{"user_id": uid, "session": {...}}` ;
- réponse attendue : `{"status": "ok"}` (enregistré) ou
  `{"status": "duplicate"}` (déjà connu : le service déduplique par identifiant
  de séance si le push est rejoué).

Un échec de synchro ne fait **jamais** échouer l'enregistrement local : la séance
est déjà en base, le statut est renvoyé au navigateur (champ `coach`).

Statuts renvoyés : `sent` · `duplicate` · `skipped` (non configuré, ou exercice
autre que les pompes) · `failed`.
"""
from __future__ import annotations

import json
import logging
import urllib.error
import urllib.request

from . import config

log = logging.getLogger("coach-vision.sync")

TIMEOUT_S = 8


def enabled() -> bool:
    return bool(config.SYNC_URL and config.SYNC_TOKEN)


def push_session(uid: str, session: dict) -> str:
    """Envoie la séance au service parent. Bloquant : à appeler via `asyncio.to_thread`."""
    # v2 : seules les pompes sont synchronisées. Dips (et tout autre exercice) : aucun appel réseau.
    if session.get("exercise_type") != "pushup":
        return "skipped"
    if not enabled():
        return "skipped"
    body = json.dumps({"user_id": uid, "session": session},
                      separators=(",", ":")).encode()
    req = urllib.request.Request(
        config.SYNC_URL,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Vision-Token": config.SYNC_TOKEN,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
            payload = json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as exc:  # 401, 422, 500…
        detail = ""
        try:
            detail = exc.read()[:200].decode(errors="replace")
        except Exception:  # noqa: BLE001 - le détail est cosmétique
            pass
        log.warning("push de synchro refusé (HTTP %s) : %s", exc.code, detail)
        return "failed"
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        log.warning("push de synchro injoignable : %s", exc)
        return "failed"
    except json.JSONDecodeError:
        log.warning("push de synchro : réponse illisible")
        return "failed"

    status = payload.get("status")
    if status == "ok":
        log.info("séance %s synchronisée (%s reps)",
                 session.get("id"), payload.get("reps"))
        return "sent"
    if status == "duplicate":
        log.info("séance %s déjà connue du service parent (aucun doublon créé)", session.get("id"))
        return "duplicate"
    log.warning("push de synchro : statut inattendu %s", status)
    return "failed"
