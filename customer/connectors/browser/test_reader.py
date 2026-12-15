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

FAKE_HARNESS_BODY = """#!{python}
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import sys
import time


class SyntheticPageParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.body, self.prompt, self.messages, self._msg, self._in_p = {{}}, None, [], None, False

    def handle_starttag(self, tag, attrs):
        mapping = dict(attrs)
        if mapping.get("data-prompt") in ("pin", "signin"):
            self.prompt = mapping["data-prompt"]
        if tag == "body":
            self.body = mapping
        elif tag == "input" and (
            mapping.get("type", "").lower() == "password"
            or mapping.get("autocomplete", "").lower() == "one-time-code"
        ):
            self.prompt = self.prompt or "signin"
        elif tag == "article":
            self._msg = {{
                "id": mapping.get("data-message-id"),
                "author": mapping.get("data-author"),
                "time": mapping.get("data-time"),
                "from_me": mapping.get("data-from-me") == "true",
                "parts": [],
                "attachments": [],
            }}
        elif self._msg is not None and tag == "p":
            self._in_p = True
        elif self._msg is not None and "data-attachment-id" in mapping:
            self._msg["attachments"].append({{"id": mapping["data-attachment-id"]}})

    def handle_endtag(self, tag):
        if tag == "p":
            self._in_p = False
        elif tag == "article" and self._msg is not None:
            self._msg["text"] = "".join(self._msg.pop("parts"))
            self.messages.append(self._msg)
            self._msg = None

    def handle_data(self, data):
        if self._msg is not None and self._in_p:
            self._msg["parts"].append(data)


def parse_html_file(path):
    parser = SyntheticPageParser()
    parser.feed(Path(path).read_text(encoding="utf-8"))
    parser.close()
    return {{
        "source": parser.body.get("data-source"),
        "is_direct": parser.body.get("data-chat-type") == "direct",
        "conversation": parser.body.get("data-conversation"),
        "handle": parser.body.get("data-handle"),
        "prompt": parser.prompt,
        "messages": parser.messages,
    }}


def main():
    name = Path(sys.argv[0]).name
    args = sys.argv[1:]
    stdin_data = sys.stdin.read()
    spec = json.loads(Path({spec_path!r}).read_text(encoding="utf-8"))
    if spec.get("sleep_sec", 0) > 0:
        time.sleep(spec["sleep_sec"])
    if name == "codex" and (not args or args[0] != "exec"):
        sys.stderr.write("Error: stdin is not a terminal\\n")
        sys.exit(1)
    prompt = None
    if name == "claude":
        if len(args) != 5 or args[0] != "-p" or args[2:] != ["--output-format", "json", "--no-session-persistence"]:
            sys.stderr.write("fake claude: expected -p <prompt> --output-format json --no-session-persistence\\n")
            sys.exit(2)
        prompt = args[1]
    elif name == "codex":
        if len(args) != 7 or args[:6] != ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--json"]:
            sys.stderr.write("fake codex: expected exec --sandbox read-only --skip-git-repo-check --ephemeral --json <prompt>\\n")
            sys.exit(2)
        prompt = args[6]
    elif name in ("cursor-agent", "agent"):
        if len(args) != 5 or args[:4] != ["-p", "--output-format", "json", "--trust"]:
            sys.stderr.write("fake cursor-agent: expected -p --output-format json --trust <prompt>\\n")
            sys.exit(2)
        prompt = args[4]
    elif name == "agy":
        if os.environ.get("AGY_CLI_DISABLE_AUTO_UPDATE") != "true":
            sys.stderr.write("fake agy: expected AGY_CLI_DISABLE_AUTO_UPDATE=true\\n")
            sys.exit(2)
        if len(args) != 5 or args[0] != "-p" or args[2:] != ["--output-format", "json", "--disable-slash-commands"]:
            sys.stderr.write("fake agy: expected -p <prompt> --output-format json --disable-slash-commands\\n")
            sys.exit(2)
        prompt = args[1]
    else:
        sys.stderr.write(f"fake harness: unsupported binary {{name}}\\n")
        sys.exit(2)
    if stdin_data:
        sys.stderr.write("fake harness: prompt must be passed as an argument with closed stdin\\n")
        sys.exit(2)
    Path({log_path!r}).write_text(json.dumps({{
        "binary": name,
        "argv": args,
        "prompt": prompt,
        "stdin": stdin_data,
    }}), encoding="utf-8")
    if "raw_stdout" in spec:
        sys.stdout.write(spec["raw_stdout"])
        sys.exit(spec.get("exit_code", 0))
    if "response" in spec:
        payload = spec["response"]
    else:
        payload = {{"status": spec.get("status", "ok"), "actions": [], "conversations": []}}
        for item in spec.get("pages", []):
            parsed = parse_html_file(item["path"])
            conv_id = item.get("conversation", parsed["conversation"])
            handle = item.get("handle", parsed["handle"])
            if item.get("record_action", True):
                payload["actions"].append({{
                    "kind": item.get("action_kind", "inspect_open_tab"),
                    "conversation": conv_id,
                    "handle": handle,
                }})
            if item.get("extra_action"):
                payload["actions"].append({{
                    "kind": item["extra_action"],
                    "conversation": conv_id,
                    "handle": handle,
                }})
            if item.get("include_conversation", True):
                conv = {{
                    "conversation": conv_id,
                    "handle": handle,
                    "already_open": item.get("already_open", True),
                    "is_direct": item.get("is_direct", parsed["is_direct"]),
                    "prompt": item.get("prompt", parsed["prompt"]),
                    "messages": item.get("messages", parsed["messages"]),
                }}
                payload["conversations"].append(conv)
    reply_text = json.dumps(payload, ensure_ascii=True, separators=(",", ":"))
    if spec.get("fence_reply"):
        reply_text = "```json\\n" + reply_text + "\\n```"
    if name in ("claude", "cursor-agent", "agent"):
        envelope = {{
            "type": "result",
            "subtype": "error" if spec.get("envelope_error") else "success",
            "is_error": bool(spec.get("envelope_error")),
            "result": reply_text,
        }}
        sys.stdout.write(json.dumps(envelope, ensure_ascii=True) + "\\n")
    elif name == "agy":
        envelope = {{
            "conversation_id": "synthetic-conv-1",
            "status": "ERROR" if spec.get("envelope_error") else "SUCCESS",
            "response": reply_text,
        }}
        sys.stdout.write(json.dumps(envelope, ensure_ascii=True) + "\\n")
    elif name == "codex":
        events = [
            {{"type": "thread.started", "thread_id": "synthetic-thread-1"}},
            {{"type": "turn.started"}},
        ]
        if spec.get("envelope_error"):
            events.append({{"type": "turn.failed", "error": {{"message": "synthetic codex failure"}}}})
        else:
            events.append({{"type": "item.completed", "item": {{"id": "item_1", "type": "agent_message", "text": reply_text}}}})
            events.append({{"type": "turn.completed", "usage": {{"input_tokens": 10, "output_tokens": 20}}}})
        sys.stdout.write("".join(json.dumps(e, ensure_ascii=True) + "\\n" for e in events))
    sys.exit(spec.get("exit_code", 0))


if __name__ == "__main__":
    main()
"""


