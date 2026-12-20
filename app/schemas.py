"""Validation stricte du corps POST /api/sessions (whitelist, types, bornes).

Volontairement sans dépendance : chaque niveau refuse tout champ inconnu.
Aucune donnée corporelle n'est acceptée : les métadonnées d'événements sont
limitées à quelques scalaires courts (pas de tableaux, donc pas de landmarks).
"""
import re
import uuid
from datetime import datetime

from . import calories

EXERCISES = {"pushup", "dips"}
VARIANTS = {ex: set(v) for ex, v in calories.VARIANTS.items()}
STATUSES = {"completed", "aborted"}
EVENT_TYPES = {
    "session_start", "set_start", "set_end", "rest_start", "rest_end", "rest_skipped",
    "pause", "resume", "manual_plus", "manual_minus", "lost_reset", "too_fast",
    "partial_rep", "model_cdn", "model_cpu", "session_end", "variant_change",
}

SESSION_FIELDS = {
    "id", "exercise_type", "target_sets", "target_reps", "started_at", "completed_at",
    "status", "total_reps", "total_duration_s", "sets", "events",
    "variant", "body_weight_kg",  # v2, optionnels (les séances v1 en file arrivent sans)
}  # « kcal » n'en fait volontairement pas partie : calculé par le serveur, refusé du client
SESSION_REQUIRED = {"id", "target_sets", "target_reps", "started_at", "completed_at", "status", "total_reps", "total_duration_s", "sets"}
SET_FIELDS = {"set_number", "target_reps", "completed_reps", "duration_s", "rest_duration_s", "manual_corrections"}
SET_REQUIRED = {"set_number", "target_reps", "completed_reps", "duration_s"}
EVENT_FIELDS = {"event_type", "ts_ms", "metadata"}

_META_KEY = re.compile(r"^[a-z_]{1,24}$")


class ValidationError(ValueError):
    pass


def _int(v, name, lo, hi):
    if isinstance(v, bool) or not isinstance(v, int):
        raise ValidationError(f"{name}: entier attendu")
    if not lo <= v <= hi:
        raise ValidationError(f"{name}: hors bornes [{lo}, {hi}]")
    return v


def _num(v, name, lo, hi):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValidationError(f"{name}: nombre attendu")
    v = float(v)
    if v != v or not lo <= v <= hi:  # NaN ou hors bornes
        raise ValidationError(f"{name}: hors bornes [{lo}, {hi}]")
    return round(v, 3)


def _iso(v, name):
    if not isinstance(v, str) or len(v) > 40:
        raise ValidationError(f"{name}: date ISO attendue")
    try:
        datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValidationError(f"{name}: date ISO invalide") from exc
    return v


def _fields(obj, allowed, required, where):
    if not isinstance(obj, dict):
        raise ValidationError(f"{where}: objet attendu")
    unknown = set(obj) - allowed
    if unknown:
        raise ValidationError(f"{where}: champ(s) inconnu(s) {sorted(unknown)}")
    missing = required - set(obj)
    if missing:
        raise ValidationError(f"{where}: champ(s) manquant(s) {sorted(missing)}")


