"""SQLite — fichier unique /data/vision.db, créé au démarrage. Aucune autre base n'est touchée.

Migration v2 idempotente : colonnes ajoutées seulement si absentes (PRAGMA table_info),
tables créées avec IF NOT EXISTS, aucun DROP, aucune ligne supprimée.
"""
import json
import os
import sqlite3
import threading
from datetime import datetime, timezone

from . import calories, config

SCHEMA = """
CREATE TABLE IF NOT EXISTS vision_sessions(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  exercise_type TEXT NOT NULL DEFAULT 'pushup',
  target_sets INT, target_reps INT,
  started_at TEXT, completed_at TEXT,
  status TEXT, total_reps INT, total_duration_s REAL,
  sync_status TEXT DEFAULT 'synced', created_at TEXT
);
CREATE TABLE IF NOT EXISTS vision_sets(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL, set_number INT NOT NULL,
  target_reps INT, completed_reps INT,
  duration_s REAL, rest_duration_s REAL,
  manual_corrections INT DEFAULT 0,
  UNIQUE(session_id, set_number)
);
CREATE TABLE IF NOT EXISTS vision_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  event_type TEXT, ts_ms INT, metadata_json TEXT
);
CREATE TABLE IF NOT EXISTS vision_audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL, session_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON vision_sessions(user_id, completed_at);
CREATE INDEX IF NOT EXISTS idx_events_session ON vision_events(session_id);
"""

# Colonnes v2 de vision_sessions : (nom, déclaration). Ajoutées seulement si absentes.
V2_COLUMNS = (
    ("variant", "TEXT NOT NULL DEFAULT 'classic'"),
    ("body_weight_kg", "REAL"),
    ("kcal", "REAL"),
)

SESSION_COLS = """id, exercise_type, variant, target_sets, target_reps, started_at, completed_at, status,
                  total_reps, total_duration_s, body_weight_kg, kcal, sync_status, created_at"""
SET_COLS = "set_number, target_reps, completed_reps, duration_s, rest_duration_s, manual_corrections"

_lock = threading.Lock()


def _path() -> str:
    return config.DB_PATH


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(_path(), timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}


def migrate(conn: sqlite3.Connection) -> list[str]:
    """Applique la migration v2. Idempotent. Retourne la liste des changements effectués."""
    done = []
    existing = _columns(conn, "vision_sessions")
    for name, decl in V2_COLUMNS:
        if name not in existing:
            conn.execute(f"ALTER TABLE vision_sessions ADD COLUMN {name} {decl}")
            done.append(f"+vision_sessions.{name}")
    # Séances v1 (pompes classiques) : poids par défaut et kcal estimées, uniquement si absentes.
    rows = conn.execute(
        "SELECT id, exercise_type, variant, total_reps, body_weight_kg FROM vision_sessions WHERE kcal IS NULL"
    ).fetchall()
    for r in rows:
        exercise = r["exercise_type"] if r["exercise_type"] in calories.VARIANTS else None
        if exercise is None:
            continue
        variant = r["variant"] if r["variant"] in calories.VARIANTS[exercise] else calories.DEFAULT_VARIANT[exercise]
        weight = r["body_weight_kg"] or calories.DEFAULT_WEIGHT_KG
        kcal = calories.estimate_kcal(exercise, variant, r["total_reps"] or 0, weight)
        conn.execute("UPDATE vision_sessions SET variant=?, body_weight_kg=?, kcal=? WHERE id=? AND kcal IS NULL",
                     (variant, weight, kcal, r["id"]))
    if rows:
        done.append(f"kcal estimées pour {len(rows)} séance(s) existante(s)")
    return done


def init() -> list[str]:
    directory = os.path.dirname(_path())
    if directory:
        os.makedirs(directory, exist_ok=True)
    with _lock:
        conn = connect()
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
            conn.execute("BEGIN IMMEDIATE")
            try:
                changes = migrate(conn)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            return changes
        finally:
            conn.close()


