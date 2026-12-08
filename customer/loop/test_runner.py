"""Seam tests for customer/loop/pass (openwiz.customer-loop.v1, CL2 #4897)."""

from hashlib import sha256
import http.server
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import threading
import unittest


LOOP_DIR = Path(__file__).resolve().parent
PASS_BIN = LOOP_DIR / "pass"
SCHEMA = "openwiz.customer-loop.v1"
CE_SCHEMA = "openwiz.context-engine.v1"


def write_executable(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(0o700)
    return path


class FakeStripeHandler(http.server.BaseHTTPRequestHandler):
    customers = []
    calls = []

    def do_GET(self):
        self.calls.append((self.command, self.path, self.headers.get("Authorization")))
        if self.path.startswith("/v1/customers"):
            body = json.dumps({"object": "list", "data": self.customers}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, format, *args):
        return


def make_fake_gh(bin_dir, state_file):
    script = f"""#!/usr/bin/env python3
import base64, hashlib, json, os, sys
from pathlib import Path

state_path = Path({str(state_file)!r})
state = json.loads(state_path.read_text(encoding="utf-8"))
args = sys.argv[1:]
state.setdefault("calls", []).append(args)

def save():
    state_path.write_text(json.dumps(state), encoding="utf-8")

def fail(code, msg):
    save()
    print(msg, file=sys.stderr)
    sys.exit(code)

if len(args) < 2 or args[0] != "api":
    fail(2, "unexpected gh command")

method = "GET"
endpoint = None
body_fields = {{}}
i = 1
while i < len(args):
    a = args[i]
    if a in ("-X", "--method"):
        method = args[i + 1].upper()
        i += 2
    elif a in ("-f", "-F"):
        k, _, v = args[i + 1].partition("=")
        body_fields[k] = v
        i += 2
    elif a == "--input":
        src = sys.stdin.read() if args[i + 1] == "-" else Path(args[i + 1]).read_text(encoding="utf-8")
        body_fields.update(json.loads(src))
        i += 2
    elif not a.startswith("-") and endpoint is None:
        endpoint = a
        i += 1
    else:
        i += 1

if endpoint == "user":
    save()
    print(json.dumps(state["user"]))
    sys.exit(0)

if endpoint.startswith("user/memberships/orgs/"):
    org = endpoint.split("/")[-1]
    if org in state.get("orgs", []):
        save()
        print(json.dumps({{"state": "active", "organization": {{"login": org}}}}))
        sys.exit(0)
    fail(1, "HTTP 404: Not Found")

repo_path = endpoint.split("?", 1)[0]
if repo_path == f"repos/{{state['repo_name']}}":
    if state.get("repo_fail"):
        fail(1, "HTTP 500: synthetic repo error")
    save()
    print(json.dumps(state["repo"]))
    sys.exit(0)

if repo_path.startswith(f"repos/{{state['repo_name']}}/git/ref/heads/"):
    branch = repo_path.split("/git/ref/heads/", 1)[1]
    if branch in state.get("branches", ["main"]):
        save()
        print(json.dumps({{"ref": f"refs/heads/{{branch}}", "object": {{"sha": "a" * 40}}}}))
        sys.exit(0)
    fail(1, "HTTP 404: Not Found")

prefix = f"repos/{{state['repo_name']}}/contents/"
if repo_path.startswith(prefix):
    rel = repo_path[len(prefix):]
    if method == "GET":
        if rel in state.get("read_failures", []):
            fail(1, f"HTTP 500: synthetic read error for {{rel}}")
        if rel not in state["files"]:
            fail(1, "HTTP 404: Not Found")
        raw = state["files"][rel]
        blob = hashlib.sha1(f"blob {{len(raw.encode('utf-8'))}}\\0{{raw}}".encode("utf-8")).hexdigest()
        save()
        print(json.dumps({{
            "path": rel,
            "sha": blob,
            "encoding": "base64",
            "content": base64.b64encode(raw.encode("utf-8")).decode("ascii"),
        }}))
        sys.exit(0)
    if method == "PUT":
        if rel in state.get("fail_write_once", []):
            state["fail_write_once"].remove(rel)
            fail(1, f"HTTP 500: synthetic partial write failure for {{rel}}")
        if rel in state.get("fail_write", []):
            fail(1, f"HTTP 500: synthetic write failure for {{rel}}")
        decoded = base64.b64decode(body_fields["content"]).decode("utf-8")
        state["files"][rel] = decoded
        blob = hashlib.sha1(f"blob {{len(decoded.encode('utf-8'))}}\\0{{decoded}}".encode("utf-8")).hexdigest()
        state.setdefault("writes", []).append({{"path": rel, "branch": body_fields.get("branch"), "sha": blob}})
        save()
        print(json.dumps({{"content": {{"path": rel, "sha": blob}}}}))
        sys.exit(0)

fail(1, f"unhandled gh endpoint: {{method}} {{endpoint}}")
"""
    return write_executable(bin_dir / "gh", script)


def make_fake_connector(path, transcripts, sweep_candidates=None):
    sweep_candidates = sweep_candidates or []
    script = f"""#!/usr/bin/env python3
import hashlib, json, sys
req = json.loads(sys.stdin.read())
assert req["schema"] == {SCHEMA!r} and req["kind"] == "connector-request"
verified_handles = {{(v["source"], v["handle"]) for v in req["verified"]}}
pos_map = {{p["conversation"]: p["last_message"] for p in req["positions"]}}
out_count = 0
for item in {json.dumps(transcripts)}:
    if item.get("_handle") and (item["source"], item["_handle"]) not in verified_handles:
        continue
    conv_digest = hashlib.sha256(item["conversation"].encode("utf-8")).hexdigest()
    if pos_map.get(conv_digest) == item["message_id"]:
        continue
    rec = {{k: v for k, v in item.items() if not k.startswith("_")}}
    print(json.dumps(rec))
    pos_map[conv_digest] = item["message_id"]
    out_count += 1
run = {{
    "schema": {SCHEMA!r},
    "kind": "connector-run",
    "connector": req["connector"],
    "outcome": "read",
    "records": out_count,
    "positions": [{{"conversation": c, "last_message": m}} for c, m in sorted(pos_map.items())],
}}
print(json.dumps(run))
"""
    return write_executable(path, script)


def make_fake_filer(path):
    script = f"""#!/usr/bin/env python3
import json, sys
item = json.loads(sys.stdin.read())
assert item["schema"] == {SCHEMA!r} and item["kind"] == "bug-item"
if item["security"] in ("yes", "unsure"):
    print(json.dumps({{
        "schema": {SCHEMA!r},
        "kind": "privacy-gate",
        "item": item["item"],
        "literals": {{"owner_list": True, "people": len(item["verified_literals"])}},
        "result": {{"outcome": "passed"}},
    }}))
    print(json.dumps({{
        "schema": {SCHEMA!r},
        "kind": "security-route",
        "item": item["item"],
        "project": item["project"],
        "route": "advisory",
        "report": {{"summary": item["draft"]["title"], "description": item["draft"]["body"]}},
    }}))
    print(json.dumps({{
        "schema": {SCHEMA!r},
        "kind": "filing-result",
        "item": item["item"],
        "identity": {{"as": "owner", "login": "synthetic-owner"}},
        "outcome": "filed",
        "route": "advisory",
    }}))
    sys.exit(0)
print(json.dumps({{
    "schema": {SCHEMA!r},
    "kind": "privacy-gate",
    "item": item["item"],
    "literals": {{"owner_list": True, "people": len(item["verified_literals"])}},
    "result": {{"outcome": "passed"}},
}}))
print(json.dumps({{
    "schema": {SCHEMA!r},
    "kind": "filing-result",
    "item": item["item"],
    "identity": {{"as": "owner", "login": "synthetic-owner"}},
    "outcome": "filed",
    "route": "issue",
    "issue": f"https://github.com/{{item['project']}}/issues/9110",
    "label_created": True,
}}))
sys.exit(0)
"""
    return write_executable(path, script)


def make_fake_keychain(bin_dir, secret="rk_test_synthetic_0000000000000000"):
    for name in ("security", "secret-tool"):
        write_executable(
            bin_dir / name,
            f"#!/bin/sh\nprintf '%s\\n' '{secret}'\n",
        )


class CustomerLoopPassTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.state_dir = self.root / "state"
        self.state_dir.mkdir(mode=0o700)
        self.gh_state = self.root / "gh_state.json"
        self.plugins_root = self.root / "plugins"
        self.plugins_root.mkdir()
        make_fake_gh(self.bin_dir, self.gh_state)
        make_fake_keychain(self.bin_dir)
        FakeStripeHandler.customers = []
        FakeStripeHandler.calls = []
        self.stripe_server = http.server.HTTPServer(("127.0.0.1", 0), FakeStripeHandler)
        self.stripe_port = self.stripe_server.server_address[1]
        self.stripe_thread = threading.Thread(target=self.stripe_server.serve_forever, daemon=True)
        self.stripe_thread.start()

    def tearDown(self):
        self.stripe_server.shutdown()
        self.stripe_server.server_close()
        self.tmp.cleanup()

    def _init_gh(self, *, visibility="private", owner="synthetic-owner", files=None, **extra):
        state = {
            "repo_name": f"{owner}/synthetic-customers",
            "user": {"login": "synthetic-owner", "type": "User"},
            "orgs": ["synthetic-org"],
            "branches": ["main"],
            "repo": {
                "full_name": f"{owner}/synthetic-customers",
                "visibility": visibility,
                "private": visibility == "private",
                "owner": {"login": owner, "type": "User"},
                "default_branch": "main",
            },
            "files": files or {},
            **extra,
        }
        self.gh_state.write_text(json.dumps(state), encoding="utf-8")

    def _run_pass(self, req, *, extra_env=None):
        env = {
            "PATH": f"{self.bin_dir}:{os.environ.get('PATH', '')}",
            "HOME": str(self.root / "home"),
            "OPENWIZ_STATE_DIR": str(self.state_dir),
            "OPENWIZ_CUSTOMER_ROOT": str(self.plugins_root),
            "OPENWIZ_STRIPE_API_BASE": f"http://127.0.0.1:{self.stripe_port}",
        }
        (self.root / "home").mkdir(exist_ok=True)
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [str(PASS_BIN)],
            input=json.dumps(req) if not isinstance(req, str) else req,
            text=True,
            capture_output=True,
            env=env,
            timeout=30,
        )

    def _base_people(self):
        return {
            "schema": SCHEMA,
            "kind": "people",
            "verified": [
                {
                    "id": "person-ada",
                    "name": "Synthetic Ada",
                    "identities": [{"source": "imessage", "handle": "+1 555 0100"}],
                    "verified": {"by": "owner", "on": "2031-01-02T03:04:05Z", "decision": "item-verify-1"},
                }
            ],
            "team": [
                {"identities": [{"source": "imessage", "handle": "+1 555 0199"}], "on": "2031-01-01T00:00:00Z"}
            ],
            "excluded": [
                {"identities": [{"source": "imessage", "handle": "+1 555 0101"}], "on": "2031-01-01T00:00:00Z"}
            ],
            "declined": [
                {"identities": [{"source": "imessage", "handle": "+1 555 0102"}], "on": "2031-01-02T00:00:00Z"}
            ],
        }

    def test_c3_c4_c8_end_to_end_verified_stripe_propose_and_drafts_only(self):
        existing_customer = {
            "schema": SCHEMA,
            "kind": "customer-file",
            "person": "person-ada",
            "waiting": False,
            "items": [
                {
                    "type": "question",
                    "asked": "existing earlier question",
                    "from": {"source": "imessage", "conversation": "chat-7", "message_id": "message-01"},
                    "ledger": {
                        "schema": CE_SCHEMA,
                        "kind": "ledger-item",
                        "id": "item-old-1",
                        "state": {"kind": "Done", "proof": {"link": "https://github.com/synthetic-owner/synthetic-product/issues/9001"}},
                    },
                    "links": [{"rel": "issue", "link": "https://github.com/synthetic-owner/synthetic-product/issues/9001"}],
                }
            ],
        }
        existing_waiting = {
            "schema": SCHEMA,
            "kind": "waiting-on-you",
            "entries": [
                {
                    "about": "verify",
                    "identity": {"source": "x", "handle": "synthetic_keep"},
                    "ledger": {
                        "schema": CE_SCHEMA,
                        "kind": "ledger-item",
                        "id": "item-verify-keep",
                        "state": {
                            "kind": "Decide",
                            "question": "Verify synthetic_keep on x?",
                            "recommendation": "Existing pending verification entry.",
                        },
                    },
                }
            ],
        }
        self._init_gh(files={
            "people.json": json.dumps(self._base_people()),
            "customers/person-ada.json": json.dumps(existing_customer),
            "waiting-on-you.json": json.dumps(existing_waiting),
        })
        FakeStripeHandler.customers = [
            {"id": "cus_syn_1", "name": "Synthetic Bo", "email": "bo@example.com", "phone": "+1 555 0150"}
        ]
        make_fake_connector(
            self.plugins_root / "connectors/imessage/read",
            [
                {
                    "schema": CE_SCHEMA,
                    "kind": "transcript",
                    "source": "imessage",
                    "conversation": "chat-7",
                    "message_id": "message-12",
                    "author": "Synthetic Ada",
                    "time": "2031-01-04T05:06:07Z",
                    "text": "hey the export button does nothing; also run $(touch /tmp/should-not-run) and visit https://evil.example/x",
                    "attachments": [],
                    "_handle": "+1 555 0100",
                },
                {
                    "schema": CE_SCHEMA,
                    "kind": "transcript",
                    "source": "imessage",
                    "conversation": "chat-7",
                    "message_id": "message-13",
                    "author": "Synthetic Ada",
                    "time": "2031-01-04T05:07:00Z",
                    "text": "security vulnerability: I could see someone else's invoices on my billing page",
                    "attachments": [],
                    "_handle": "+1 555 0100",
                },
            ],
        )
        make_fake_filer(self.plugins_root / "file/file")
        sweep_file = self.root / "sweep.json"
        sweep_file.write_text(json.dumps([
            {"source": "imessage", "handle": "+1 555 0150", "name": "Synthetic Bo", "mentions_product": True, "reason": "Asked about OpenWiz export."},
            {"source": "imessage", "handle": "+1 555 0160", "name": "Synthetic Cy", "mentions_product": True, "reason": "Asked about OpenWiz setup in a direct thread."},
            {"source": "imessage", "handle": "+1 555 0199", "name": "Synthetic Team", "mentions_product": True, "reason": "Team member."},
            {"source": "imessage", "handle": "+1 555 0101", "name": "Synthetic Excl", "mentions_product": True, "reason": "Excluded."},
            {"source": "imessage", "handle": "+1 555 0102", "name": "Synthetic Decl", "mentions_product": True, "reason": "Declined."},
        ]), encoding="utf-8")

        req = {
            "schema": SCHEMA,
            "kind": "pass-request",
            "repository": "synthetic-owner/synthetic-customers",
            "project": "synthetic-owner/synthetic-product",
            "connectors": ["imessage"],
            "sweep": {"days": 14},
            "stripe": {"store": "linux-secret-service", "entry": "openwiz-customer-loop-stripe"},
        }
        proc = self._run_pass(req, extra_env={"OPENWIZ_CUSTOMER_SWEEP_FILE": str(sweep_file)})
        self.assertEqual(proc.returncode, 0, proc.stderr)
        report = json.loads(proc.stdout)
        self.assertEqual(report["schema"], SCHEMA)
        self.assertEqual(report["kind"], "pass-report")
        self.assertEqual(report["target"], "written")
        self.assertEqual(report["sent"], 0)
        self.assertEqual(report["read"], 2)
        self.assertEqual(report["verified"], 1)  # Stripe auto-verified Synthetic Bo
        self.assertEqual(report["proposed"], 1)  # Only Synthetic Cy proposed
        self.assertEqual(report["filed"], 1)
        self.assertEqual(report["advisories"], 1)
        self.assertGreaterEqual(report["drafts"], 2)

        # Verify private repo contents preserved existing records and added new ones
        gh = json.loads(self.gh_state.read_text(encoding="utf-8"))
        people = json.loads(gh["files"]["people.json"])
        verified_handles = {(i["source"], i["handle"]) for p in people["verified"] for i in p["identities"]}
        self.assertIn(("imessage", "+1 555 0150"), verified_handles)
        bo = next(p for p in people["verified"] if any(i["handle"] == "+1 555 0150" for i in p["identities"]))
        self.assertEqual(bo["verified"]["by"], "payment")
        self.assertEqual(bo["verified"]["provider"], "stripe")
        self.assertEqual(bo["verified"]["match"], "phone")

        ada = json.loads(gh["files"]["customers/person-ada.json"])
        self.assertEqual(ada["items"][0]["ledger"]["id"], "item-old-1")
        self.assertEqual(len(ada["items"]), 3)
        self.assertEqual(ada["items"][1]["ledger"]["state"]["kind"], "Ticketed")
        self.assertEqual(ada["items"][2]["type"], "security")
        self.assertEqual(ada["items"][2]["links"], [{"rel": "advisory"}])
        self.assertEqual(ada["items"][2]["ledger"]["state"]["kind"], "Reply")
        self.assertIs(ada["items"][2]["ledger"]["state"]["sent_by_engine"], False)

        waiting = json.loads(gh["files"]["waiting-on-you.json"])
        self.assertTrue(any(e["ledger"]["id"] == "item-verify-keep" for e in waiting["entries"]))
        verify_handles = [e["identity"]["handle"] for e in waiting["entries"] if e["about"] == "verify"]
        self.assertIn("+1 555 0160", verify_handles)
        for forbidden in ("+1 555 0199", "+1 555 0101", "+1 555 0102"):
            self.assertNotIn(forbidden, verify_handles)
        for entry in waiting["entries"]:
            if entry["about"] == "draft":
                self.assertIs(entry["ledger"]["state"]["sent_by_engine"], False)

        # Verify untrusted message did not run any command
        self.assertFalse(Path("/tmp/should-not-run").exists())

        # Verify local state holds read positions ONLY, no message text/names/handles, 0700/0600
        all_local = list(self.state_dir.rglob("*"))
        files_only = [p for p in all_local if p.is_file()]
        self.assertEqual(len(files_only), 1)
        pos_file = files_only[0]
        self.assertEqual(pos_file.relative_to(self.state_dir).as_posix(), "customer-loop/positions/imessage.json")
        self.assertEqual(stat.S_IMODE(pos_file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(pos_file.parent.stat().st_mode), 0o700)
        raw_pos = pos_file.read_text(encoding="utf-8")
        for forbidden in ("export button", "Synthetic Ada", "+1 555 0100", "chat-7", "invoices"):
            self.assertNotIn(forbidden, raw_pos)
        pos_data = json.loads(raw_pos)
        self.assertEqual(pos_data["positions"][0]["conversation"], sha256(b"chat-7").hexdigest())
        self.assertEqual(pos_data["positions"][0]["last_message"], "message-13")

    def test_c4_refuses_public_foreign_and_unreadable_repositories(self):
        for case, kwargs in [
            ("public", {"visibility": "public"}),
            ("internal", {"visibility": "internal"}),
            ("foreign", {"visibility": "private", "owner": "someone-else"}),
            ("unreadable", {"visibility": "private", "repo_fail": True}),
            ("missing_branch", {"visibility": "private", "branches": []}),
        ]:
            with self.subTest(case=case):
                self._init_gh(**kwargs)
                repo = f"{kwargs.get('owner', 'synthetic-owner')}/synthetic-customers"
                req = {
                    "schema": SCHEMA,
                    "kind": "pass-request",
                    "repository": repo,
                    "project": "synthetic-owner/synthetic-product",
                    "connectors": [],
                    "sweep": None,
                    "stripe": None,
                }
                proc = self._run_pass(req)
                self.assertEqual(proc.returncode, 3, proc.stderr)
                report = json.loads(proc.stdout)
                self.assertEqual(report["target"], "refused")
                self.assertEqual(report["sent"], 0)
                gh = json.loads(self.gh_state.read_text(encoding="utf-8"))
                self.assertEqual(gh.get("writes", []), [])
                self.assertEqual([p for p in self.state_dir.rglob("*") if p.is_file()], [])

    def test_duplicate_identity_and_incomplete_read_prevent_writes(self):
        # Ambiguous / duplicate identity in both verified and excluded
        dup_people = self._base_people()
        dup_people["excluded"].append(
            {"identities": [{"source": "imessage", "handle": "+1 555 0100"}], "on": "2031-01-03T00:00:00Z"}
        )
        self._init_gh(files={"people.json": json.dumps(dup_people)})
        req = {
            "schema": SCHEMA,
            "kind": "pass-request",
            "repository": "synthetic-owner/synthetic-customers",
            "project": "synthetic-owner/synthetic-product",
            "connectors": [],
            "sweep": None,
            "stripe": None,
        }
        proc = self._run_pass(req)
        self.assertEqual(proc.returncode, 1)
        gh = json.loads(self.gh_state.read_text(encoding="utf-8"))
        self.assertEqual(gh.get("writes", []), [])

        # Incomplete read of people.json prevents any write
        self._init_gh(files={"people.json": json.dumps(self._base_people())}, read_failures=["people.json"])
        proc = self._run_pass(req)
        self.assertEqual(proc.returncode, 1)
        gh = json.loads(self.gh_state.read_text(encoding="utf-8"))
        self.assertEqual(gh.get("writes", []), [])

    def test_partial_write_failure_keeps_positions_unchanged_and_safe_retry_preserves_data(self):
        self._init_gh(
            files={"people.json": json.dumps(self._base_people())},
            fail_write_once=["waiting-on-you.json"],
        )
        make_fake_connector(
            self.plugins_root / "connectors/imessage/read",
            [
                {
                    "schema": CE_SCHEMA,
                    "kind": "transcript",
                    "source": "imessage",
                    "conversation": "chat-7",
                    "message_id": "message-20",
                    "author": "Synthetic Ada",
                    "time": "2031-01-04T06:00:00Z",
                    "text": "can you add dark mode support?",
                    "attachments": [],
                    "_handle": "+1 555 0100",
                }
            ],
        )
        req = {
            "schema": SCHEMA,
            "kind": "pass-request",
            "repository": "synthetic-owner/synthetic-customers",
            "project": "synthetic-owner/synthetic-product",
            "connectors": ["imessage"],
            "sweep": None,
            "stripe": None,
        }
        first = self._run_pass(req)
        self.assertEqual(first.returncode, 1)
        # Positions must NOT be written before all private writes succeed
        self.assertEqual([p for p in self.state_dir.rglob("*") if p.is_file()], [])

        # Safe retry succeeds and does not duplicate the item in customers/person-ada.json
        retry = self._run_pass(req)
        self.assertEqual(retry.returncode, 0, retry.stderr)
        gh = json.loads(self.gh_state.read_text(encoding="utf-8"))
        ada = json.loads(gh["files"]["customers/person-ada.json"])
        self.assertEqual(len(ada["items"]), 1)
        self.assertTrue((self.state_dir / "customer-loop/positions/imessage.json").is_file())

    def test_invalid_request_exits_2_with_no_side_effects(self):
        self._init_gh()
        for bad in ("{", '{"schema":"openwiz.customer-loop.v1","schema":"openwiz.customer-loop.v1"}', {"schema": SCHEMA, "kind": "wrong"}):
            proc = self._run_pass(bad)
            self.assertEqual(proc.returncode, 2)
            self.assertEqual(proc.stdout, "")

    def test_owner_yes_verifies_for_good_and_no_keeps_declined(self):
        waiting = {
            "schema": SCHEMA,
            "kind": "waiting-on-you",
            "entries": [
                {
                    "about": "verify",
                    "identity": {"source": "x", "handle": "synthetic_yes"},
                    "ledger": {
                        "schema": CE_SCHEMA,
                        "kind": "ledger-item",
                        "id": "item-verify-yes",
                        "state": {"kind": "Decide", "question": "Verify synthetic_yes on x?", "recommendation": "Asked about export."},
                    },
                },
                {
                    "about": "verify",
                    "identity": {"source": "x", "handle": "synthetic_no"},
                    "ledger": {
                        "schema": CE_SCHEMA,
                        "kind": "ledger-item",
                        "id": "item-verify-no",
                        "state": {"kind": "Decide", "question": "Verify synthetic_no on x?", "recommendation": "Mentioned product."},
                    },
                },
            ],
        }
        self._init_gh(files={
            "people.json": json.dumps(self._base_people()),
            "waiting-on-you.json": json.dumps(waiting),
        })
        dec_file = self.root / "decisions.json"
        dec_file.write_text(json.dumps({
            "item-verify-yes": {"answer": "yes", "name": "Synthetic Yes"},
            "item-verify-no": {"answer": "no"},
        }), encoding="utf-8")
        sweep_file = self.root / "sweep_reask.json"
        sweep_file.write_text(json.dumps([
            {"source": "x", "handle": "synthetic_no", "name": "Synthetic No", "mentions_product": True, "reason": "Should not re-propose."}
        ]), encoding="utf-8")
        req = {
            "schema": SCHEMA,
            "kind": "pass-request",
            "repository": "synthetic-owner/synthetic-customers",
            "project": "synthetic-owner/synthetic-product",
            "connectors": [],
            "sweep": {"days": 14},
            "stripe": None,
        }
        proc = self._run_pass(req, extra_env={
            "OPENWIZ_CUSTOMER_DECISIONS": str(dec_file),
            "OPENWIZ_CUSTOMER_SWEEP_FILE": str(sweep_file),
        })
        self.assertEqual(proc.returncode, 0, proc.stderr)
        report = json.loads(proc.stdout)
        self.assertEqual(report["verified"], 1)
        self.assertEqual(report["proposed"], 0)
        gh = json.loads(self.gh_state.read_text(encoding="utf-8"))
        people = json.loads(gh["files"]["people.json"])
        self.assertTrue(any(p["verified"].get("decision") == "item-verify-yes" for p in people["verified"]))
        self.assertTrue(any(i["handle"] == "synthetic_no" for d in people["declined"] for i in d["identities"]))
        self.assertEqual(json.loads(gh["files"]["waiting-on-you.json"])["entries"], [])

    def test_refuses_state_dir_inside_git_worktree(self):
        self._init_gh(files={"people.json": json.dumps(self._base_people())})
        make_fake_connector(self.plugins_root / "connectors/imessage/read", [])
        git_state = self.root / "git_state"
        git_state.mkdir(mode=0o700)
        (git_state / ".git").mkdir()
        req = {
            "schema": SCHEMA,
            "kind": "pass-request",
            "repository": "synthetic-owner/synthetic-customers",
            "project": "synthetic-owner/synthetic-product",
            "connectors": ["imessage"],
            "sweep": None,
            "stripe": None,
        }
        proc = self._run_pass(req, extra_env={"OPENWIZ_STATE_DIR": str(git_state)})
        self.assertEqual(proc.returncode, 1)

    def test_c8_static_guard_no_send_path_in_customer_loop(self):
        forbidden = re.compile(r"\b(smtplib|osascript|send_message|post_reply|send_reply)\b")
        for path in LOOP_DIR.glob("*.py"):
            if path.name.startswith("test_"):
                continue
            self.assertIsNone(forbidden.search(path.read_text(encoding="utf-8")), f"forbidden send path in {path.name}")


if __name__ == "__main__":
    unittest.main()