def validate_session(body) -> dict:
    _fields(body, SESSION_FIELDS, SESSION_REQUIRED, "session")

    sid = body["id"]
    try:
        parsed = uuid.UUID(str(sid))
    except (ValueError, AttributeError) as exc:
        raise ValidationError("id: uuid attendu") from exc
    if not isinstance(sid, str) or parsed.version != 4:
        raise ValidationError("id: uuid v4 attendu")

    exercise = body.get("exercise_type", "pushup")
    if exercise not in EXERCISES:
        raise ValidationError("exercise_type: valeur non supportée")
    status = body["status"]
    if status not in STATUSES:
        raise ValidationError("status: valeur non supportée")

    variant = body.get("variant", calories.DEFAULT_VARIANT[exercise])
    if not isinstance(variant, str) or variant not in VARIANTS[exercise]:
        raise ValidationError(f"variant: valeur incohérente avec exercise_type « {exercise} »")
    weight = body.get("body_weight_kg")
    if weight is None:
        weight = calories.DEFAULT_WEIGHT_KG
    try:
        weight = calories.validate_weight(weight)
    except ValueError as exc:
        raise ValidationError(f"body_weight_kg: {exc}") from exc

    out = {
        "id": str(parsed),
        "exercise_type": exercise,
        "variant": variant,
        "body_weight_kg": weight,
        "target_sets": _int(body["target_sets"], "target_sets", 1, 20),
        "target_reps": _int(body["target_reps"], "target_reps", 1, 500),
        "started_at": _iso(body["started_at"], "started_at"),
        "completed_at": _iso(body["completed_at"], "completed_at"),
        "status": status,
        "total_reps": _int(body["total_reps"], "total_reps", 0, 500 * 20),
        "total_duration_s": _num(body["total_duration_s"], "total_duration_s", 0, 7200),
    }

    sets = body["sets"]
    if not isinstance(sets, list) or not 1 <= len(sets) <= 20:
        raise ValidationError("sets: 1 à 20 séries attendues")
    clean_sets, seen = [], set()
    for i, s in enumerate(sets):
        where = f"sets[{i}]"
        _fields(s, SET_FIELDS, SET_REQUIRED, where)
        n = _int(s["set_number"], f"{where}.set_number", 1, 20)
        if n in seen:
            raise ValidationError(f"{where}.set_number: doublon")
        seen.add(n)
        clean_sets.append({
            "set_number": n,
            "target_reps": _int(s["target_reps"], f"{where}.target_reps", 0, 500),
            "completed_reps": _int(s["completed_reps"], f"{where}.completed_reps", 0, 500),
            "duration_s": _num(s["duration_s"], f"{where}.duration_s", 0, 7200),
            "rest_duration_s": _num(s.get("rest_duration_s", 0), f"{where}.rest_duration_s", 0, 7200),
            "manual_corrections": _int(s.get("manual_corrections", 0), f"{where}.manual_corrections", 0, 1000),
        })
    if sum(s["completed_reps"] for s in clean_sets) != out["total_reps"]:
        raise ValidationError("total_reps: différent de la somme des séries")
    out["sets"] = clean_sets

    events = body.get("events", [])
    if not isinstance(events, list) or len(events) > 300:
        raise ValidationError("events: liste de 300 éléments maximum")
    clean_events = []
    for i, e in enumerate(events):
        where = f"events[{i}]"
        _fields(e, EVENT_FIELDS, {"event_type", "ts_ms"}, where)
        if e["event_type"] not in EVENT_TYPES:
            raise ValidationError(f"{where}.event_type: inconnu")
        meta = e.get("metadata", {})
        if not isinstance(meta, dict) or len(meta) > 8:
            raise ValidationError(f"{where}.metadata: objet de 8 clés maximum")
        for k, v in meta.items():
            if not _META_KEY.match(k):
                raise ValidationError(f"{where}.metadata: clé invalide")
            if isinstance(v, str):
                if len(v) > 64:
                    raise ValidationError(f"{where}.metadata: texte trop long")
            elif v is not None and not isinstance(v, (int, float, bool)):
                raise ValidationError(f"{where}.metadata: valeurs scalaires uniquement")
        clean_events.append({
            "event_type": e["event_type"],
            "ts_ms": _int(e["ts_ms"], f"{where}.ts_ms", 0, 7200 * 1000 * 2),
            "metadata": meta,
        })
    out["events"] = clean_events
    return out


PATCH_FIELDS = {"total_reps", "variant"}


def validate_patch(body) -> dict:
    """Corps de PATCH /api/sessions/{id} : total_reps et/ou variant, rien d'autre."""
    if not isinstance(body, dict) or not body:
        raise ValidationError("corps : objet non vide attendu")
    unknown = set(body) - PATCH_FIELDS
    if unknown:
        raise ValidationError(f"champ(s) inconnu(s) {sorted(unknown)}")
    out = {}
    if "total_reps" in body:
        out["total_reps"] = _int(body["total_reps"], "total_reps", 0, 500 * 20)
    if "variant" in body:
        v = body["variant"]
        if not isinstance(v, str) or not any(v in vs for vs in VARIANTS.values()):
            raise ValidationError("variant: valeur inconnue")
        out["variant"] = v
    return out