def ping() -> bool:
    try:
        conn = connect()
        try:
            conn.execute("SELECT 1 FROM vision_sessions LIMIT 1")
        finally:
            conn.close()
        return True
    except sqlite3.Error:
        return False


class Conflict(Exception):
    """Le même id existe déjà pour un autre utilisateur."""


def _audit(conn: sqlite3.Connection, uid: str, sid: str, action: str, payload: dict) -> None:
    conn.execute(
        "INSERT INTO vision_audit(user_id, session_id, action, payload_json, at) VALUES(?,?,?,?,?)",
        (uid, sid, action, json.dumps(payload, separators=(",", ":"), ensure_ascii=False), _now()),
    )


def _sets(conn: sqlite3.Connection, sid: str) -> list[dict]:
    rows = conn.execute(f"SELECT {SET_COLS} FROM vision_sets WHERE session_id=? ORDER BY set_number", (sid,))
    return [dict(x) for x in rows]


def save_session(uid: str, s: dict, sync_status: str = "synced") -> tuple[str, bool, dict]:
    """Insertion idempotente. Retourne (id, created, ligne stockée {variant, kcal, sync_status})."""
    with _lock:
        conn = connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            cur = conn.execute(
                """INSERT INTO vision_sessions(id, user_id, exercise_type, variant, target_sets, target_reps,
                       started_at, completed_at, status, total_reps, total_duration_s,
                       body_weight_kg, kcal, sync_status, created_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(id) DO NOTHING""",
                (s["id"], uid, s["exercise_type"], s["variant"], s["target_sets"], s["target_reps"],
                 s["started_at"], s["completed_at"], s["status"], s["total_reps"], s["total_duration_s"],
                 s["body_weight_kg"], s["kcal"], sync_status, _now()),
            )
            created = cur.rowcount == 1
            if not created:
                row = conn.execute("SELECT user_id, variant, kcal, sync_status FROM vision_sessions WHERE id=?",
                                   (s["id"],)).fetchone()
                conn.execute("ROLLBACK")
                if row is None or row["user_id"] != uid:
                    raise Conflict()
                return s["id"], False, {"variant": row["variant"], "kcal": row["kcal"], "sync_status": row["sync_status"]}
            for st in s["sets"]:
                conn.execute(
                    f"""INSERT INTO vision_sets(session_id, {SET_COLS}) VALUES(?,?,?,?,?,?,?)
                       ON CONFLICT(session_id, set_number) DO NOTHING""",
                    (s["id"], st["set_number"], st["target_reps"], st["completed_reps"],
                     st["duration_s"], st["rest_duration_s"], st["manual_corrections"]),
                )
            for ev in s["events"]:
                conn.execute(
                    "INSERT INTO vision_events(session_id, event_type, ts_ms, metadata_json) VALUES(?,?,?,?)",
                    (s["id"], ev["event_type"], ev["ts_ms"], json.dumps(ev["metadata"], separators=(",", ":"))),
                )
            conn.execute("COMMIT")
            return s["id"], True, {"variant": s["variant"], "kcal": s["kcal"], "sync_status": sync_status}
        except Exception:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()


def set_sync_status(uid: str, sid: str, status: str) -> None:
    with _lock:
        conn = connect()
        try:
            conn.execute("UPDATE vision_sessions SET sync_status=? WHERE id=? AND user_id=?", (status, sid, uid))
        finally:
            conn.close()


