import importlib.util
import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

source = Path(__file__).parents[1] / "downloads" / "ps5-profile-sync.py"
spec = importlib.util.spec_from_file_location("bridge", source)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
timestamp = "2026-12-01T00:00:00Z"


class BridgeTests(unittest.TestCase):
    def test_localized_help_errors_and_default_language(self):
        self.assertEqual(bridge.LANG_CODES, ("en", "es", "pt-BR", "zh-CN", "ru", "ar", "tr", "id", "fr", "de", "it", "fa"))
        for row in bridge.MESSAGES.values():
            self.assertEqual(len(row), len(bridge.LANG_CODES))
            self.assertTrue(all(row))
        for lang in bridge.LANG_CODES:
            output = io.StringIO()
            with redirect_stdout(output), self.assertRaises(SystemExit) as end:
                bridge.main(["--help", "--lang="+lang])
            self.assertEqual(end.exception.code, 0)
            self.assertIn(bridge.m("output_help", lang), " ".join(output.getvalue().split()))
        with tempfile.TemporaryDirectory() as tmp:
            invalid = Path(tmp)/"profile.json"
            invalid.write_text("{}", encoding="utf8")
            for lang in ("ar", "fa", "en"):
                output = io.StringIO()
                args = [] if lang == "en" else ["--lang", lang]
                with redirect_stderr(output):
                    self.assertEqual(bridge.main(["--input",str(invalid),*args]),1)
                self.assertIn(bridge.m("schema",lang),output.getvalue())

    def test_documented_console_contract_and_data_minimization(self):
        trophy = {"id": 0, "name": "起点", "description": "开始冒险", "hidden": False,
                  "grade": "silver", "earned": True, "earnedAt": None, "iconUrl": "/private/image"}
        user = {"id": "never-sent", "name": "小明"}
        game = {"titleId": "CUSA12345", "name": "测试", "playtimeSeconds": 2600, "lastPlayedAt": timestamp,
                "trophySetId": "NPWR12345_00", "hidden": False}
        payloads = {"health": {"ok": True, "source": "console", "capturedAt": timestamp}, "profile": {"user": user},
                    "games": [game, dict(game, hidden=True)], "trophy-sets/NPWR12345_00": {"id": "NPWR12345_00", "earned": 1, "total": 1},
                    "trophy-sets/NPWR12345_00/trophies": [trophy]}
        with patch.object(bridge, "get_json", side_effect=lambda base, path: payloads[path]):
            doc, local_id = bridge.fetch_profile("http://192.168.1.50:7777")
            self.assertEqual(local_id, user["id"])
            self.assertEqual(doc["games"][0]["platform"], "ps4")
            self.assertEqual(doc["games"][0]["npwr"], game["trophySetId"])
            self.assertEqual(doc["games"][0]["trophies"]["list"][0]["detail"], "开始冒险")
            self.assertNotIn("never-sent", json.dumps(doc))
            self.assertNotIn("iconUrl", json.dumps(doc))
            self.assertEqual(bridge.validate(doc), doc)
            payloads["trophy-sets/NPWR12345_00"]["total"] = 2
            with self.assertRaises(ValueError):
                bridge.fetch_profile("http://192.168.1.50:7777")

    def test_first_party_pairing_and_upload(self):
        self.assertEqual(bridge.SERVER, "https://ps.metrolabs.mobi")
        doc = {"schema": bridge.SCHEMA, "capturedAt": timestamp, "games": [], "rawFiles": "not-uploaded"}
        replies = [(200, {"userCode": "ABCDEFGH", "deviceCode": "secret", "interval": 2, "expiresIn": 600}),
                   (202, {"error": "pending"}), (200, {"token": "bound"}), (200, {"ok": True})]
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "profile.json"
            p.write_text(json.dumps(doc), encoding="utf8")
            with patch.object(bridge, "post", side_effect=replies) as post, patch("builtins.input", return_value="YES"), patch.object(bridge.time, "sleep"):
                self.assertEqual(bridge.main(["--input", str(p), "--sync"]), 0)
                self.assertEqual([c.args[0] for c in post.call_args_list], ["start", "poll", "poll", "sync"])
                self.assertNotIn("rawFiles", post.call_args_list[-1].args[1])
                self.assertEqual(post.call_args_list[-1].args[2], "bound")

    def test_explicit_source_and_strict_flags(self):
        for url in ("http://example.com", "http://127.0.0.1/debug", "http://guest@127.0.0.1"):
            with self.assertRaises(ValueError):
                bridge.lan_base(url)
        with self.assertRaises(ValueError):
            bridge.award({"id": 0, "grade": "bronze", "earned": "false"})
        self.assertIsNone(bridge.NoRedirect().redirect_request(None, None, 302, "", {}, "https://elsewhere.example"))


if __name__ == "__main__":
    unittest.main()