def digest(conversation):
    return hashlib.sha256(conversation.encode("utf-8")).hexdigest()


def make_fake_harness(bin_dir, name, spec_path, log_path):
    script = bin_dir / name
    script.write_text(
        FAKE_HARNESS_BODY.format(python=sys.executable, spec_path=str(spec_path), log_path=str(log_path)),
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
        self.spec_file = self.root / "harness-spec.json"
        self.log_file = self.root / "harness-call.json"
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

    def run_cli(self, args, payload, *, harness_binary="claude", spec=None,
                install_harness=True, extra_env=None):
        if spec is not None:
            self.spec_file.write_text(json.dumps(spec), encoding="utf-8")
        if self.log_file.exists():
            self.log_file.unlink()
        if install_harness:
            make_fake_harness(self.bin_dir, harness_binary, self.spec_file, self.log_file)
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

    def assert_prompt_has_rules(self, prompt, source_label, handles):
        self.assertIn(source_label, prompt)
        self.assertIn("already-open", prompt)
        self.assertIn("inspect_open_tab", prompt)
        for handle in handles:
            self.assertIn(handle, prompt)
        for forbidden in ("send", "post", "reply", "react", "follow", "click", "type", "submit", "open_unread"):
            self.assertIn(forbidden, prompt)
        self.assertIn("pin_prompt", prompt)
        self.assertIn("signin_prompt", prompt)

    def test_x_and_linkedin_synthetic_pages_and_all_supported_harness_invocations(self):
        with self.subTest(harness="claude-code"):
            x_digest = digest("x-dm-1")
            unrelated = {"conversation": "b" * 64, "last_message": "keep-me"}
            x_req = self.req(
                "x",
                [{"source": "x", "handle": "synthetic_bo"}],
                [{"conversation": x_digest, "last_message": "xm-1"}, unrelated],
            )
            x_spec = {"pages": [{"path": str(self.pages / "x_bo.html")}]}
            code, lines, err = self.run_cli(["x"], x_req, harness_binary="claude", spec=x_spec)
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
            call = json.loads(self.log_file.read_text(encoding="utf-8"))
            self.assertEqual(call["binary"], "claude")
            self.assertEqual(call["argv"][0], "-p")
            self.assertEqual(call["argv"][2:], ["--output-format", "json", "--no-session-persistence"])
            self.assertEqual(call["stdin"], "")
            self.assert_prompt_has_rules(call["prompt"], "X", ["synthetic_bo"])

            x_req["positions"] = new_pos
            code2, lines2, err2 = self.run_cli(["x"], x_req, harness_binary="claude", spec=x_spec)
            self.assertEqual((code2, err2, lines2), (0, "", [{
                "schema": SCHEMA, "kind": "connector-run", "connector": "x",
                "outcome": "read", "records": 0, "positions": new_pos,
            }]))

        with self.subTest(harness="codex"):
            li_digest = digest("li-dm-1")
            li_req = self.req(
                "linkedin",
                [{"source": "linkedin", "handle": "synthetic-ada"}],
                [{"conversation": li_digest, "last_message": "lm-1"}],
            )
            li_spec = {"pages": [{"path": str(self.pages / "li_ada.html")}], "fence_reply": True}
            code, lines, err = self.run_cli(
                ["--harness", "codex", "linkedin"], li_req, harness_binary="codex", spec=li_spec,
            )
            self.assertEqual((code, err), (0, ""))
            self.assertEqual(len(lines), 2)
            self.assertEqual(lines[0]["source"], "linkedin")
            self.assertEqual(lines[0]["message_id"], "lm-2")
            self.assertEqual(lines[0]["attachments"], [{"id": "li-att-1"}])
            self.assertEqual(lines[1]["positions"], [{"conversation": li_digest, "last_message": "lm-2"}])
            call = json.loads(self.log_file.read_text(encoding="utf-8"))
            self.assertEqual(call["binary"], "codex")
            self.assertEqual(call["argv"][:6], ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--json"])
            self.assertEqual(call["stdin"], "")
            self.assert_prompt_has_rules(call["prompt"], "LinkedIn", ["synthetic-ada"])

        cy_req = self.req("x", [{"source": "x", "handle": "synthetic_cy"}], [])
        cy_spec = {"pages": [{"path": str(self.pages / "x_cy.html")}]}
        with self.subTest(harness="cursor-agent"):
            code, lines, err = self.run_cli(
                ["x", "--harness", "cursor"], cy_req, harness_binary="cursor-agent", spec=cy_spec,
            )
            self.assertEqual((code, err, len(lines), lines[0]["message_id"]), (0, "", 2, "xm-cy-1"))
            call = json.loads(self.log_file.read_text(encoding="utf-8"))
            self.assertEqual(call["binary"], "cursor-agent")
            self.assertEqual(call["argv"][:4], ["-p", "--output-format", "json", "--trust"])
            self.assert_prompt_has_rules(call["prompt"], "X", ["synthetic_cy"])

        with self.subTest(harness="cursor-agent-alias"):
            if (self.bin_dir / "cursor-agent").exists():
                (self.bin_dir / "cursor-agent").unlink()
            py_dir = str(Path(sys.executable).resolve().parent)
            code, lines, err = self.run_cli(
                ["x", "--harness", "cursor"], cy_req, harness_binary="agent", spec=cy_spec,
                extra_env={"PATH": f"{self.bin_dir}{os.pathsep}{py_dir}"},
            )
            self.assertEqual((code, err, len(lines), lines[0]["message_id"]), (0, "", 2, "xm-cy-1"))
            self.assertEqual(json.loads(self.log_file.read_text(encoding="utf-8"))["binary"], "agent")

        with self.subTest(harness="antigravity"):
            code, lines, err = self.run_cli(
                ["x", "--harness", "antigravity"], cy_req, harness_binary="agy", spec=cy_spec,
            )
            self.assertEqual((code, err, len(lines), lines[0]["message_id"]), (0, "", 2, "xm-cy-1"))
            call = json.loads(self.log_file.read_text(encoding="utf-8"))
            self.assertEqual(call["binary"], "agy")
            self.assertEqual(call["argv"][0], "-p")
            self.assertEqual(call["argv"][2:], ["--output-format", "json", "--disable-slash-commands"])
            self.assert_prompt_has_rules(call["prompt"], "X", ["synthetic_cy"])

    def test_harness_envelope_errors_and_malformed_replies_fail_closed(self):
        req = self.req(
            "x",
            [{"source": "x", "handle": "synthetic_bo"}],
            [{"conversation": digest("x-dm-1"), "last_message": "xm-1"}],
        )
        page_spec = {"pages": [{"path": str(self.pages / "x_bo.html")}], "envelope_error": True}
        for harness, binary in (
            ("claude-code", "claude"),
            ("codex", "codex"),
            ("cursor", "cursor-agent"),
            ("antigravity", "agy"),
        ):
            with self.subTest(harness=harness):
                code, lines, _ = self.run_cli(
                    ["x", "--harness", harness], req, harness_binary=binary, spec=page_spec,
                )
                self.assertEqual(code, 1)
                self.assertEqual(lines, [{
                    "schema": SCHEMA, "kind": "connector-run", "connector": "x",
                    "outcome": "waiting-for-owner", "records": 0, "positions": req["positions"],
                }])

        for label, raw in (
            ("plain prose", "I checked your browser and found no messages."),
            ("non-json envelope", '{"type":"result","is_error":false,"result":"not json"}'),
            ("missing codex agent_message", '{"type":"turn.completed"}\n'),
        ):
            with self.subTest(label=label):
                harness, binary = ("codex", "codex") if "codex" in label else ("claude-code", "claude")
                code, lines, _ = self.run_cli(
                    ["x", "--harness", harness], req, harness_binary=binary, spec={"raw_stdout": raw},
                )
                self.assertEqual(code, 1)
                self.assertEqual(lines[0]["positions"], req["positions"])

    def test_mutating_actions_fail_closed_and_preserve_positions(self):
        x_digest = digest("x-dm-1")
        req = self.req(
            "x",
            [{"source": "x", "handle": "synthetic_bo"}],
            [{"conversation": x_digest, "last_message": "xm-1"}],
        )
        for bad_action in ("send", "post", "reply", "react", "follow", "click", "type", "submit", "open_unread", "archive"):
            with self.subTest(action=bad_action):
                spec = {"pages": [{"path": str(self.pages / "x_bo.html"), "extra_action": bad_action}]}
                code, lines, err = self.run_cli(["x"], req, spec=spec)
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
                "pages": [{"path": str(self.pages / "x_bo.html"), "already_open": False}],
            }),
            ("unverified conversation opened", {
                "pages": [{"path": str(self.pages / "x_stranger.html")}],
            }),
            ("group conversation rejected", {
                "pages": [{"path": str(self.pages / "x_group.html")}],
            }),
            ("missing inspect_open_tab action fails closed", {
                "pages": [{"path": str(self.pages / "x_bo.html"), "record_action": False}],
            }),
        ]
        for label, spec in cases:
            with self.subTest(label=label):
                code, lines, _ = self.run_cli(["x"], req, spec=spec)
                self.assertEqual(code, 1)
                self.assertEqual(lines, [{
                    "schema": SCHEMA, "kind": "connector-run", "connector": "x",
                    "outcome": "waiting-for-owner", "records": 0, "positions": req["positions"],
                }])

    def test_pin_and_signin_prompts_wait_for_owner_without_storing_or_typing(self):
        x_req = self.req("x", [{"source": "x", "handle": "synthetic_bo"}], [])
        li_req = self.req("linkedin", [{"source": "linkedin", "handle": "synthetic-ada"}], [])
        wait_cases = [
            ("x status pin_prompt", "x", x_req, {"response": {"status": "pin_prompt", "actions": [], "conversations": []}}),
            ("x html pin prompt", "x", x_req, {
                "pages": [{
                    "path": str(self.pages / "x_pin.html"),
                    "conversation": "x-dm-1",
                    "handle": "synthetic_bo",
                    "is_direct": True,
                }],
            }),
            ("linkedin status signin_prompt", "linkedin", li_req, {"response": {"status": "signin_prompt", "actions": [], "conversations": []}}),
            ("linkedin html signin prompt", "linkedin", li_req, {
                "pages": [{
                    "path": str(self.pages / "li_signin.html"),
                    "conversation": "li-dm-1",
                    "handle": "synthetic-ada",
                    "is_direct": True,
                }],
            }),
        ]
        for label, source, req, spec in wait_cases:
            with self.subTest(label=label):
                code, lines, err = self.run_cli([source], req, spec=spec)
                self.assertEqual(code, 6)
                self.assertEqual(lines, [{
                    "schema": SCHEMA, "kind": "connector-run", "connector": source,
                    "outcome": "waiting-for-owner", "records": 0, "positions": req["positions"],
                }])
                self.assertEqual(len(err.splitlines()), 1)

        rogue = {"response": {"status": "pin_prompt", "actions": [{"kind": "type", "conversation": "x-dm-1", "handle": "synthetic_bo"}], "conversations": []}}
        code, lines, _ = self.run_cli(["x"], x_req, spec=rogue)
        self.assertEqual(code, 1)
        self.assertEqual(lines[0]["records"], 0)

    def test_deleted_cursor_ambiguous_cursor_and_failed_read_retry_safety(self):
        d1, d2 = digest("x-dm-1"), digest("x-dm-2")
        req = self.req(
            "x",
            [{"source": "x", "handle": "synthetic_bo"}, {"source": "x", "handle": "synthetic_cy"}],
            [{"conversation": d1, "last_message": "deleted-msg"}],
        )
        both_spec = {"pages": [
            {"path": str(self.pages / "x_bo.html")},
            {"path": str(self.pages / "x_cy.html")},
        ]}
        code, lines, err = self.run_cli(["x"], req, spec=both_spec)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual([m["message_id"] for m in lines[:-1]], ["xm-1", "xm-2", "xm-3", "xm-cy-1"])
        self.assertEqual(lines[-1]["positions"], [
            {"conversation": d1, "last_message": "xm-3"},
            {"conversation": d2, "last_message": "xm-cy-1"},
        ])

        empty_spec = {"pages": [
            {"path": str(self.pages / "x_bo.html"), "messages": []},
            {"path": str(self.pages / "x_cy.html")},
        ]}
        code_e, lines_e, err_e = self.run_cli(["x"], req, spec=empty_spec)
        self.assertEqual((code_e, err_e, [m["message_id"] for m in lines_e[:-1]]), (0, "", ["xm-cy-1"]))
        self.assertEqual(lines_e[-1]["positions"], [
            {"conversation": d1, "last_message": "deleted-msg"},
            {"conversation": d2, "last_message": "xm-cy-1"},
        ])

        bad_spec = {"pages": [
            {"path": str(self.pages / "x_bo.html")},
            {"path": str(self.pages / "x_cy.html"), "messages": [{
                "id": "xm-cy-1", "author": "Synthetic Cy", "time": "not-a-timestamp",
                "from_me": False, "text": "Bad timestamp", "attachments": [],
            }]},
        ]}
        code_fail, lines_fail, _ = self.run_cli(["x"], req, spec=bad_spec)
        self.assertEqual(code_fail, 1)
        self.assertEqual(lines_fail, [{
            "schema": SCHEMA, "kind": "connector-run", "connector": "x",
            "outcome": "waiting-for-owner", "records": 0, "positions": req["positions"],
        }])
        code_ok, lines_ok, _ = self.run_cli(["x"], req, spec=both_spec)
        self.assertEqual((code_ok, lines_ok[-1]["records"]), (0, 4))

        dup_spec = {"pages": [
            {"path": str(self.pages / "x_bo.html")},
            {"path": str(self.pages / "x_cy.html"), "messages": [
                {"id": "xm-cy-1", "author": "Synthetic Cy", "time": "2031-01-04T07:00:00Z", "from_me": False, "text": "One", "attachments": []},
                {"id": "xm-cy-1", "author": "Synthetic Cy", "time": "2031-01-04T07:01:00Z", "from_me": False, "text": "Dup", "attachments": []},
            ]},
        ]}
        code_dup, lines_dup, _ = self.run_cli(["x"], req, spec=dup_spec)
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
        for word in ("claude-code", "codex", "cursor", "cursor-agent", "antigravity", "agy", "never", "default"):
            self.assertIn(word, readme.lower())
        self.assertNotIn("openclaw", readme.lower())

        good = self.req("x", [{"source": "x", "handle": "synthetic_bo"}], [])
        for args, body in (
            ([], good),
            (["imessage"], good),
            (["x", "--harness", "unknown-agent"], good),
            (["x", "--harness", "openclaw"], good),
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
        code, lines, err = self.run_cli(
            ["x", "--harness", "antigravity"], good, install_harness=False,
            extra_env={"PATH": f"{self.bin_dir}{os.pathsep}{py_dir}"},
        )
        self.assertEqual((code, lines[0]["outcome"], lines[0]["records"]), (4, "unavailable", 0))
        self.assertEqual(len(err.splitlines()), 1)

        code, lines, err = self.run_cli(
            ["x"], good, spec={"response": {"status": "needs_access", "actions": [], "conversations": []}},
        )
        self.assertEqual((code, lines[0]["outcome"], lines[0]["records"]), (5, "needs-access", 0))
        self.assertEqual(len(err.splitlines()), 1)

        code, lines, _ = self.run_cli(
            ["x"], good,
            spec={"response": {"status": "ok", "actions": [], "conversations": []}, "sleep_sec": 1.5},
            extra_env={"OPENWIZ_BROWSER_TIMEOUT": "0.1"},
        )
        self.assertEqual((code, lines[0]["outcome"], lines[0]["records"]), (1, "waiting-for-owner", 0))


if __name__ == "__main__":
    unittest.main()