def list_sessions(uid: str, limit: int = 20, from_: str | None = None, to: str | None = None,
                  exercise: str | None = None) -> list[dict]:
    """Séances de l'utilisateur. from_/to : instants UTC normalisés (« YYYY-MM-DD HH:MM:SS.fff »),
    comparés via julianday() pour tolérer les formats ISO mixtes stockés (Z, +00:00, millisecondes)."""
    where, args = ["user_id=?"], [uid]
    if from_:
        where.append("julianday(completed_at) >= julianday(?)")
        args.append(from_)
    if to:
        where.append("julianday(completed_at) < julianday(?)")
        args.append(to)
    if exercise:
        where.append("exercise_type=?")
        args.append(exercise)
    args.append(limit)
    conn = connect()
    try:
        rows = conn.execute(
            f"""SELECT {SESSION_COLS} FROM vision_sessions WHERE {' AND '.join(where)}
                ORDER BY julianday(completed_at) DESC, created_at DESC LIMIT ?""",
            args,
        ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["sets"] = _sets(conn, r["id"])
            out.append(d)
        return out
    finally:
        conn.close()


def _redistribute(sets: list[dict], target_total: int) -> None:
    """Répartit l'écart en partant de la dernière série (bornes 0–500 par série, report en amont)."""
    diff = target_total - sum(s["completed_reps"] for s in sets)
    for st in reversed(sets):
        if diff == 0:
            break
        cur = st["completed_reps"]
        new = min(500, cur + diff) if diff > 0 else max(0, cur + diff)
        diff -= new - cur
        st["completed_reps"] = new
    if diff != 0:
        raise ValueError(f"total_reps impossible à répartir sur {len(sets)} série(s) (0–500 par série)")


def update_session_reps(uid: str, sid: str, total_reps: int | None = None,
                        variant: str | None = None) -> dict | None:
    """Corrige le total et/ou la variante. None si la séance est inconnue ou d'un autre utilisateur.
    Lève ValueError si la variante est incohérente avec l'exercice ou le total irréalisable."""
    with _lock:
        conn = connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(f"SELECT {SESSION_COLS} FROM vision_sessions WHERE id=? AND user_id=?",
                               (sid, uid)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                return None
            exercise = row["exercise_type"]
            new_variant = calories.validate_variant(exercise, variant if variant is not None else row["variant"])
            sets = _sets(conn, sid)
            before = {"total_reps": row["total_reps"], "variant": row["variant"], "kcal": row["kcal"],
                      "sets": [s["completed_reps"] for s in sets]}
            if total_reps is not None:
                if not sets:
                    raise ValueError("séance sans série : total non modifiable")
                _redistribute(sets, total_reps)
                for st in sets:
                    conn.execute("UPDATE vision_sets SET completed_reps=? WHERE session_id=? AND set_number=?",
                                 (st["completed_reps"], sid, st["set_number"]))
            new_total = sum(s["completed_reps"] for s in sets) if sets else (row["total_reps"] or 0)
            weight = row["body_weight_kg"] or calories.DEFAULT_WEIGHT_KG
            kcal = calories.estimate_kcal(exercise, new_variant, new_total, weight)
            conn.execute("UPDATE vision_sessions SET total_reps=?, variant=?, kcal=?, body_weight_kg=? WHERE id=?",
                         (new_total, new_variant, kcal, weight, sid))
            after = {"total_reps": new_total, "variant": new_variant, "kcal": kcal,
                     "sets": [s["completed_reps"] for s in sets]}
            _audit(conn, uid, sid, "update", {"before": before, "after": after, "sync_status": row["sync_status"]})
            conn.execute("COMMIT")
            return {"id": sid, "total_reps": new_total, "kcal": kcal, "variant": new_variant,
                    "sync_status": row["sync_status"], "sets": sets}
        except Exception:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()


def delete_session(uid: str, sid: str) -> str | bool:
    """Supprime séance + séries + événements (transaction) et journalise. False si inconnue/autre utilisateur.
    Retourne le sync_status de la séance supprimée."""
    with _lock:
        conn = connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(f"SELECT {SESSION_COLS} FROM vision_sessions WHERE id=? AND user_id=?",
                               (sid, uid)).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                return False
            snapshot = {k: row[k] for k in row.keys()}
            snapshot["sets"] = [s["completed_reps"] for s in _sets(conn, sid)]
            conn.execute("DELETE FROM vision_events WHERE session_id=?", (sid,))
            conn.execute("DELETE FROM vision_sets WHERE session_id=?", (sid,))
            conn.execute("DELETE FROM vision_sessions WHERE id=? AND user_id=?", (sid, uid))
            _audit(conn, uid, sid, "delete", snapshot)
            conn.execute("COMMIT")
            return row["sync_status"] or "synced"
        except Exception:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()
