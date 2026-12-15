"""Offline regression tests for the read-only permission checks."""
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import verify
from materialize import EXAMPLE, materialize


class PermissionChecks(unittest.TestCase):
    def setUp(self):
        verify.checks.clear()

    def test_rejects_wrong_host_before_any_request(self):
        with patch.object(verify.http, "open") as send:
            with self.assertRaisesRegex(ValueError, "endpoint"):
                verify.request("sentinel", "https://storage.googleapis.com.invalid/v1")
            send.assert_not_called()

    def test_exact_generation_and_digest(self):
        pin = "gs://test-source/approved/study.json#18446744073709551615"
        with patch("verify.request", return_value=b"{}") as request:
            verify.pinned_document("sentinel", pin, hashlib.sha256(b"{}").hexdigest())
            url = request.call_args.args[1]
            self.assertIn("generation=18446744073709551615", url)
            self.assertIn("ifGenerationMatch=18446744073709551615", url)
            with self.assertRaisesRegex(ValueError, "digest"):
                verify.pinned_document("sentinel", pin, "bad")
            with self.assertRaisesRegex(ValueError, "generation"):
                verify.pinned_document("sentinel", pin.split("#")[0], "bad")

    def test_detects_access_to_another_environment(self):
        with patch("verify.request", return_value={"permissions": ["storage.objects.get"]}):
            with self.assertRaisesRegex(ValueError, "Unexpected access"):
                verify.bucket_permissions("sentinel", "other-bucket", denied=True)
            with self.assertRaisesRegex(ValueError, "storage.objects.create"):
                verify.bucket_permissions("sentinel", "own-bucket", create=True)

    def test_no_credentials_in_http_diagnostics(self):
        def denied():
            raise HTTPError("https://example.invalid/?token=unsafe", 403, "unsafe", {}, None)
        verify.checked("policy", denied)
        self.assertEqual(verify.checks, [{"check": "policy", "status": "failed", "reason": "HTTP 403"}])

    def test_cross_project_image_pulls_need_both_service_agents(self):
        plan = {"registry": {"region": "us-central1", "project": "registry", "images": "test-only"},
                "resources": {"dev": {"project": "compute"}, "dev2": {"project": "compute"}}}
        reader = {"role": "roles/artifactregistry.reader",
                  "members": ["serviceAccount:service-101@gcp-sa-aiplatform.iam.gserviceaccount.com"]}
        custom = {"role": reader["role"], "condition": {"title": "restricted"},
                  "members": ["serviceAccount:service-101@gcp-sa-aiplatform-cc.iam.gserviceaccount.com"]}
        for include in (False, True):
            verify.checks.clear()
            if include:
                custom.pop("condition")
            with patch("verify.request", side_effect=[{"name": "projects/101"}, {"bindings": [reader, custom]}]) as send:
                verify.registry_grants("sentinel", plan)
                self.assertEqual(send.call_count, 2)
                self.assertIn("/repositories/test-only:getIamPolicy?", send.call_args.args[1])
                self.assertEqual(verify.checks[0]["status"], "verified" if include else "failed")

    def test_monitoring_channel_reads_only_status_and_rejects_disabled_or_unverified(self):
        channel = "projects/synthetic-operator/notificationChannels/101"
        with patch("verify.request", return_value={"enabled": True}) as send:
            verify.notification_channel("sentinel", channel)
            send.assert_called_once_with(
                "sentinel", "https://monitoring.googleapis.com/v3/" + channel + "?fields=enabled,verificationStatus")
            send.return_value = {"enabled": True, "verificationStatus": "UNVERIFIED"}
            with self.assertRaisesRegex(ValueError, "needs verification"):
                verify.notification_channel("sentinel", channel)
            send.return_value = {"enabled": False}
            with self.assertRaisesRegex(ValueError, "disabled"):
                verify.notification_channel("sentinel", channel)
            with self.assertRaisesRegex(ValueError, "Invalid"):
                verify.notification_channel("sentinel", channel + "?fields=labels")
            self.assertEqual(send.call_count, 3)

    def test_monitoring_detects_ambiguous_or_weakened_log_policies(self):
        expected = {
            "project": "synthetic-operator", "display": "synthetic / projection failed",
            "severity": "ERROR", "filter": "severity >= ERROR",
            "channels": ["projects/synthetic-operator/notificationChannels/101"],
        }
        policy = {
            "displayName": expected["display"], "enabled": True, "notificationChannels": expected["channels"],
            "conditions": [{"conditionMatchedLog": {"filter": expected["filter"]}}], "severity": "ERROR",
            "alertStrategy": {"autoClose": "1800s", "notificationRateLimit": {"period": "300s"}},
        }
        with patch("verify.request", return_value={"alertPolicies": [policy]}) as send:
            verify.alert_policy("sentinel", "projection", expected)
            self.assertIn("/projects/synthetic-operator/alertPolicies?", send.call_args.args[1])
            self.assertIn("pageSize=2", send.call_args.args[1])
            send.return_value = {"alertPolicies": [policy, policy]}
            with self.assertRaisesRegex(ValueError, "duplicate"):
                verify.alert_policy("sentinel", "projection", expected)
            send.return_value = {"alertPolicies": [policy]}
            policy["conditions"][0]["conditionMatchedLog"]["filter"] = "severity >= CRITICAL"
            with self.assertRaisesRegex(ValueError, "filter"):
                verify.alert_policy("sentinel", "projection", expected)
            policy["notificationChannels"] = []
            with self.assertRaisesRegex(ValueError, "channels"):
                verify.alert_policy("sentinel", "projection", expected)

    def test_missing_probe_data_is_actionable(self):
        expected = {
            "project": "synthetic-operator", "display": "synthetic / worker unavailable",
            "severity": "CRITICAL", "filter": "metric.labels.is_healthy = true",
            "channels": ["projects/synthetic-operator/notificationChannels/101"],
            "comparison": "COMPARISON_LT", "duration": "300s", "alignment": "60s", "threshold": 1,
        }
        metric = {
            "filter": expected["filter"], "comparison": "COMPARISON_LT", "thresholdValue": 1,
            "duration": "300s", "evaluationMissingData": "EVALUATION_MISSING_DATA_ACTIVE",
            "aggregations": [{
                "alignmentPeriod": "60s", "perSeriesAligner": "ALIGN_SUM", "crossSeriesReducer": "REDUCE_SUM",
            }],
        }
        policy = {
            "displayName": expected["display"], "enabled": True, "notificationChannels": expected["channels"],
            "conditions": [{"conditionThreshold": metric}], "severity": "CRITICAL",
            "alertStrategy": {"autoClose": "1800s"},
        }
        with patch("verify.request", return_value={"alertPolicies": [policy]}):
            verify.alert_policy("sentinel", "worker_health", expected)
            del metric["evaluationMissingData"]
            with self.assertRaisesRegex(ValueError, "silence"):
                verify.alert_policy("sentinel", "worker_health", expected)
            metric["thresholdValue"] = 0
            with self.assertRaisesRegex(ValueError, "threshold"):
                verify.alert_policy("sentinel", "worker_health", expected)

    def test_example_requires_fresh_pins_and_rejects_another_environments_receipt(self):
        layout = json.loads(EXAMPLE.read_text())
        images = {"commit": "a" * 40, "templates": {"simple_classification": {
            "templateUri": "gs://synthetic/approved.yaml#102", "templateSha256": "b" * 64,
        }}}
        for entry in ["nbconvert"] + [p["entryPoint"] for p in layout["pipelines"]]:
            images[entry] = f"region-docker.pkg.dev/example/fixture/{entry}@sha256:" + "1" * 64
        with TemporaryDirectory() as scratch:
            folder = Path(scratch)
            for binding in layout["bindings"]:
                dataset = next(row for row in layout["datasets"] if row["id"] == binding["dataset"])
                path = folder / (binding["route"] + ".json")
                output = json.loads(path.read_text()) if path.exists() else {"ok": True, "datasets": {}}
                output["datasets"][dataset["task"]] = dict(
                    dataset, fingerprint="1" * 64, manifestSha256="2" * 64, inputManifest="gs://synthetic/in.json#100",
                    extra="must not propagate",
                )
                path.write_text(json.dumps(output))
            result = materialize(layout, images, folder)
            self.assertEqual(result["pipelines"][0]["templateSha256"], "b" * 64)
            self.assertTrue(all("extra" not in row for row in result["datasets"]))
            self.assertTrue(all(row["fingerprint"] == "1" * 64 for row in result["datasets"]))
            (folder / "shared-dev.json").write_bytes((folder / "shared-qa.json").read_bytes())
            with self.assertRaisesRegex(ValueError, "Different environment"):
                materialize(layout, images, folder)


if __name__ == "__main__":
    unittest.main()
