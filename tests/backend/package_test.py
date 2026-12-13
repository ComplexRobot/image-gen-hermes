"""Phase 1: package layout and manifests; the agent half loads cleanly."""

from __future__ import annotations

import importlib.util
import json
import sys
import unittest

from _support import REPO


class PackageTest(unittest.TestCase):

    def test_plugin_manifest_names_the_plugin(self):
        import yaml

        data = yaml.safe_load((REPO / "plugin.yaml").read_text(encoding="utf-8"))
        self.assertEqual(data["name"], "image-gen-trial-break")
        self.assertEqual(data.get("provides_tools"), [])

    def test_dashboard_manifest_points_at_plugin_api(self):
        data = json.loads((REPO / "dashboard" / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(data["name"], "image-gen")
        self.assertEqual(data["api"], "plugin_api.py")
        self.assertTrue(data["tab"]["hidden"])
        self.assertTrue((REPO / "dashboard" / "plugin_api.py").is_file())

    def test_agent_entry_registers_nothing(self):
        spec = importlib.util.spec_from_file_location(
            "hermes_plugins.image_gen", REPO / "__init__.py", submodule_search_locations=[str(REPO)])
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        try:
            spec.loader.exec_module(module)
            calls = []

            class Ctx:
                def __getattr__(self, name):
                    return lambda *a, **k: calls.append(name)

            self.assertIsNone(module.register(Ctx()))
            self.assertEqual(calls, [])
        finally:
            sys.modules.pop(spec.name, None)

    def test_plugin_api_exposes_router(self):
        from _support import load_plugin_api
        from fastapi import APIRouter

        self.assertIsInstance(load_plugin_api().router, APIRouter)


if __name__ == "__main__":
    unittest.main()
