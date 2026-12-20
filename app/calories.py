"""Estimation des calories — module pur, sans dépendance.

kcal = arrondi(reps × coef(exercice, variante) × poids_kg / 70, 1 décimale)

Coefficients en kcal par répétition pour un corps de 70 kg, ancrés sur le Compendium of
Physical Activities (callisthénie vigoureuse ≈ 8 MET ≈ 9,8 kcal/min à 70 kg pour ~24 rép/min,
soit ≈ 0,41 kcal/rép). C'est une estimation indicative (±25 %), jamais une mesure.
"""
import math

REFERENCE_WEIGHT_KG = 70.0
DEFAULT_WEIGHT_KG = 70.0
MIN_WEIGHT_KG = 30.0
MAX_WEIGHT_KG = 200.0

COEFFICIENTS: dict[tuple[str, str], float] = {
    ("pushup", "classic"): 0.45,
    ("pushup", "knee"): 0.28,
    ("dips", "legs_straight"): 0.55,
    ("dips", "knees_bent"): 0.40,
}

VARIANTS: dict[str, tuple[str, ...]] = {
    "pushup": ("classic", "knee"),
    "dips": ("legs_straight", "knees_bent"),
}

DEFAULT_VARIANT: dict[str, str] = {
    "pushup": "classic",
    "dips": "legs_straight",
}


def _round1(x: float) -> float:
    """Arrondi au dixième, demi vers le haut (identique à Math.round(x*10)/10 côté client)."""
    return math.floor(x * 10 + 0.5) / 10


def validate_variant(exercise: str, variant: str) -> str:
    if (exercise, variant) not in COEFFICIENTS:
        raise ValueError(f"variante « {variant} » invalide pour l'exercice « {exercise} »")
    return variant


def validate_weight(kg) -> float:
    if isinstance(kg, bool) or not isinstance(kg, (int, float)):
        raise ValueError("poids : nombre attendu")
    kg = float(kg)
    if kg != kg or not MIN_WEIGHT_KG <= kg <= MAX_WEIGHT_KG:
        raise ValueError(f"poids hors bornes [{MIN_WEIGHT_KG:g}, {MAX_WEIGHT_KG:g}] kg")
    return _round1(kg)


def estimate_kcal(exercise: str, variant: str, reps: int, weight_kg: float) -> float:
    try:
        coef = COEFFICIENTS[(exercise, variant)]
    except KeyError as exc:
        raise ValueError(f"couple exercice/variante inconnu : {exercise}/{variant}") from exc
    weight = validate_weight(weight_kg)
    reps = max(0, int(reps))
    return _round1(reps * coef * weight / REFERENCE_WEIGHT_KG)
