"""Offline checks on synthetic Cloud Run metadata."""

import json
import unittest

from check_release import check_workload


class ReleaseInspection(unittest.TestCase):
    def setUp(self):
        self.app = {
            "project": "test-project",
            "api_account": "api",
            "worker_account": "worker",
            "image": "test@sha256:" + "a" * 64,
            "auth_secret": "policy",
            "auth_version": "5",
        }
        self.store = {"kind": "cloud", "database": "ops", "dataset": "central"}
        self.container = {
            "args": ["npm", "run", "wb:api"],
            "image": self.app["image"],
            "env": [
                {"name": "WB_MODE", "value": "cloud"},
                {"name": "WB_STORE", "value": json.dumps(self.store)},
                {"name": "WB_AUTH_FILE", "value": "/etc/workbench/auth.json"},
            ],
            "volumeMounts": [{"name": "policy", "mountPath": "/etc/workbench"}],
        }
        self.resource = {
            "generation": "7",
            "observedGeneration": "7",
            "iapEnabled": True,
            "latestCreatedRevision": "revisions/new",
            "latestReadyRevision": "revisions/new",
            "terminalCondition": {"state": "CONDITION_SUCCEEDED"},
            "trafficStatuses": [{"revision": "new", "percent": 100}],
            "template": {
                "containers": [self.container],
                "serviceAccount": "api@test-project.iam.gserviceaccount.com",
                "volumes": [
                    {
                        "name": "policy",
                        "secret": {"secret": "policy", "items": [{"path": "auth.json", "version": "5"}]},
                    }
                ],
            },
        }

    def inspect(self, role="api"):
        return check_workload(role, self.resource, self.app, self.store)

    def test_ready_requires_full_observed_allocation(self):
        self.assertTrue(self.inspect()["iap"])
        for change in [
            {"observedGeneration": "6"},
            {"latestCreatedRevision": "revisions/next"},
            {"trafficStatuses": [{"revision": "old", "percent": 1}, {"revision": "new", "percent": 99}]},
            {"trafficStatuses": [{"revision": "old", "percent": 100}]},
            {"reconciling": True},
            {"terminalCondition": {"state": "CONDITION_FAILED"}},
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                check_workload("api", self.resource | change, self.app, self.store)

    def test_require_identity_boundary_and_frozen_policy(self):
        for change in [{"iapEnabled": False}, {"invokerIamDisabled": True}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                check_workload("api", self.resource | change, self.app, self.store)
        self.app["auth_version"] = "6"
        with self.assertRaisesRegex(ValueError, "policy"):
            self.inspect()

    def test_worker_checks_role_and_actual_capacity(self):
        self.resource["instanceSplitStatuses"] = self.resource.pop("trafficStatuses")
        self.resource["scaling"] = {"manualInstanceCount": 1}
        with self.assertRaisesRegex(ValueError, "account"):
            self.inspect("worker")
        self.resource["template"]["serviceAccount"] = "worker@test-project.iam.gserviceaccount.com"
        self.container["args"][-1] = "wb:worker"
        self.assertEqual(self.inspect("worker")["instances"], 1)
        self.resource["scaling"]["manualInstanceCount"] = 0
        with self.assertRaisesRegex(ValueError, "count"):
            self.inspect("worker")

    def test_no_fallback_to_other_storage_or_build(self):
        self.container["image"] = "test:latest"
        with self.assertRaisesRegex(ValueError, "digest"):
            self.inspect()
        self.container["image"] = self.app["image"]
        self.store["dataset"] = "other"
        with self.assertRaisesRegex(ValueError, "catalog"):
            self.inspect()
        self.store["kind"] = "local"
        with self.assertRaisesRegex(ValueError, "mode"):
            self.inspect()
