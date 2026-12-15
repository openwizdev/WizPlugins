#!/usr/bin/env python3
import base64
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
FILER = HERE / "file"
SCHEMA = "openwiz.customer-loop.v1"
CE_SCHEMA = "openwiz.context-engine.v1"
LABEL_DESC = "A bug a user told the owner about, written in our own words; nothing identifies them"
PRIVATE_REPO = "synthetic-owner/synthetic-customers"
PROJECT_REPO = "synthetic-owner/synthetic-product"
OWNER_LOGIN = "synthetic-owner"

PEOPLE_DOC = {
    "schema": SCHEMA,
    "kind": "people",
    "verified": [
        {
            "id": "person-ada",
            "name": "Synthetic Ada",
            "identities": [{"source": "imessage", "handle": "+1 555 0100"}],
            "verified": {"by": "owner", "on": "2031-01-02T03:04:05Z", "decision": "item-verify-1"},
        },
        {
            "id": "person-bo",
            "name": "Synthetic Bo",
            "identities": [
                {"source": "email", "handle": "bo@example.com"},
                {"source": "x", "handle": "synthetic_bo"},
            ],
            "verified": {"by": "payment", "on": "2031-01-03T00:00:00Z", "provider": "stripe", "match": "email"},
        },
    ],
    "team": [],
    "excluded": [],
    "declined": [],
}

FAKE_GH = r'''#!/usr/bin/env python3
import base64, hashlib, json, os, sys
from pathlib import Path

state_path = Path(os.environ["FAKE_GH_STATE"])
state = json.loads(state_path.read_text(encoding="utf-8"))
args = sys.argv[1:]
token = os.environ.get("GH_TOKEN", "")
stdin_raw = sys.stdin.read() if not sys.stdin.isatty() else ""
payload = json.loads(stdin_raw) if stdin_raw.strip() else None

def save():
    state_path.write_text(json.dumps(state, indent=2), encoding="utf-8")

def blob_sha(data):
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()

if not args or args[0] != "api":
    state["calls"].append({"args": args, "token": token})
    save()
    sys.stderr.write("unexpected gh command\n")
    sys.exit(2)

method = "GET"
endpoint = None
i = 1
while i < len(args):
    a = args[i]
    if a in ("-X", "--method"):
        method = args[i + 1].upper()
        i += 2
    elif a in ("--input", "-H"):
        i += 2
    elif a.startswith("-"):
        i += 1
    else:
        endpoint = a
        i += 1

state["calls"].append({"method": method, "endpoint": endpoint, "token": token, "payload": payload})
save()

def fail(code, msg):
    sys.stderr.write(msg + "\n")
    sys.exit(code)

def out(obj):
    sys.stdout.write(json.dumps(obj))

if endpoint == "user":
    if state.get("fail_user"):
        fail(1, "HTTP 401")
    out({"login": state["owner_login"]})
    sys.exit(0)

if endpoint == "user/orgs":
    out([{"login": o} for o in state.get("owner_orgs", [])])
    sys.exit(0)

path, _, query = (endpoint or "").partition("?")
parts = path.split("/")
if len(parts) < 3 or parts[0] != "repos":
    fail(1, f"HTTP 404: {endpoint}")
repo = f"{parts[1]}/{parts[2]}"
rest = "/".join(parts[3:])

if rest == "":
    meta = state["repos"].get(repo)
    if not meta:
        fail(1, "HTTP 404: Not Found")
    out(meta)
    sys.exit(0)

if rest.startswith("branches/"):
    branch = rest.split("/", 1)[1]
    meta = state["repos"].get(repo, {})
    if meta.get("default_branch") == branch and not state.get("missing_branch"):
        out({"name": branch})
        sys.exit(0)
    fail(1, "HTTP 404: Branch not found")

if rest.startswith("contents/"):
    file_path = rest.split("/", 1)[1]
    files = state["files"].setdefault(repo, {})
    if method == "GET":
        raw_b64 = files.get(file_path)
        if raw_b64 is None:
            fail(1, "HTTP 404: Not Found")
        raw = base64.b64decode(raw_b64)
        out({"type": "file", "sha": blob_sha(raw), "encoding": "base64", "content": raw_b64})
        sys.exit(0)
    if method == "PUT":
        if file_path in state.get("fail_put_once", []):
            state["fail_put_once"].remove(file_path)
            save()
            fail(1, "HTTP 500: temporary write failure")
        cur_b64 = files.get(file_path)
        if cur_b64 is not None and payload.get("sha") != blob_sha(base64.b64decode(cur_b64)):
            fail(1, "HTTP 409: sha mismatch")
        files[file_path] = payload["content"]
        raw = base64.b64decode(payload["content"])
        save()
        out({"content": {"sha": blob_sha(raw)}})
        sys.exit(0)

if rest == "labels/from-a-user" and method == "GET":
    lbl = state["labels"].get(repo, {}).get("from-a-user")
    if not lbl:
        fail(1, "HTTP 404: Not Found")
    out(lbl)
    sys.exit(0)

if rest == "labels" and method == "POST":
    state["labels"].setdefault(repo, {})[payload["name"]] = {
        "name": payload["name"],
        "description": payload.get("description", ""),
    }
    if state.get("drop_label_create"):
        state["drop_label_create"] = False
        save()
        sys.stdout.write("{broken")
        sys.exit(0)
    save()
    out(state["labels"][repo][payload["name"]])
    sys.exit(0)

if rest == "issues" and method == "GET":
    if state.get("truncate_issues"):
        sys.stdout.write("[{broken")
        sys.exit(0)
    out(state["issues"].get(repo, []))
    sys.exit(0)

if rest == "issues" and method == "POST":
    items = state["issues"].setdefault(repo, [])
    num = state.get("next_issue", 9110)
    state["next_issue"] = num + 1
    created = {
        "number": num,
        "html_url": f"https://github.com/{repo}/issues/{num}",
        "title": payload["title"],
        "body": payload["body"],
        "labels": [{"name": n} for n in payload.get("labels", [])],
        "milestone": payload.get("milestone"),
        "state": "open",
    }
    items.append(created)
    if state.get("drop_issue_create"):
        state["drop_issue_create"] = False
        save()
        sys.stdout.write("")
        sys.exit(0)
    save()
    out(created)
    sys.exit(0)

if rest.startswith("issues/") and method == "GET":
    num = int(rest.split("/", 1)[1])
    for it in state["issues"].get(repo, []):
        if it["number"] == num:
            out(it)
            sys.exit(0)
    fail(1, "HTTP 404: Not Found")

if rest == "security-advisories" and method == "GET":
    out(state["advisories"].get(repo, []))
    sys.exit(0)

if rest == "security-advisories/reports" and method == "POST":
    advs = state["advisories"].setdefault(repo, [])
    ghsa = f"GHSA-0000-0000-{len(advs) + 1:04d}"
    created = {
        "ghsa_id": ghsa,
        "summary": payload["summary"],
        "description": payload["description"],
        "state": "triage",
    }
    advs.append(created)
    if state.get("drop_advisory_create"):
        state["drop_advisory_create"] = False
        save()
        sys.stdout.write("{cut")
        sys.exit(0)
    save()
    out(created)
    sys.exit(0)

if rest.startswith("security-advisories/") and method == "GET":
    ghsa = rest.split("/", 1)[1]
    for adv in state["advisories"].get(repo, []):
        if adv["ghsa_id"] == ghsa:
            out(adv)
            sys.exit(0)
    fail(1, "HTTP 404: Not Found")

fail(1, f"HTTP 404: unhandled {method} {endpoint}")
'''

