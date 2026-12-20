"""python -m unittest discover -s tests -p 'test_*.py' -v"""
import unittest

from app import calories


class CaloriesTest(unittest.TestCase):
    def test_coefficients(self):
        self.assertEqual(calories.COEFFICIENTS, {
            ("pushup", "classic"): 0.45, ("pushup", "knee"): 0.28,
            ("dips", "legs_straight"): 0.55, ("dips", "knees_bent"): 0.40,
        })
        self.assertEqual(calories.DEFAULT_WEIGHT_KG, 70.0)

    def test_reference_weight(self):
        self.assertEqual(calories.estimate_kcal("pushup", "classic", 30, 70), 13.5)
        self.assertEqual(calories.estimate_kcal("pushup", "knee", 10, 70), 2.8)
        self.assertEqual(calories.estimate_kcal("dips", "legs_straight", 10, 70), 5.5)
        self.assertEqual(calories.estimate_kcal("dips", "knees_bent", 10, 70), 4.0)

    def test_weight_scaling(self):
        # 36 × 0.45 × 78.4 / 70 = 18.144 → 18.1
        self.assertEqual(calories.estimate_kcal("pushup", "classic", 36, 78.4), 18.1)
        self.assertEqual(calories.estimate_kcal("pushup", "classic", 30, 140), 27.0)
        self.assertEqual(calories.estimate_kcal("dips", "knees_bent", 20, 35), 4.0)

    def test_rounding_half_up(self):
        # 1 × 0.45 × 77 / 70 = 0.495 → 0.5 (demi vers le haut, comme le client)
        self.assertEqual(calories.estimate_kcal("pushup", "classic", 1, 77), 0.5)
        self.assertEqual(calories.estimate_kcal("pushup", "classic", 0, 78.4), 0.0)

    def test_negative_reps_is_zero(self):
        self.assertEqual(calories.estimate_kcal("dips", "legs_straight", -5, 80), 0.0)

    def test_invalid_pair_raises(self):
        for ex, v in [("pushup", "knees_bent"), ("dips", "classic"), ("squat", "classic")]:
            with self.assertRaises(ValueError):
                calories.estimate_kcal(ex, v, 10, 70)
            with self.assertRaises(ValueError):
                calories.validate_variant(ex, v)
        self.assertEqual(calories.validate_variant("dips", "knees_bent"), "knees_bent")

    def test_validate_weight(self):
        self.assertEqual(calories.validate_weight(78.44), 78.4)
        self.assertEqual(calories.validate_weight(30), 30.0)
        self.assertEqual(calories.validate_weight(200), 200.0)
        for bad in (29.9, 200.1, float("nan"), True, "80", None):
            with self.assertRaises(ValueError):
                calories.validate_weight(bad)


if __name__ == "__main__":
    unittest.main()
