"""Tiny, hand-calculable edge cases for the independent audit. No model fitting."""

import unittest
from types import SimpleNamespace

import numpy as np
from metric_audit import (
    multiclass,
    operating_counts,
    ranking,
    regression,
    verify_values,
)
from pins import ContractError


class MetricAudit(unittest.TestCase):
    def test_previews_are_scoped_to_metric_checks(self):
        from tempfile import TemporaryDirectory
        from unittest.mock import patch

        from worker import dispatch

        with (
            TemporaryDirectory() as folder,
            patch("worker.checkout_for"),
            patch("operating_evidence.inspect", return_value={"checked": True}) as inspect,
        ):
            for preview in (
                {"previewCutoff": 0.0},
                {"previewRule": {"deployment": "recall_at_max_alert_rate", "max_alert_rate": 0.2}},
            ):
                request = {"root": folder, "commit": "test", **preview}
                self.assertEqual(dispatch("check-metrics", request), {"checked": True})
                self.assertEqual(inspect.call_args.args[1], request)
                for command in ("preflight", "train", "repair"):
                    with self.assertRaisesRegex(ContractError, "Unsupported worker field"):
                        dispatch(command, request)

    def test_tied_ranks(self):
        y = np.array([1, 0, 1, 0])
        scores = np.array([0.8, 0.8, 0.6, 0.1])
        # First positive beats 1.5 negatives, second beats 1. AP at the two
        # distinct recall jumps is the average of precisions 1/2 and 2/3.
        for order in [np.arange(4), np.array([1, 0, 3, 2])]:
            estimates = ranking(y[order], scores[order])
            self.assertAlmostEqual(estimates["roc_auc"], 2.5 / 4)
            self.assertAlmostEqual(estimates["average_precision"], 7 / 12)
        self.assertEqual(ranking(np.ones(3), np.ones(3)), {"roc_auc": None, "average_precision": None})

    def test_inclusive_cutoff_and_undefined(self):
        cfg = SimpleNamespace(thresholds=SimpleNamespace(beta=2, fp_cost=3, fn_cost=1))
        y = np.array([0, 1, 1, 1, 0])
        scores = np.array([0.51, 0.5, 0.6, 0.49, 0.1])
        estimates = operating_counts(y, scores, 0.5, cfg)
        self.assertEqual([estimates[k] for k in ("tp", "fp", "tn", "fn")], [2, 1, 1, 1])
        self.assertEqual(estimates["expected_cost"], 0.8)
        self.assertEqual(estimates["net_benefit"], 0.2)
        self.assertAlmostEqual(estimates["f_beta"], 2 / 3)
        self.assertEqual(estimates["f_beta"], estimates["f2"])
        empty = operating_counts(y, scores, 1, cfg)
        self.assertEqual(empty["alert_count"], 0)
        self.assertIsNone(empty["precision"])
        self.assertIsNone(empty["net_benefit"])
        self.assertIsNone(empty["mcc"])
        self.assertEqual(empty["recall"], 0.0)

    def test_multiclass_ties_and_review(self):
        y = np.array([0, 2, 1])
        p = np.array([[0.5, 0.5, 0], [0.5, 0.25, 0.25], [0.2, 0.6, 0.2]])
        values = multiclass(y, p, 0.6)
        self.assertEqual(values["accuracy"], 2 / 3)
        self.assertEqual(values["top_2_accuracy"], 2 / 3)
        self.assertEqual(values["review_count"], 2)
        self.assertEqual(values["accuracy_on_accepted"], 1)
        self.assertIsNone(multiclass(y, p, 0.8)["accuracy_on_accepted"])

    def test_regression_patient_coverage(self):
        y = np.array([0.0, 0.0, 0.0])
        values = regression(
            y,
            np.array([-1, 0, 1]),
            SimpleNamespace(mape_min_abs_target=0.1),
            np.array([[-2, -1], [0, 1], [-1, 0]]),
            np.array([3, 3, 4]),
        )
        self.assertEqual(values["interval_coverage"], 2 / 3)
        self.assertEqual(values["patient_block_interval_coverage"], 1 / 2)
        self.assertAlmostEqual(values["rmse"], np.sqrt(2 / 3))
        for key in ("mape_percent", "r2", "rmsle"):
            self.assertIsNone(values[key])

    def test_native_constrained_selection_on_ties(self):
        from healthpipe.config import Thresholds
        from operating_evidence import proposed_policy

        y = np.array([1, 0, 1, 0])
        scores = np.array([0.8, 0.8, 0.6, 0.1])

        def run(rule, **params):
            cfg = SimpleNamespace(thresholds=Thresholds(deployment=rule, exact=True, **params))
            return proposed_policy(y, scores, cfg)

        with_limit = run("recall_at_max_alert_rate", max_alert_rate=0.5)
        self.assertEqual(with_limit["cutoff"], 0.8)
        self.assertEqual(with_limit["metrics"]["alert_count"], 2)
        self.assertEqual(with_limit["metrics"]["recall"], 0.5)
        self.assertIsNone(run("recall_at_min_precision", min_precision=0.99)["metrics"])
        cost = run("min_cost", fp_cost=2, fn_cost=4)
        self.assertEqual(cost["cutoff"], 0.6)
        self.assertEqual(cost["metrics"]["expected_cost"], 0.5)
        self.assertEqual(run("precision_at_min_recall", min_recall=1)["cutoff"], 0.6)
        self.assertEqual(run("best_f_beta", beta=2)["cutoff"], 0.6)

    def test_extreme_beta_with_no_alerts(self):
        cfg = SimpleNamespace(thresholds=SimpleNamespace(beta=1e-200, fp_cost=1, fn_cost=0))
        result = operating_counts(np.array([1, 0]), np.array([0.2, 0.1]), 0.5, cfg)
        self.assertEqual(result["f_beta"], 0)

    def test_conflicting_archive_is_rejected(self):
        for o in [0, False, float("nan"), 0.1235]:
            with self.assertRaises(ContractError):
                verify_values({"recall": 0.123456789}, {"recall": o}, "test")
        with self.assertRaises(ContractError):
            verify_values({"precision": None}, {"precision": 0}, "test")
        with self.assertRaises(ContractError):
            verify_values({"tp": 1}, {}, "test")


if __name__ == "__main__":
    unittest.main()
