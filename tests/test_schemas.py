import copy
import unittest
import uuid

from app.schemas import ValidationError, validate_patch, validate_session

V1 = {  # payload v1 exact (séance restée en file dans cv_queue)
    "id": "", "exercise_type": "pushup", "target_sets": 2, "target_reps": 10,
    "started_at": "2026-10-22T06:00:00Z", "completed_at": "2026-10-22T06:05:00Z", "status": "completed",
    "total_reps": 18, "total_duration_s": 300.5,
    "sets": [{"set_number": 1, "target_reps": 10, "completed_reps": 10, "duration_s": 40, "rest_duration_s": 60, "manual_corrections": 1},
             {"set_number": 2, "target_reps": 10, "completed_reps": 8, "duration_s": 35, "rest_duration_s": 0, "manual_corrections": 0}],
    "events": [{"event_type": "set_end", "ts_ms": 40000, "metadata": {"set": 1}}],
}


def body(**kw):
    b = copy.deepcopy(V1)
    b["id"] = str(uuid.uuid4())
    b.update(kw)
    return b


class SchemasTest(unittest.TestCase):
    def test_v1_payload_gets_defaults(self):
        s = validate_session(body())
        self.assertEqual(s["variant"], "classic")
        self.assertEqual(s["body_weight_kg"], 70.0)

    def test_v1_payload_without_exercise_type(self):
        b = body(); del b["exercise_type"]
        s = validate_session(b)
        self.assertEqual((s["exercise_type"], s["variant"]), ("pushup", "classic"))

    def test_dips_default_variant(self):
        s = validate_session(body(exercise_type="dips"))
        self.assertEqual(s["variant"], "legs_straight")

    def test_valid_v2_payload(self):
        s = validate_session(body(exercise_type="dips", variant="knees_bent", body_weight_kg=81.25))
        self.assertEqual((s["variant"], s["body_weight_kg"]), ("knees_bent", 81.3))
        self.assertNotIn("kcal", s)

    def test_inconsistent_variant_rejected(self):
        for ex, v in [("pushup", "legs_straight"), ("dips", "knee"), ("pushup", "turbo"), ("pushup", 1)]:
            with self.assertRaises(ValidationError, msg=f"{ex}/{v}"):
                validate_session(body(exercise_type=ex, variant=v))

    def test_client_kcal_rejected(self):
        with self.assertRaises(ValidationError) as ctx:
            validate_session(body(kcal=12.3))
        self.assertIn("kcal", str(ctx.exception))

    def test_total_mismatch_rejected(self):
        with self.assertRaises(ValidationError):
            validate_session(body(total_reps=19))

    def test_weight_bounds(self):
        for w in (29, 201, "78", True):
            with self.assertRaises(ValidationError):
                validate_session(body(body_weight_kg=w))
        self.assertEqual(validate_session(body(body_weight_kg=None))["body_weight_kg"], 70.0)

    def test_unknown_exercise_and_new_event(self):
        with self.assertRaises(ValidationError):
            validate_session(body(exercise_type="squat"))
        b = body(); b["events"].append({"event_type": "variant_change", "ts_ms": 1, "metadata": {"variant": "knee"}})
        validate_session(b)

    def test_patch(self):
        self.assertEqual(validate_patch({"total_reps": 12}), {"total_reps": 12})
        self.assertEqual(validate_patch({"variant": "knee", "total_reps": 0}), {"variant": "knee", "total_reps": 0})
        for bad in ({}, [], {"kcal": 3}, {"total_reps": -1}, {"total_reps": "3"}, {"variant": "turbo"},
                    {"total_reps": 3, "sets": []}):
            with self.assertRaises(ValidationError, msg=str(bad)):
                validate_patch(bad)


if __name__ == "__main__":
    unittest.main()