FAKE_TOKEN_SERVICE = r'''#!/usr/bin/env python3
import base64, json, os, subprocess, sys, time
from pathlib import Path

mode = os.environ.get("FAKE_TS_MODE", "mint")
req = json.loads(sys.stdin.read())
if mode == "refuse":
    sys.stdout.write(json.dumps({
        "schema": "openwiz.token-service.v1",
        "kind": "refusal",
        "refusal": "not-installed",
        "message": "Token refused: a repository is not in the App's installation.",
    }) + "\n")
    sys.exit(3)
if mode == "bad":
    sys.stdout.write("not json\n")
    sys.exit(0)
token = os.environ.get("FAKE_APP_TOKEN", "syn_app_token_value").encode("utf-8")
pub = req["answer_key"].encode("ascii")
pub_path = Path(os.environ["FAKE_TS_DIR"]) / "pub.pem"
pub_path.write_bytes(pub)
enc = subprocess.run(
    ["/usr/bin/openssl", "pkeyutl", "-encrypt", "-pubin", "-inkey", str(pub_path),
     "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256",
     "-pkeyopt", "rsa_mgf1_md:sha256"],
    input=token, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True,
).stdout
sys.stdout.write(json.dumps({
    "schema": "openwiz.token-service.v1",
    "kind": "answer",
    "sealed_token": base64.b64encode(enc).decode("ascii"),
    "expires_at": int(time.time()) + 1800,
    "repositories": req["repositories"],
    "permissions": req["permissions"],
}) + "\n")
'''


def git_blob(raw_bytes):
    return hashlib.sha1(b"blob %d\0" % len(raw_bytes) + raw_bytes).hexdigest()


def encode_json(obj):
    raw = (json.dumps(obj, indent=2) + "\n").encode("utf-8")
    return base64.b64encode(raw).decode("ascii"), git_blob(raw)


def base_bug_item(people_blob, **overrides):
    item = {
        "schema": SCHEMA,
        "kind": "bug-item",
        "item": "item-bug-1",
        "person": "person-ada",
        "project": PROJECT_REPO,
        "asked": "hey the export button does nothing when I tap it on settings, tried twice",
        "security": "no",
        "draft": {
            "title": "The export button on the settings page does nothing",
            "body": (
                "What goes wrong: pressing Export on the settings page does nothing; no file is made and no error shows.\n\n"
                "What was expected: a file is saved, or an error says why not.\n\n"
                "How to see it: open the settings page and press Export."
            ),
            "labels": ["from-a-user"],
        },
        "hold": {"first": False, "owner_yes": None},
        "verified_literals": [
            {"person": "person-ada", "literals": ["Synthetic Ada", "+1 555 0100"]},
            {"person": "person-bo", "literals": ["Synthetic Bo", "bo@example.com", "synthetic_bo"]},
        ],
        "people_file": {
            "repository": PRIVATE_REPO,
            "path": "people.json",
            "blob": people_blob,
            "verified": 2,
        },
    }
    item.update(overrides)
    return item


class FilerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.gh = self.bin / "gh"
        self.gh.write_text(FAKE_GH, encoding="utf-8")
        self.gh.chmod(0o755)
        self.ts = self.root / "token-service.py"
        self.ts.write_text(FAKE_TOKEN_SERVICE, encoding="utf-8")
        self.ts.chmod(0o755)
        self.literals_file = self.root / "literals.txt"
        self.literals_file.write_text("SyntheticOwnerSecret\nSyntheticHostMarker\n", encoding="utf-8")
        self.state_path = self.root / "gh-state.json"

        people_b64, self.people_blob = encode_json(PEOPLE_DOC)
        existing_customer, _ = encode_json({
            "schema": SCHEMA,
            "kind": "customer-file",
            "person": "person-ada",
            "waiting": True,
            "items": [{
                "type": "question",
                "asked": "does dark mode work",
                "from": {"source": "imessage", "conversation": "chat-7", "message_id": "message-1"},
                "ledger": {
                    "schema": CE_SCHEMA,
                    "kind": "ledger-item",
                    "id": "item-old-1",
                    "state": {"kind": "Reply", "draft": "Yes it does.", "approval": "pending", "sent_by_engine": False},
                },
                "links": [],
            }],
        })
        existing_waiting, _ = encode_json({
            "schema": SCHEMA,
            "kind": "waiting-on-you",
            "entries": [{
                "about": "verify",
                "identity": {"source": "x", "handle": "synthetic_cy"},
                "ledger": {
                    "schema": CE_SCHEMA,
                    "kind": "ledger-item",
                    "id": "item-verify-keep",
                    "state": {"kind": "Decide", "question": "Verify synthetic_cy on X?", "recommendation": "Asked about export."},
                },
            }],
        })
        self.write_state({
            "owner_login": OWNER_LOGIN,
            "owner_orgs": [],
            "repos": {
                PRIVATE_REPO: {
                    "visibility": "private",
                    "private": True,
                    "owner": {"login": OWNER_LOGIN, "type": "User"},
                    "default_branch": "main",
                },
                PROJECT_REPO: {
                    "visibility": "public",
                    "private": False,
                    "owner": {"login": OWNER_LOGIN, "type": "User"},
                    "default_branch": "main",
                },
            },
            "files": {
                PRIVATE_REPO: {
                    "people.json": people_b64,
                    "customers/person-ada.json": existing_customer,
                    "waiting-on-you.json": existing_waiting,
                }
            },
            "labels": {PROJECT_REPO: {}},
            "issues": {PROJECT_REPO: []},
            "advisories": {PROJECT_REPO: []},
            "calls": [],
            "next_issue": 9110,
        })

    def tearDown(self):
        self.tmp.cleanup()

    def write_state(self, data):
        self.state_path.write_text(json.dumps(data, indent=2), encoding="utf-8")

    def read_state(self):
        return json.loads(self.state_path.read_text(encoding="utf-8"))

    def read_private_file(self, path):
        raw_b64 = self.read_state()["files"][PRIVATE_REPO][path]
        return json.loads(base64.b64decode(raw_b64).decode("utf-8"))

    def run_filer(self, payload, extra_env=None, args=()):
        env = {
            "PATH": f"{self.bin}:{os.environ.get('PATH', '')}",
            "HOME": str(self.root),
            "FAKE_GH_STATE": str(self.state_path),
            "OPENWIZ_PRIVACY_LITERALS": str(self.literals_file),
        }
        if extra_env:
            env.update(extra_env)
        stdin_text = payload if isinstance(payload, str) else json.dumps(payload)
        proc = subprocess.run(
            [str(FILER), *args],
            input=stdin_text,
            text=True,
            capture_output=True,
            env=env,
            timeout=30,
        )
        records = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        return proc, records

    def test_clean_draft_files_one_issue_creates_label_once_and_preserves_private_data(self):
        proc, recs = self.run_filer(base_bug_item(self.people_blob))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual([r["kind"] for r in recs], ["privacy-gate", "filing-result"])
        self.assertEqual(recs[0]["result"], {"outcome": "passed"})
        self.assertEqual(recs[0]["literals"], {"owner_list": True, "people": 2})
        res = recs[1]
        self.assertEqual(res["outcome"], "filed")
        self.assertEqual(res["route"], "issue")
        self.assertTrue(res["label_created"])
        self.assertEqual(res["identity"], {"as": "owner", "login": OWNER_LOGIN})
        issue_url = f"https://github.com/{PROJECT_REPO}/issues/9110"
        self.assertEqual(res["issue"], issue_url)

        st = self.read_state()
        self.assertEqual(st["labels"][PROJECT_REPO]["from-a-user"]["description"], LABEL_DESC)
        self.assertEqual(len(st["issues"][PROJECT_REPO]), 1)
        created = st["issues"][PROJECT_REPO][0]
        self.assertEqual([l["name"] for l in created["labels"]], ["from-a-user"])
        self.assertIsNone(created["milestone"])
        self.assertNotIn("Synthetic Ada", created["title"] + created["body"])

        cfile = self.read_private_file("customers/person-ada.json")
        ids = [it["ledger"]["id"] for it in cfile["items"]]
        self.assertIn("item-old-1", ids)
        self.assertIn("item-bug-1", ids)
        bug_entry = next(it for it in cfile["items"] if it["ledger"]["id"] == "item-bug-1")
        self.assertEqual(bug_entry["ledger"]["state"], {"kind": "Ticketed", "issue": issue_url})
        self.assertEqual(bug_entry["links"], [{"rel": "issue", "link": issue_url}])

        waiting = self.read_private_file("waiting-on-you.json")
        self.assertTrue(any(e["ledger"]["id"] == "item-verify-keep" for e in waiting["entries"]))
        drafts = [e for e in waiting["entries"] if e["about"] == "draft" and e["person"] == "person-ada"]
        self.assertEqual(len(drafts), 1)
        self.assertFalse(drafts[0]["ledger"]["state"]["sent_by_engine"])
        self.assertEqual(drafts[0]["ledger"]["state"]["approval"], "pending")
        self.assertIn("you can watch it here; it will close when the fix ships", drafts[0]["ledger"]["state"]["draft"].lower())
        self.assertIn(issue_url, drafts[0]["ledger"]["state"]["draft"])

        second = base_bug_item(
            self.people_blob,
            item="item-bug-2",
            asked="the theme switcher freezes on the profile screen",
            draft={
                "title": "Theme switcher freezes on the profile screen",
                "body": "What goes wrong: toggling theme on profile freezes the screen.\n\nExpected: theme changes right away.",
                "labels": ["from-a-user"],
            },
        )
        proc2, recs2 = self.run_filer(second)
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        self.assertFalse(recs2[-1]["label_created"])
        label_posts = [c for c in self.read_state()["calls"] if c.get("method") == "POST" and c.get("endpoint") == f"repos/{PROJECT_REPO}/labels"]
        self.assertEqual(len(label_posts), 1)

    def test_matching_open_issue_links_without_filing_and_ambiguous_match_prevents_writes(self):
        st = self.read_state()
        existing_url = f"https://github.com/{PROJECT_REPO}/issues/9001"
        st["issues"][PROJECT_REPO] = [{
            "number": 9001,
            "html_url": existing_url,
            "title": "The export button on the settings page does nothing",
            "body": "Existing report.",
            "labels": [{"name": "from-a-user"}],
            "milestone": None,
            "state": "open",
        }]
        self.write_state(st)

        proc, recs = self.run_filer(base_bug_item(self.people_blob))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(recs[-1]["outcome"], "linked")
        self.assertEqual(recs[-1]["issue"], existing_url)
        issue_posts = [c for c in self.read_state()["calls"] if c.get("method") == "POST" and c.get("endpoint", "").endswith("/issues")]
        self.assertEqual(issue_posts, [])

        st2 = self.read_state()
        st2["issues"][PROJECT_REPO].append({
            "number": 9002,
            "html_url": f"https://github.com/{PROJECT_REPO}/issues/9002",
            "title": "Export button on settings page does nothing",
            "body": "Second report.",
            "labels": [],
            "milestone": None,
            "state": "open",
        })
        st2["calls"] = []
        self.write_state(st2)
        proc2, recs2 = self.run_filer(base_bug_item(self.people_blob, item="item-bug-ambig"))
        self.assertEqual(proc2.returncode, 1)
        self.assertEqual(recs2, [])
        writes = [c for c in self.read_state()["calls"] if c.get("method") in ("POST", "PUT")]
        self.assertEqual(writes, [])

    def test_privacy_gate_refuses_planted_literals_copied_sentences_and_unavailable_lists(self):
        cases = [
            ("name", {"title": "Synthetic Bo sees export button fail"}, "person-literal", "title", 1),
            ("phone", {"body": "Line one.\n\nCall +1 555 0100 for details."}, "person-literal", "body", 3),
            ("phone-reformatted", {"body": "Line one.\nContact 555-0100."}, "person-literal", "body", 2),
            ("handle", {"body": "Reported by @synthetic_bo on settings."}, "person-literal", "body", 1),
            ("email", {"body": "Reply to bo@example.com about export."}, "person-literal", "body", 1),
            ("owner-literal", {"body": "Seen on SyntheticOwnerSecret setup."}, "T3", "body", 1),
            ("t1-thread", {"body": "From " + "thr_" + "abc999 in chat."}, "T1", "body", 1),
            ("t2-quote", {"body": "Ja" + 'ke: "ship it now"'}, "T2", "body", 1),
            ("copied-sentence", {"body": "What goes wrong:\nhey the export button does nothing when I tap it on settings, tried twice"}, "copied-sentence", "body", 2),
        ]
        for label, patch, exp_rule, exp_field, exp_line in cases:
            with self.subTest(case=label):
                bug = base_bug_item(self.people_blob, item=f"item-ref-{label}")
                bug["draft"] = dict(bug["draft"], **patch)
                proc, recs = self.run_filer(bug)
                self.assertEqual(proc.returncode, 7, f"{label}: {proc.stderr}")
                self.assertEqual([r["kind"] for r in recs], ["privacy-gate", "filing-result"])
                self.assertEqual(recs[0]["result"], {
                    "outcome": "refused",
                    "refusal": {"rule": exp_rule, "field": exp_field, "line": exp_line},
                })
                self.assertEqual(recs[1]["outcome"], "refused")
                self.assertEqual(recs[1]["gate"], {"rule": exp_rule, "field": exp_field, "line": exp_line})
                for secret in ("Synthetic Bo", "+1 555 0100", "555-0100", "synthetic_bo", "bo@example.com", "SyntheticOwnerSecret"):
                    self.assertNotIn(secret, proc.stdout + proc.stderr)
                self.assertEqual(self.read_state()["issues"][PROJECT_REPO], [])

        proc, recs = self.run_filer(
            base_bug_item(self.people_blob, item="item-unavail-owner"),
            extra_env={"OPENWIZ_PRIVACY_LITERALS": str(self.root / "missing.txt")},
        )
        self.assertEqual(proc.returncode, 7)
        self.assertIsNone(recs[0]["literals"])
        self.assertEqual(recs[0]["result"]["refusal"], {"rule": "literals-unavailable"})
        self.assertEqual(recs[1]["gate"], {"rule": "literals-unavailable"})

        partial = base_bug_item(self.people_blob, item="item-unavail-partial")
        partial["verified_literals"] = partial["verified_literals"][:1]
        proc2, recs2 = self.run_filer(partial)
        self.assertEqual(proc2.returncode, 7)
        self.assertEqual(recs2[1]["gate"], {"rule": "literals-unavailable"})

        st = self.read_state()
        st["repos"][PRIVATE_REPO]["visibility"] = "public"
        st["repos"][PRIVATE_REPO]["private"] = False
        st["calls"] = []
        self.write_state(st)
        proc3, recs3 = self.run_filer(base_bug_item(self.people_blob, item="item-unavail-public"))
        self.assertEqual(proc3.returncode, 7)
        self.assertEqual(recs3[1]["gate"], {"rule": "literals-unavailable"})
        self.assertEqual([c for c in self.read_state()["calls"] if c.get("method") in ("POST", "PUT")], [])

    def test_first_issue_hold_waits_for_exact_owner_yes_digest(self):
        bug = base_bug_item(self.people_blob, hold={"first": True, "owner_yes": None})
        proc, recs = self.run_filer(bug)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(recs[-1]["outcome"], "held")
        self.assertEqual(self.read_state()["issues"][PROJECT_REPO], [])
        waiting = self.read_private_file("waiting-on-you.json")
        held_entries = [e for e in waiting["entries"] if e["about"] == "first-issue" and e["item"] == "item-bug-1"]
        self.assertEqual(len(held_entries), 1)
        self.assertEqual(held_entries[0]["draft"], bug["draft"])
        self.assertEqual(held_entries[0]["ledger"]["id"], recs[-1]["decide"])

        wrong = base_bug_item(self.people_blob, hold={"first": True, "owner_yes": "0" * 64})
        proc2, recs2 = self.run_filer(wrong)
        self.assertEqual(proc2.returncode, 0)
        self.assertEqual(recs2[-1]["outcome"], "held")
        self.assertEqual(self.read_state()["issues"][PROJECT_REPO], [])

        digest = hashlib.sha256((bug["draft"]["title"] + "\n" + bug["draft"]["body"]).encode("utf-8")).hexdigest()
        approved = base_bug_item(self.people_blob, hold={"first": True, "owner_yes": digest})
        proc3, recs3 = self.run_filer(approved)
        self.assertEqual(proc3.returncode, 0, proc3.stderr)
        self.assertEqual(recs3[-1]["outcome"], "filed")
        self.assertEqual(len(self.read_state()["issues"][PROJECT_REPO]), 1)

    def test_security_and_unsure_route_to_private_advisory_never_issue(self):
        for sec in ("yes", "unsure"):
            with self.subTest(security=sec):
                bug = base_bug_item(
                    self.people_blob,
                    item=f"item-sec-{sec}",
                    security=sec,
                    asked="I could see someone else's invoices on my billing page this morning",
                    draft={
                        "title": f"One account can see another account's invoices ({sec})",
                        "body": "A signed-in account was shown invoices belonging to another account.\n\nExpected: isolation.",
                        "labels": ["from-a-user"],
                    },
                    hold={"first": True, "owner_yes": None},
                )
                proc, recs = self.run_filer(bug, extra_env={
                    "OPENWIZ_TOKEN_SERVICE": str(self.ts),
                    "OPENWIZ_TOKEN_SERVICE_ROUTE": "local",
                    "FAKE_TS_DIR": str(self.root),
                    "FAKE_APP_TOKEN": "syn_app_token_secret",
                })
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual([r["kind"] for r in recs], ["privacy-gate", "security-route", "filing-result"])
                self.assertEqual(recs[1]["route"], "advisory")
                self.assertEqual(recs[2]["outcome"], "filed")
                self.assertEqual(recs[2]["route"], "advisory")
                self.assertEqual(recs[2]["identity"], {"as": "owner", "login": OWNER_LOGIN})
                self.assertNotIn("issue", recs[2])
                self.assertNotIn("GHSA-", proc.stdout + proc.stderr)
                self.assertEqual(self.read_state()["issues"][PROJECT_REPO], [])

                cfile = self.read_private_file("customers/person-ada.json")
                sec_item = next(it for it in cfile["items"] if it["ledger"]["id"] == f"item-sec-{sec}")
                self.assertEqual(sec_item["type"], "security")
                self.assertEqual(sec_item["links"], [{"rel": "advisory"}])
                self.assertEqual(sec_item["ledger"]["state"]["kind"], "Reply")
                self.assertFalse(sec_item["ledger"]["state"]["sent_by_engine"])

        bad_sec = base_bug_item(self.people_blob, item="item-sec-leak", security="yes")
        bad_sec["draft"] = dict(bad_sec["draft"], title="Synthetic Ada saw another account's billing data")
        proc_bad, recs_bad = self.run_filer(bad_sec)
        self.assertEqual(proc_bad.returncode, 7)
        self.assertEqual(recs_bad[-1]["outcome"], "refused")

    def test_identity_app_first_and_owner_fallback_without_prompting(self):
        app_token = "syn_app_token_999"
        proc, recs = self.run_filer(base_bug_item(self.people_blob), extra_env={
            "OPENWIZ_TOKEN_SERVICE": str(self.ts),
            "OPENWIZ_TOKEN_SERVICE_ROUTE": "local",
            "FAKE_TS_DIR": str(self.root),
            "FAKE_APP_TOKEN": app_token,
        })
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(recs[-1]["identity"], {"as": "app", "login": "openwiz[bot]"})
        self.assertNotIn(app_token, proc.stdout + proc.stderr)
        issue_posts = [c for c in self.read_state()["calls"] if c.get("method") == "POST" and c.get("endpoint") == f"repos/{PROJECT_REPO}/issues"]
        self.assertEqual(issue_posts[0]["token"], app_token)

        bug2 = base_bug_item(
            self.people_blob,
            item="item-bug-fb",
            asked="the sidebar toggle stays stuck after reload",
            draft={
                "title": "Sidebar toggle stays stuck after reload",
                "body": "What goes wrong: sidebar toggle stops responding after reload.\n\nExpected: toggle works.",
                "labels": ["from-a-user"],
            },
        )
        proc2, recs2 = self.run_filer(bug2, extra_env={
            "OPENWIZ_TOKEN_SERVICE": str(self.ts),
            "OPENWIZ_TOKEN_SERVICE_ROUTE": "local",
            "FAKE_TS_MODE": "refuse",
        })
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        self.assertEqual(recs2[-1]["identity"], {"as": "owner", "login": OWNER_LOGIN})
        self.assertIn("openwiz: no openwiz[bot] token (not-installed); using the owner's GitHub account", proc2.stderr)
        self.assertFalse(any("auth" in (c.get("args") or []) for c in self.read_state()["calls"]))

    def test_lost_create_response_reconciles_by_read_and_partial_write_retries_safely(self):
        st0 = self.read_state()
        st0["drop_label_create"] = True
        self.write_state(st0)
        p_lbl1, r_lbl1 = self.run_filer(base_bug_item(self.people_blob, item="item-lbl-retry"))
        self.assertEqual(p_lbl1.returncode, 8, p_lbl1.stderr)
        self.assertEqual(r_lbl1[-1]["route"], "label")
        self.assertEqual(r_lbl1[-1]["reconcile"], "read")
        p_lbl2, r_lbl2 = self.run_filer(base_bug_item(self.people_blob, item="item-lbl-retry"))
        self.assertEqual(p_lbl2.returncode, 0, p_lbl2.stderr)
        self.assertFalse(r_lbl2[-1]["label_created"])
        lbl_posts = [c for c in self.read_state()["calls"] if c.get("method") == "POST" and c.get("endpoint") == f"repos/{PROJECT_REPO}/labels"]
        self.assertEqual(len(lbl_posts), 1)

        st = self.read_state()
        st["drop_issue_create"] = True
        st["issues"][PROJECT_REPO] = []
        st["calls"] = []
        self.write_state(st)
        bug = base_bug_item(self.people_blob)
        proc1, recs1 = self.run_filer(bug)
        self.assertEqual(proc1.returncode, 8, proc1.stderr)
        self.assertEqual(recs1[-1]["outcome"], "uncertain")
        self.assertEqual(recs1[-1]["route"], "issue")
        self.assertEqual(recs1[-1]["reconcile"], "read")

        st2 = self.read_state()
        st2["fail_put_once"] = ["waiting-on-you.json"]
        self.write_state(st2)
        proc2, _ = self.run_filer(bug)
        self.assertEqual(proc2.returncode, 1)
        proc3, recs3 = self.run_filer(bug)
        self.assertEqual(proc3.returncode, 0, proc3.stderr)
        self.assertEqual(recs3[-1]["outcome"], "linked")
        issue_posts = [c for c in self.read_state()["calls"] if c.get("method") == "POST" and c.get("endpoint") == f"repos/{PROJECT_REPO}/issues"]
        self.assertEqual(len(issue_posts), 1)
        waiting = self.read_private_file("waiting-on-you.json")
        self.assertEqual(len([e for e in waiting["entries"] if e["ledger"]["id"] == "item-bug-1-link"]), 1)
        self.assertEqual(len([e for e in waiting["entries"] if e["ledger"]["id"] == "item-verify-keep"]), 1)

        st3 = self.read_state()
        st3["drop_advisory_create"] = True
        self.write_state(st3)
        sec_bug = base_bug_item(
            self.people_blob,
            item="item-sec-retry",
            security="yes",
            asked="cross account session leak on refresh",
            draft={
                "title": "Session refresh exposes another account",
                "body": "Refreshing a session returned another account's profile.\n\nExpected: own profile only.",
                "labels": ["from-a-user"],
            },
        )
        p_sec1, r_sec1 = self.run_filer(sec_bug)
        self.assertEqual(p_sec1.returncode, 8)
        self.assertEqual(r_sec1[-1]["route"], "advisory")
        p_sec2, r_sec2 = self.run_filer(sec_bug)
        self.assertEqual(p_sec2.returncode, 0, p_sec2.stderr)
        self.assertEqual(r_sec2[-1]["outcome"], "filed")
        adv_posts = [c for c in self.read_state()["calls"] if c.get("method") == "POST" and c.get("endpoint") == f"repos/{PROJECT_REPO}/security-advisories/reports"]
        self.assertEqual(len(adv_posts), 1)

    def test_boundaries_invalid_input_incomplete_read_and_no_send_path(self):
        for label, raw, args in [
            ("extra-arg", json.dumps(base_bug_item(self.people_blob)), ("--extra",)),
            ("duplicate-key", '{"schema":"openwiz.customer-loop.v1","schema":"openwiz.customer-loop.v1"}', ()),
            ("bad-label", json.dumps(base_bug_item(self.people_blob, draft={
                "title": "T", "body": "B", "labels": ["bug"]
            })), ()),
        ]:
            with self.subTest(invalid=label):
                proc, recs = self.run_filer(raw, args=args)
                self.assertEqual(proc.returncode, 2)
                self.assertEqual(recs, [])

        st = self.read_state()
        st["truncate_issues"] = True
        st["calls"] = []
        self.write_state(st)
        proc, recs = self.run_filer(base_bug_item(self.people_blob))
        self.assertEqual(proc.returncode, 1)
        self.assertEqual([c for c in self.read_state()["calls"] if c.get("method") in ("POST", "PUT")], [])

        source = (HERE / "filer.py").read_text(encoding="utf-8") + (HERE / "file").read_text(encoding="utf-8")
        for forbidden in ("osascript", "smtplib", "sendmail", "urllib.request", "http.client", "auth\", \"login"):
            self.assertNotIn(forbidden, source)
        self.assertEqual(stat.S_IMODE(FILER.stat().st_mode) & 0o111, 0o111)

    def test_word_boundary_person_literal_matching_avoids_ordinary_word_false_positives(self):
        people_doc = copy.deepcopy(PEOPLE_DOC)
        people_doc["verified"].append({
            "id": "person-ed",
            "name": "Ed",
            "identities": [
                {"source": "x", "handle": "sam"},
                {"source": "linkedin", "handle": "@eve"},
                {"source": "x", "handle": "ava"},
            ],
            "verified": {"by": "owner", "on": "2031-01-04T00:00:00Z", "decision": "item-verify-ed"},
        })
        people_b64, people_blob = encode_json(people_doc)
        st = self.read_state()
        st["files"][PRIVATE_REPO]["people.json"] = people_b64
        self.write_state(st)

        verified_lits = [
            {"person": "person-ada", "literals": ["Synthetic Ada", "+1 555 0100"]},
            {"person": "person-bo", "literals": ["Synthetic Bo", "bo@example.com", "synthetic_bo"]},
            {"person": "person-ed", "literals": ["Ed", "sam", "@eve", "ava"]},
        ]
        pf = {"repository": PRIVATE_REPO, "path": "people.json", "blob": people_blob, "verified": 3}

        clean_bug = base_bug_item(
            people_blob,
            item="item-r1-clean",
            verified_literals=verified_lits,
            people_file=pf,
            draft={
                "title": "Export button failed on same available settings page",
                "body": (
                    "What goes wrong: every export attempt failed and never saved a file.\n\n"
                    "What was expected: a file is saved or robo@example.com sees an error.\n\n"
                    "How to see it: open settings and press Export."
                ),
                "labels": ["from-a-user"],
            },
        )
        proc, recs = self.run_filer(clean_bug)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(recs[0]["result"], {"outcome": "passed"})
        self.assertEqual(recs[1]["outcome"], "filed")

        refused_cases = [
            ("possessive-name", {"body": "Line one.\n\nEd's steps trigger the export error."}, "person-literal", "body", 3),
            ("title-name", {"title": "Ed saw export button fail"}, "person-literal", "title", 1),
            ("at-handle-exact", {"body": "Reported by @sam on settings."}, "person-literal", "body", 1),
            ("at-prefixed-stripped", {"body": "Mentioned by eve on settings."}, "person-literal", "body", 1),
            ("at-handle-prefix-not-person", {"body": "Reported by @sample on settings."}, "T3", "body", 1),
        ]
        for label, patch, exp_rule, exp_field, exp_line in refused_cases:
            with self.subTest(case=label):
                bug = base_bug_item(
                    people_blob,
                    item=f"item-r1-{label}",
                    verified_literals=verified_lits,
                    people_file=pf,
                )
                bug["draft"] = dict(bug["draft"], **patch)
                p_ref, r_ref = self.run_filer(bug)
                self.assertEqual(p_ref.returncode, 7, f"{label}: {p_ref.stderr}")
                self.assertEqual(r_ref[0]["result"], {
                    "outcome": "refused",
                    "refusal": {"rule": exp_rule, "field": exp_field, "line": exp_line},
                })

    def test_duplicate_matching_requires_exact_title_body_or_content_word_set(self):
        st = self.read_state()
        st["issues"][PROJECT_REPO] = [
            {
                "number": 77,
                "html_url": f"https://github.com/{PROJECT_REPO}/issues/77",
                "title": "Export to PDF fails with an error on large files",
                "body": "Exporting large files to PDF returns an error.",
                "labels": [{"name": "from-a-user"}],
                "milestone": None,
                "state": "open",
            },
            {
                "number": 78,
                "html_url": f"https://github.com/{PROJECT_REPO}/issues/78",
                "title": "X login fails on settings page",
                "body": "Signing in to X fails from settings.",
                "labels": [{"name": "from-a-user"}],
                "milestone": None,
                "state": "open",
            },
        ]
        self.write_state(st)

        csv_bug = base_bug_item(
            self.people_blob,
            item="item-r2-csv",
            asked="exporting a big spreadsheet to csv errors out",
            draft={
                "title": "Export to CSV fails with an error on large files",
                "body": "Exporting large files to CSV returns an error.",
                "labels": ["from-a-user"],
            },
        )
        p_csv, r_csv = self.run_filer(csv_bug)
        self.assertEqual(p_csv.returncode, 0, p_csv.stderr)
        self.assertEqual(r_csv[-1]["outcome"], "filed")
        self.assertEqual(len(self.read_state()["issues"][PROJECT_REPO]), 3)

        superset_bug = base_bug_item(
            self.people_blob,
            item="item-r2-superset",
            asked="big files fail during export with timeout",
            draft={
                "title": "Export to PDF fails with an error on large files in dark mode",
                "body": "Exporting large files to PDF fails only when dark mode is enabled.",
                "labels": ["from-a-user"],
            },
        )
        p_sup, r_sup = self.run_filer(superset_bug)
        self.assertEqual(p_sup.returncode, 0, p_sup.stderr)
        self.assertEqual(r_sup[-1]["outcome"], "filed")
        self.assertEqual(len(self.read_state()["issues"][PROJECT_REPO]), 4)

        single_char_bug = base_bug_item(
            self.people_blob,
            item="item-r2-single-char",
            asked="logging into Y fails on the settings tab",
            draft={
                "title": "Y login fails on settings page",
                "body": "Signing in to Y fails from settings.",
                "labels": ["from-a-user"],
            },
        )
        p_sc, r_sc = self.run_filer(single_char_bug)
        self.assertEqual(p_sc.returncode, 0, p_sc.stderr)
        self.assertEqual(r_sc[-1]["outcome"], "filed")
        self.assertEqual(len(self.read_state()["issues"][PROJECT_REPO]), 5)

        same_body_bug = base_bug_item(
            self.people_blob,
            item="item-r2-same-body",
            asked="pdf export breaks on huge documents",
            draft={
                "title": "Large document PDF export crash",
                "body": "Exporting large files to PDF returns an error.",
                "labels": ["from-a-user"],
            },
        )
        p_body, r_body = self.run_filer(same_body_bug)
        self.assertEqual(p_body.returncode, 0, p_body.stderr)
        self.assertEqual(r_body[-1]["outcome"], "linked")
        self.assertEqual(r_body[-1]["issue"], f"https://github.com/{PROJECT_REPO}/issues/77")

        same_tokens_bug = base_bug_item(
            self.people_blob,
            item="item-r2-same-tokens",
            asked="x sign in fails in settings",
            draft={
                "title": "The X login fails on the settings page",
                "body": "Different description for the same X login problem.",
                "labels": ["from-a-user"],
            },
        )
        p_tok, r_tok = self.run_filer(same_tokens_bug)
        self.assertEqual(p_tok.returncode, 0, p_tok.stderr)
        self.assertEqual(r_tok[-1]["outcome"], "linked")
        self.assertEqual(r_tok[-1]["issue"], f"https://github.com/{PROJECT_REPO}/issues/78")

    def test_privacy_gate_refuses_non_ascii_and_cjk_person_literals_without_spaces(self):
        people_doc = copy.deepcopy(PEOPLE_DOC)
        people_doc["verified"].extend([
            {
                "id": "person-ed",
                "name": "Ed",
                "identities": [{"source": "x", "handle": "sam"}],
                "verified": {"by": "owner", "on": "2031-01-04T00:00:00Z", "decision": "item-verify-ed"},
            },
            {
                "id": "person-jp",
                "name": "山田太郎",
                "identities": [{"source": "x", "handle": "yamada_syn"}],
                "verified": {"by": "owner", "on": "2031-01-04T00:00:00Z", "decision": "item-verify-jp"},
            },
            {
                "id": "person-zh",
                "name": "王小明",
                "identities": [{"source": "x", "handle": "wang_syn"}],
                "verified": {"by": "owner", "on": "2031-01-04T00:00:00Z", "decision": "item-verify-zh"},
            },
            {
                "id": "person-th",
                "name": "สมชาย",
                "identities": [{"source": "x", "handle": "somchai_syn"}],
                "verified": {"by": "owner", "on": "2031-01-04T00:00:00Z", "decision": "item-verify-th"},
            },
        ])
        people_b64, people_blob = encode_json(people_doc)
        st = self.read_state()
        st["files"][PRIVATE_REPO]["people.json"] = people_b64
        self.write_state(st)

        verified_lits = [
            {"person": "person-ada", "literals": ["Synthetic Ada", "+1 555 0100"]},
            {"person": "person-bo", "literals": ["Synthetic Bo", "bo@example.com", "synthetic_bo"]},
            {"person": "person-ed", "literals": ["Ed", "sam"]},
            {"person": "person-jp", "literals": ["山田太郎", "yamada_syn"]},
            {"person": "person-zh", "literals": ["王小明", "wang_syn"]},
            {"person": "person-th", "literals": ["สมชาย", "somchai_syn"]},
        ]
        pf = {"repository": PRIVATE_REPO, "path": "people.json", "blob": people_blob, "verified": 6}

        refused_cases = [
            ("japanese-no-space", "What goes wrong: 山田太郎さんが設定画面でエクスポートを押しても何も起きない。"),
            ("japanese-adjacent-ascii", "What goes wrong: user山田太郎123 reported export failure."),
            ("chinese-no-space", "王小明说导出按钮没有反应。"),
            ("thai-no-space", "สมชายกดปุ่มส่งออกไม่ได้"),
            ("ascii-before-japanese", "Edさんが設定画面でエラーを見た。"),
            ("phone-in-japanese-no-space", "電話555-0100まで連絡ください。"),
        ]
        for idx, (label, body) in enumerate(refused_cases, 1):
            with self.subTest(case=label):
                st_sub = self.read_state()
                st_sub["issues"][PROJECT_REPO] = []
                self.write_state(st_sub)
                bug = base_bug_item(
                    people_blob,
                    item=f"item-r6-{label}",
                    verified_literals=verified_lits,
                    people_file=pf,
                )
                bug["draft"] = dict(bug["draft"], title=f"Export button fails in case {idx}", body=body)
                proc, recs = self.run_filer(bug)
                self.assertEqual(proc.returncode, 7, f"{label}: expected exit 7, got {proc.returncode}: {recs}")
                self.assertEqual(recs[0]["result"], {
                    "outcome": "refused",
                    "refusal": {"rule": "person-literal", "field": "body", "line": 1},
                })
                self.assertEqual(self.read_state()["issues"][PROJECT_REPO], [])

        st_clean = self.read_state()
        st_clean["issues"][PROJECT_REPO] = []
        self.write_state(st_clean)

        clean_bug = base_bug_item(
            people_blob,
            item="item-r6-clean",
            verified_literals=verified_lits,
            people_file=pf,
            draft={
                "title": "Export button failed on same settings page",
                "body": "What goes wrong: export failed and never saved.\n\nWhat was expected: a saved file.",
                "labels": ["from-a-user"],
            },
        )
        p_ok, r_ok = self.run_filer(clean_bug)
        self.assertEqual(p_ok.returncode, 0, p_ok.stderr)
        self.assertEqual(r_ok[0]["result"], {"outcome": "passed"})
        self.assertEqual(r_ok[1]["outcome"], "filed")
        self.assertEqual(len(self.read_state()["issues"][PROJECT_REPO]), 1)

    def test_privacy_gate_refuses_unicode_and_fullwidth_phone_numbers(self):
        people_doc = copy.deepcopy(PEOPLE_DOC)
        people_doc["verified"].append({
            "id": "person-fw",
            "name": "Synthetic Fw",
            "identities": [{"source": "x", "handle": "＋１ ５５５－０１９９"}],
            "verified": {"by": "owner", "on": "2031-01-04T00:00:00Z", "decision": "item-verify-fw"},
        })
        people_b64, people_blob = encode_json(people_doc)
        st = self.read_state()
        st["files"][PRIVATE_REPO]["people.json"] = people_b64
        self.write_state(st)

        verified_lits = [
            {"person": "person-ada", "literals": ["Synthetic Ada", "+1 555 0100"]},
            {"person": "person-bo", "literals": ["Synthetic Bo", "bo@example.com", "synthetic_bo"]},
            {"person": "person-fw", "literals": ["Synthetic Fw", "＋１ ５５５－０１９９"]},
        ]
        pf = {"repository": PRIVATE_REPO, "path": "people.json", "blob": people_blob, "verified": 3}

        refused_cases = [
            ("fullwidth-space", "What goes wrong: ５５５ ０１００ に電話しても出力が失敗する。", "person-literal"),
            ("fullwidth-no-separator", "What goes wrong: ５５５０１００に電話しても出力が失敗する。", "person-literal"),
            ("fullwidth-hyphen", "電話５５５－０１００まで連絡ください。", "person-literal"),
            ("fullwidth-ideographic-space", "電話５５５\u3000０１００まで連絡ください。", "person-literal"),
            ("fullwidth-plus-parens", "電話＋１（５５５）０１００まで連絡ください。", "person-literal"),
            ("arabic-indic-digits", "What goes wrong: ٥٥٥ ٠١٠٠ reported export failure.", "person-literal"),
            ("ascii-in-japanese-no-space", "電話555-0100まで連絡ください。", "person-literal"),
            ("fullwidth-verified-ascii-draft", "What goes wrong: 555-0199 reported export failure.", "person-literal"),
            ("unverified-fullwidth-space", "What goes wrong: ０９０ １２３４ ５６７８ に電話しても出力が失敗する。", "T3"),
            ("unverified-fullwidth-hyphen", "What goes wrong: ０９０－１２３４－５６７８ に電話しても出力が失敗する。", "T3"),
        ]
        for idx, (label, body, expected_rule) in enumerate(refused_cases, 1):
            with self.subTest(case=label):
                st_sub = self.read_state()
                st_sub["issues"][PROJECT_REPO] = []
                self.write_state(st_sub)
                bug = base_bug_item(
                    people_blob,
                    item=f"item-r8-{label}",
                    verified_literals=verified_lits,
                    people_file=pf,
                )
                bug["draft"] = dict(bug["draft"], title=f"Export fails in unicode phone case {idx}", body=body)
                proc, recs = self.run_filer(bug)
                self.assertEqual(proc.returncode, 7, f"{label}: expected exit 7, got {proc.returncode}: {recs}")
                self.assertEqual(recs[0]["result"], {
                    "outcome": "refused",
                    "refusal": {"rule": expected_rule, "field": "body", "line": 1},
                })
                self.assertEqual(self.read_state()["issues"][PROJECT_REPO], [])

        st_clean = self.read_state()
        st_clean["issues"][PROJECT_REPO] = []
        self.write_state(st_clean)

        clean_bug = base_bug_item(
            people_blob,
            item="item-r8-clean",
            verified_literals=verified_lits,
            people_file=pf,
            draft={
                "title": "Export button failed on version 1.2.3.4567",
                "body": "What goes wrong: export failed on 2031-01-04 for token id_5550100.\n\nWhat was expected: clean output.",
                "labels": ["from-a-user"],
            },
        )
        p_ok, r_ok = self.run_filer(clean_bug)
        self.assertEqual(p_ok.returncode, 0, p_ok.stderr)
        self.assertEqual(r_ok[0]["result"], {"outcome": "passed"})
        self.assertEqual(r_ok[1]["outcome"], "filed")
        self.assertEqual(len(self.read_state()["issues"][PROJECT_REPO]), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
