import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
SCHEMA = "openwiz.customer-loop.v1"
CONTEXT_SCHEMA = "openwiz.context-engine.v1"
SECRET_LINE = 'Export broken; password = "' + "synthetic-secret" + '"'

X_VERIFIED_HTML = f"""<!doctype html>
<html><body data-source="x" data-chat-type="direct" data-conversation="x-dm-1" data-handle="synthetic_bo">
  <article data-message-id="xm-1" data-author="Synthetic Bo" data-time="2031-01-04T05:00:00Z" data-from-me="false">
    <p>Old message already read</p>
  </article>
  <article data-message-id="xm-2" data-author="Synthetic Bo" data-time="2031-01-04T05:06:07Z" data-from-me="false">
    <p>{SECRET_LINE}</p>
    <span data-attachment-id="x-att-1"></span>
  </article>
  <article data-message-id="xm-self" data-author="Synthetic Owner" data-time="2031-01-04T05:07:00Z" data-from-me="true">
    <p>Owner outgoing note</p>
  </article>
  <article data-message-id="xm-3" data-author="Synthetic Bo" data-time="2031-01-04T05:08:09Z" data-from-me="false">
    <p>Second synthetic report</p>
  </article>
</body></html>
"""

LI_VERIFIED_HTML = """<!doctype html>
<html><body data-source="linkedin" data-chat-type="direct" data-conversation="li-dm-1" data-handle="synthetic-ada">
  <article data-message-id="lm-1" data-author="Synthetic Ada" data-time="2031-01-04T06:00:00Z" data-from-me="false">
    <p>Older LinkedIn note</p>
  </article>
  <article data-message-id="lm-2" data-author="Synthetic Ada" data-time="2031-01-04T06:10:00Z" data-from-me="false">
    <p>Settings save fails offline</p>
    <span data-attachment-id="li-att-1"></span>
  </article>
</body></html>
"""

OTHER_VERIFIED_HTML = """<!doctype html>
<html><body data-source="x" data-chat-type="direct" data-conversation="x-dm-2" data-handle="synthetic_cy">
  <article data-message-id="xm-cy-1" data-author="Synthetic Cy" data-time="2031-01-04T07:00:00Z" data-from-me="false">
    <p>Synthetic second customer report</p>
  </article>
</body></html>
"""

UNVERIFIED_HTML = """<!doctype html>
<html><body data-source="x" data-chat-type="direct" data-conversation="x-dm-stranger" data-handle="synthetic_stranger">
  <article data-message-id="xm-s1" data-author="Synthetic Stranger" data-time="2031-01-04T07:05:00Z" data-from-me="false">
    <p>Must never be opened</p>
  </article>
</body></html>
"""

GROUP_HTML = """<!doctype html>
<html><body data-source="x" data-chat-type="group" data-conversation="x-grp-1" data-handle="synthetic_bo">
  <article data-message-id="xm-g1" data-author="Synthetic Bo" data-time="2031-01-04T07:06:00Z" data-from-me="false">
    <p>Group chat message</p>
  </article>
</body></html>
"""

PIN_HTML = """<!doctype html>
<html><body data-source="x" data-prompt="pin">
  <form><input type="password" name="pin" autocomplete="off"></form>
</body></html>
"""

SIGNIN_HTML = """<!doctype html>
<html><body data-source="linkedin" data-prompt="signin">
  <form><input type="password" name="session_password"></form>
</body></html>
"""


def digest(conversation):
    return hashlib.sha256(conversation.encode("utf-8")).hexdigest()


def make_fake_harness(bin_dir, name, response_path, log_path, *, exit_code=0, sleep_sec=0.0):
    script = bin_dir / name
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, pathlib, sys, time\n"
        f"if {sleep_sec!r} > 0:\n"
        f"    time.sleep({sleep_sec!r})\n"
        "raw = sys.stdin.read()\n"
        f"pathlib.Path({str(log_path)!r}).write_text(raw, encoding='utf-8')\n"
        f"data = pathlib.Path({str(response_path)!r}).read_text(encoding='utf-8')\n"
        "sys.stdout.write(data)\n"
        f"sys.exit({exit_code!r})\n",
        encoding="utf-8",
    )
    script.chmod(stat.S_IRWXU)
    return script


class BrowserReaderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.pages = self.root / "pages"
        self.pages.mkdir()
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.work_dir = self.root / "work"
        self.work_dir.mkdir()
        self.resp_file = self.root / "harness-response.json"
        self.log_file = self.root / "harness-request.json"
        (self.pages / "x_bo.html").write_text(X_VERIFIED_HTML, encoding="utf-8")
        (self.pages / "x_cy.html").write_text(OTHER_VERIFIED_HTML, encoding="utf-8")
        (self.pages / "x_stranger.html").write_text(UNVERIFIED_HTML, encoding="utf-8")
        (self.pages / "x_group.html").write_text(GROUP_HTML, encoding="utf-8")
        (self.pages / "x_pin.html").write_text(PIN_HTML, encoding="utf-8")
        (self.pages / "li_ada.html").write_text(LI_VERIFIED_HTML, encoding="utf-8")
        (self.pages / "li_signin.html").write_text(SIGNIN_HTML, encoding="utf-8")

    def req(self, source, verified, positions):
        return {
            "schema": SCHEMA,
            "kind": "connector-request",
            "connector": source,
            "verified": verified,
            "positions": positions,
        }

    def run_cli(self, args, payload, *, harness_name="claude", response=None,
                harness_exit=0, sleep_sec=0.0, install_harness=True, extra_env=None):
        if response is not None:
            self.resp_file.write_text(json.dumps(response), encoding="utf-8")
        if install_harness:
            make_fake_harness(
                self.bin_dir, harness_name, self.resp_file, self.log_file,
                exit_code=harness_exit, sleep_sec=sleep_sec,
            )
        env = {"PATH": str(self.bin_dir) + os.pathsep + os.environ.get("PATH", ""), "HOME": str(self.work_dir)}
        if extra_env:
            env.update(extra_env)
        before = sorted(p.relative_to(self.work_dir) for p in self.work_dir.rglob("*"))
        proc = subprocess.run(
            [str(HERE / "read"), *args],
            input=payload if isinstance(payload, str) else json.dumps(payload),
            text=True,
            capture_output=True,
            cwd=self.work_dir,
            env=env,
            check=False,
        )
        after = sorted(p.relative_to(self.work_dir) for p in self.work_dir.rglob("*"))
        self.assertEqual(after, before, "connector must never write message text or files to disk")
        lines = [json.loads(line) for line in proc.stdout.splitlines()] if proc.stdout.strip() else []
        return proc.returncode, lines, proc.stderr

    def test_x_and_linkedin_synthetic_pages_emit_verified_redacted_transcripts_only(self):
        x_digest = digest("x-dm-1")
        unrelated = {"conversation": "b" * 64, "last_message": "keep-me"}
        x_req = self.req(
            "x",
            [{"source": "x", "handle": "synthetic_bo"}],
            [{"conversation": x_digest, "last_message": "xm-1"}, unrelated],
        )
        x_resp = {
            "status": "ok",
            "actions": [{"kind": "inspect_open_tab", "conversation": "x-dm-1", "handle": "synthetic_bo"}],
            "conversations": [{
                "conversation": "x-dm-1",
                "handle": "synthetic_bo",
                "already_open": True,
                "is_direct": True,
                "html": (self.pages / "x_bo.html").read_text(encoding="utf-8"),
            }],
        }
        code, lines, err = self.run_cli(["x"], x_req, response=x_resp)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(lines[:-1], [
            {
                "schema": CONTEXT_SCHEMA,
                "kind": "transcript",
                "source": "x",
                "conversation": "x-dm-1",
                "message_id": "xm-2",
                "author": "Synthetic Bo",
                "time": "2031-01-04T05:06:07Z",
                "text": 'Export broken; password = "[redacted:password]"',
                "attachments": [{"id": "x-att-1"}],
            },
            {
                "schema": CONTEXT_SCHEMA,
                "kind": "transcript",
                "source": "x",
                "conversation": "x-dm-1",
                "message_id": "xm-3",
                "author": "Synthetic Bo",
                "time": "2031-01-04T05:08:09Z",
                "text": "Second synthetic report",
                "attachments": [],
            },
        ])
        new_pos = [{"conversation": x_digest, "last_message": "xm-3"}, unrelated]
        self.assertEqual(lines[-1], {
            "schema": SCHEMA,
            "kind": "connector-run",
            "connector": "x",
            "outcome": "read",
            "records": 2,
            "positions": new_pos,
        })
        sent = json.loads(self.log_file.read_text(encoding="utf-8"))
        self.assertEqual(sent["mode"], "passive-open-tabs-only")
        self.assertTrue(sent["read_only"])
        self.assertFalse(sent["open_unread_tabs"])
        self.assertEqual(sent["verified_handles"], ["synthetic_bo"])
        x_req["positions"] = new_pos
        code2, lines2, err2 = self.run_cli(["x"], x_req, response=x_resp)
        self.assertEqual((code2, err2, lines2), (0, "", [{
            "schema": SCHEMA, "kind": "connector-run", "connector": "x",
            "outcome": "read", "records": 0, "positions": new_pos,
        }]))

        li_digest = digest("li-dm-1")
        li_req = self.req(
            "linkedin",
            [{"source": "linkedin", "handle": "synthetic-ada"}],
            [{"conversation": li_digest, "last_message": "lm-1"}],
        )
        li_resp = {
            "status": "ok",
            "actions": [{"kind": "inspect_open_tab", "conversation": "li-dm-1", "handle": "synthetic-ada"}],
            "conversations": [{
                "conversation": "li-dm-1",
                "handle": "synthetic-ada",
                "already_open": True,
                "is_direct": True,
                "html": (self.pages / "li_ada.html").read_text(encoding="utf-8"),
            }],
        }
        code, lines, err = self.run_cli(["--harness", "codex", "linkedin"], li_req, harness_name="codex", response=li_resp)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0]["source"], "linkedin")
        self.assertEqual(lines[0]["message_id"], "lm-2")
        self.assertEqual(lines[0]["attachments"], [{"id": "li-att-1"}])
        self.assertEqual(lines[1]["positions"], [{"conversation": li_digest, "last_message": "lm-2"}])

    def test_mutating_actions_fail_closed_and_preserve_positions(self):
        x_digest = digest("x-dm-1")
        req = self.req(
            "x",
            [{"source": "x", "handle": "synthetic_bo"}],
            [{"conversation": x_digest, "last_message": "xm-1"}],
        )
        for bad_action in ("send", "post", "reply", "react", "follow", "click", "type", "submit", "open_unread", "archive"):
            with self.subTest(action=bad_action):
                resp = {
                    "status": "ok",
                    "actions": [
                        {"kind": "inspect_open_tab", "conversation": "x-dm-1", "handle": "synthetic_bo"},
                        {"kind": bad_action, "conversation": "x-dm-1", "handle": "synthetic_bo"},
                    ],
                    "conversations": [{
                        "conversation": "x-dm-1",
                        "handle": "synthetic_bo",
                        "already_open": True,
                        "is_direct": True,
                        "html": (self.pages / "x_bo.html").read_text(encoding="utf-8"),
                    }],
                }
                code, lines, err = self.run_cli(["x"], req, response=resp)
                self.assertEqual(code, 1)
                self.assertEqual(lines, [{
                    "schema": SCHEMA, "kind": "connector-run", "connector": "x",
                    "outcome": "waiting-for-owner", "records": 0, "positions": req["positions"],
                }])
                self.assertNotIn("Export broken", err)

    def test_unopened_unverified_or_group_conversation_fails_closed(self):
        req = self.req(
            "x",
            [{"source": "x", "handle": "synthetic_bo"}],
            [{"conversation": digest("x-dm-1"), "last_message": "xm-1"}],
        )
        cases = [
            ("auto-open unread violates passive ruling", {
                "status": "ok",
                "actions": [{"kind": "inspect_open_tab", "conversation": "x-dm-1", "handle": "synthetic_bo"}],
                "conversations": [{
                    "conversation": "x-dm-1", "handle": "synthetic_bo", "already_open": False, "is_direct": True,
                    "html": (self.pages / "x_bo.html").read_text(encoding="utf-8"),
                }],
            }),
            ("unverified conversation opened", {
                "status": "ok",
                "actions": [{"kind": "inspect_open_tab", "conversation": "x-dm-stranger", "handle": "synthetic_stranger"}],
                "conversations": [{
                    "conversation": "x-dm-stranger", "handle": "synthetic_stranger", "already_open": True, "is_direct": True,
                    "html": (self.pages / "x_stranger.html").read_text(encoding="utf-8"),
                }],
            }),
            ("group conversation rejected", {
                "status": "ok",
                "actions": [{"kind": "inspect_open_tab", "conversation": "x-grp-1", "handle": "synthetic_bo"}],
                "conversations": [{
                    "conversation": "x-grp-1", "handle": "synthetic_bo", "already_open": True, "is_direct": True,
                    "html": (self.pages / "x_group.html").read_text(encoding="utf-8"),
                }],
            }),
            ("missing inspect_open_tab action fails closed", {
                "status": "ok",
                "actions": [],
                "conversations": [{
                    "conversation": "x-dm-1", "handle": "synthetic_bo", "already_open": True, "is_direct": True,
                    "html": (self.pages / "x_bo.html").read_text(encoding="utf-8"),
                }],
            }),
        ]
        for label, resp in cases:
            with self.subTest(label=label):
                code, lines, _ = self.run_cli(["x"], req, response=resp)
                self.assertEqual(code, 1)
                self.assertEqual(lines, [{
                    "schema": SCHEMA, "kind": "connector-run", "connector": "x",
                    "outcome": "waiting-for-owner", "records": 0, "positions": req["positions"],
                }])

    def test_pin_and_signin_prompts_wait_for_owner_without_storing_or_typing(self):
        x_req = self.req("x", [{"source": "x", "handle": "synthetic_bo"}], [])
        li_req = self.req("linkedin", [{"source": "linkedin", "handle": "synthetic-ada"}], [])
        wait_cases = [
            ("x status pin_prompt", "x", x_req, {"status": "pin_prompt", "actions": [], "conversations": []}),
            ("x html pin prompt", "x", x_req, {
                "status": "ok",
                "actions": [{"kind": "inspect_open_tab", "conversation": "x-dm-1", "handle": "synthetic_bo"}],
                "conversations": [{
                    "conversation": "x-dm-1", "handle": "synthetic_bo", "already_open": True, "is_direct": True,
                    "html": (self.pages / "x_pin.html").read_text(encoding="utf-8"),
                }],
            }),
            ("linkedin status signin_prompt", "linkedin", li_req, {"status": "signin_prompt", "actions": [], "conversations": []}),
            ("linkedin html signin prompt", "linkedin", li_req, {
                "status": "ok",
                "actions": [{"kind": "inspect_open_tab", "conversation": "li-dm-1", "handle": "synthetic-ada"}],
                "conversations": [{
                    "conversation": "li-dm-1", "handle": "synthetic-ada", "already_open": True, "is_direct": True,
                    "html": (self.pages / "li_signin.html").read_text(encoding="utf-8"),
                }],
            }),
        ]
        for label, source, req, resp in wait_cases:
            with self.subTest(label=label):
                code, lines, err = self.run_cli([source], req, response=resp)
                self.assertEqual(code, 6)
                self.assertEqual(lines, [{
                    "schema": SCHEMA, "kind": "connector-run", "connector": source,
                    "outcome": "waiting-for-owner", "records": 0, "positions": req["positions"],
                }])
                self.assertEqual(len(err.splitlines()), 1)

        rogue = {"status": "pin_prompt", "actions": [{"kind": "type", "conversation": "x-dm-1", "handle": "synthetic_bo"}], "conversations": []}
        code, lines, _ = self.run_cli(["x"], x_req, response=rogue)
        self.assertEqual(code, 1)
        self.assertEqual(lines[0]["records"], 0)

    def test_deleted_cursor_ambiguous_cursor_and_failed_read_retry_safety(self):
        d1, d2 = digest("x-dm-1"), digest("x-dm-2")
        req = self.req(
            "x",
            [{"source": "x", "handle": "synthetic_bo"}, {"source": "x", "handle": "synthetic_cy"}],
            [{"conversation": d1, "last_message": "deleted-msg"}],
        )
        resp = {
            "status": "ok",
            "actions": [
                {"kind": "inspect_open_tab", "conversation": "x-dm-1", "handle": "synthetic_bo"},
                {"kind": "inspect_open_tab", "conversation": "x-dm-2", "handle": "synthetic_cy"},
            ],
            "conversations": [
                {"conversation": "x-dm-1", "handle": "synthetic_bo", "already_open": True, "is_direct": True,
                 "html": (self.pages / "x_bo.html").read_text(encoding="utf-8")},
                {"conversation": "x-dm-2", "handle": "synthetic_cy", "already_open": True, "is_direct": True,
                 "html": (self.pages / "x_cy.html").read_text(encoding="utf-8")},
            ],
        }
        code, lines, err = self.run_cli(["x"], req, response=resp)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual([m["message_id"] for m in lines[:-1]], ["xm-1", "xm-2", "xm-3", "xm-cy-1"])
        self.assertEqual(lines[-1]["positions"], [
            {"conversation": d1, "last_message": "xm-3"},
            {"conversation": d2, "last_message": "xm-cy-1"},
        ])
        empty_html = '<!doctype html><html><body data-source="x" data-chat-type="direct" data-conversation="x-dm-1" data-handle="synthetic_bo"></body></html>'
        empty_resp = json.loads(json.dumps(resp))
        empty_resp["conversations"][0]["html"] = empty_html
        code_e, lines_e, err_e = self.run_cli(["x"], req, response=empty_resp)
        self.assertEqual((code_e, err_e, [m["message_id"] for m in lines_e[:-1]]), (0, "", ["xm-cy-1"]))
        self.assertEqual(lines_e[-1]["positions"], [
            {"conversation": d1, "last_message": "deleted-msg"},
            {"conversation": d2, "last_message": "xm-cy-1"},
        ])

        bad_html = OTHER_VERIFIED_HTML.replace("2031-01-04T07:00:00Z", "not-a-timestamp")
        broken = json.loads(json.dumps(resp))
        broken["conversations"][1]["html"] = bad_html
        code_fail, lines_fail, _ = self.run_cli(["x"], req, response=broken)
        self.assertEqual(code_fail, 1)
        self.assertEqual(lines_fail, [{
            "schema": SCHEMA, "kind": "connector-run", "connector": "x",
            "outcome": "waiting-for-owner", "records": 0, "positions": req["positions"],
        }])
        code_ok, lines_ok, _ = self.run_cli(["x"], req, response=resp)
        self.assertEqual((code_ok, lines_ok[-1]["records"]), (0, 4))

        dup_html = OTHER_VERIFIED_HTML.replace("</article>", "</article><article data-message-id=\"xm-cy-1\" data-author=\"Synthetic Cy\" data-time=\"2031-01-04T07:01:00Z\" data-from-me=\"false\"><p>Dup</p></article>")
        dup = json.loads(json.dumps(resp))
        dup["conversations"][1]["html"] = dup_html
        code_dup, lines_dup, _ = self.run_cli(["x"], req, response=dup)
        self.assertEqual((code_dup, lines_dup[-1]["records"], lines_dup[-1]["positions"]), (1, 0, req["positions"]))

    def test_manifests_default_off_and_cli_boundaries(self):
        for source in ("x", "linkedin"):
            manifest = json.loads((HERE / f"{source}.manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["schema"], CONTEXT_SCHEMA)
            self.assertEqual(manifest["kind"], "connector-manifest")
            self.assertEqual(manifest["id"], source)
            self.assertEqual(manifest["source"], source)
            self.assertEqual(manifest["scopes"], [])
            self.assertEqual(manifest["default"], "off")
            self.assertEqual(manifest["requirements"]["plan"], "none")
        readme = (HERE / "README.md").read_text(encoding="utf-8")
        for word in ("claude-code", "codex", "cursor", "antigravity", "openclaw", "never", "default"):
            self.assertIn(word, readme.lower())

        good = self.req("x", [{"source": "x", "handle": "synthetic_bo"}], [])
        for args, body in (
            ([], good),
            (["imessage"], good),
            (["x", "--harness", "unknown-agent"], good),
            (["linkedin"], good),
            (["x"], '{"schema":"x",' + json.dumps(good)[1:]),
        ):
            with self.subTest(args=args):
                code, lines, err = self.run_cli(args, body, install_harness=False)
                self.assertEqual((code, lines), (2, []))
                self.assertTrue(err.strip())

        empty_req = self.req("x", [{"source": "linkedin", "handle": "synthetic-ada"}], [])
        code, lines, err = self.run_cli(["x"], empty_req, install_harness=False)
        self.assertEqual((code, err, lines), (0, "", [{
            "schema": SCHEMA, "kind": "connector-run", "connector": "x",
            "outcome": "read", "records": 0, "positions": [],
        }]))

        py_dir = str(Path(sys.executable).resolve().parent)
        code, lines, err = self.run_cli(["x", "--harness", "openclaw"], good, install_harness=False,
                                        extra_env={"PATH": f"{self.bin_dir}{os.pathsep}{py_dir}"})
        self.assertEqual((code, lines[0]["outcome"], lines[0]["records"]), (4, "unavailable", 0))
        self.assertEqual(len(err.splitlines()), 1)

        code, lines, err = self.run_cli(["x"], good, response={"status": "needs_access", "actions": [], "conversations": []})
        self.assertEqual((code, lines[0]["outcome"], lines[0]["records"]), (5, "needs-access", 0))
        self.assertEqual(len(err.splitlines()), 1)

        code, lines, _ = self.run_cli(["x"], good, response={"status": "ok", "actions": [], "conversations": []},
                                      sleep_sec=1.5, extra_env={"OPENWIZ_BROWSER_TIMEOUT": "0.1"})
        self.assertEqual((code, lines[0]["outcome"], lines[0]["records"]), (1, "waiting-for-owner", 0))


if __name__ == "__main__":
    unittest.main()
