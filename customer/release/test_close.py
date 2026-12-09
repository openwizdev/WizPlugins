#!/usr/bin/env python3
"""Offline proof suite for customer/release/close (CL6, openwizdev/OpenWiz#4906).

Synthetic fixtures and a recording fake `gh` CLI only; no live network, no real
people, and no real messages.
"""
import base64
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
CLOSE_BIN = HERE / "close"
PROJECT = "synthetic-owner/synthetic-product"
WIZSKILLS = "synthetic-owner/WizSkills"
WIZLOOPS = "synthetic-owner/WizLoops"
PRIVATE_REPO = "synthetic-owner/synthetic-customers"
VERSION = "9.5.0"
RELEASE_URL = f"https://github.com/{PROJECT}/releases/tag/v{VERSION}"
TAG_SHA = "a" * 40
WS_SHA = "b" * 40
FIX_SHA_1 = "1" * 40
FIX_SHA_WS = "2" * 40
LATE_SHA = "3" * 40
UNPINNED_SHA = "4" * 40
MENTION_SHA = "5" * 40

FAKE_GH = r'''#!/usr/bin/env python3
import base64, json, os, sys
from pathlib import Path
from urllib.parse import parse_qs

state_path = Path(os.environ["FAKE_GH_STATE"])
log_path = Path(os.environ["FAKE_GH_LOG"])
state = json.loads(state_path.read_text())

args = sys.argv[1:]
method = "GET"
body = {}
endpoint = ""
i = 0
if args and args[0] == "api":
    i = 1
while i < len(args):
    a = args[i]
    if a in ("-X", "--method"):
        method = args[i + 1].upper(); i += 2
    elif a in ("-f", "-F"):
        k, v = args[i + 1].split("=", 1)
        body[k] = v; i += 2
    elif a == "--input":
        raw = sys.stdin.read() if args[i + 1] == "-" else Path(args[i + 1]).read_text()
        body = json.loads(raw) if raw.strip() else {}; i += 2
    elif a.startswith("-"):
        i += 2 if a in ("-H", "--jq") else 1
    else:
        if not endpoint:
            endpoint = a
        i += 1

path, _, query = endpoint.partition("?")
params = parse_qs(query)
token = os.environ.get("GH_TOKEN", "")
with log_path.open("a") as f:
    f.write(json.dumps({"method": method, "path": path, "query": query, "token": token}) + "\n")

def save():
    state_path.write_text(json.dumps(state, indent=2))

def fail(code=1, msg="Not Found"):
    sys.stderr.write(msg + "\n")
    sys.exit(code)

def out(obj):
    print(json.dumps(obj))
    sys.exit(0)

def paginate(items):
    per_page = int(params.get("per_page", ["30"])[0])
    page = int(params.get("page", ["1"])[0])
    start = (page - 1) * per_page
    return items[start:start + per_page]

# Fault injection for uncertain/lost responses
faults = state.get("faults", {})
fkey = f"{method} {path}"
page_num = params.get("page", ["1"])[0]
for fk in (f"{method} {endpoint}", f"{method} {path}?page={page_num}", fkey):
    if faults.get(fk):
        mode = faults.pop(fk)
        save()
        if mode == "drop-after-write":
            pass
        elif mode == "fail-before-write":
            fail(1, "simulated transport failure")
        break

if method == "GET" and path == "user":
    out({"login": state["owner_login"], "type": "User"})
if method == "GET" and path == "user/orgs":
    out(paginate([{"login": o} for o in state.get("owner_orgs", [])]))

# Repo metadata & branches
if method == "GET" and path.startswith("repos/") and path.count("/") == 2:
    repo = path[len("repos/"):]
    meta = state["repos"].get(repo)
    if not meta:
        fail(1, "HTTP 404")
    out(meta)

if method == "GET" and "/branches/" in path:
    repo, branch = path[len("repos/"):].split("/branches/", 1)
    if branch in state["repos"].get(repo, {}).get("branches", []):
        out({"name": branch})
    fail(1, "HTTP 404")

# Releases & tag commits
if method == "GET" and "/releases/tags/" in path:
    repo, tag = path[len("repos/"):].split("/releases/tags/", 1)
    rel = state.get("releases", {}).get(f"{repo}:{tag}")
    if not rel:
        fail(1, "HTTP 404")
    out(rel)

if method == "GET" and "/commits/" in path:
    repo, ref = path[len("repos/"):].split("/commits/", 1)
    sha = state.get("commits", {}).get(f"{repo}:{ref}")
    if not sha:
        fail(1, "HTTP 404")
    out({"sha": sha})

# Compare (ancestry)
if method == "GET" and "/compare/" in path:
    repo, spec = path[len("repos/"):].split("/compare/", 1)
    status = state.get("compares", {}).get(f"{repo}:{spec}", "diverged")
    out({"status": status})

# Contents GET / PUT
if "/contents/" in path:
    repo, relpath = path[len("repos/"):].split("/contents/", 1)
    files = state.setdefault("files", {}).setdefault(repo, {})
    if method == "GET":
        if relpath in files:
            entry = files[relpath]
            enc = base64.b64encode(entry["content"].encode("utf-8")).decode("ascii")
            out({"type": "file", "path": relpath, "sha": entry["sha"], "content": enc, "encoding": "base64"})
        # Directory listing
        prefix = relpath.rstrip("/") + "/"
        kids = [{"type": "file", "name": k[len(prefix):], "path": k, "sha": v["sha"]}
                for k, v in sorted(files.items()) if k.startswith(prefix) and "/" not in k[len(prefix):]]
        if kids or relpath in state.get("dirs", {}).get(repo, []):
            out(kids)
        fail(1, "HTTP 404")
    if method == "PUT":
        existing = files.get(relpath)
        if existing and body.get("sha") != existing["sha"]:
            fail(1, "HTTP 409 sha mismatch")
        decoded = base64.b64decode(body["content"]).decode("utf-8")
        new_sha = f"sha-{len(state.get('writes', [])) + 1:04d}"
        files[relpath] = {"content": decoded, "sha": new_sha}
        state.setdefault("writes", []).append({"op": "PUT", "repo": repo, "path": relpath})
        save()
        if fkey in state.get("drop_after", []):
            state["drop_after"].remove(fkey)
            save()
            fail(1, "simulated lost response after write")
        out({"content": {"path": relpath, "sha": new_sha}})

if method == "GET" and path.endswith("/milestones"):
    repo = path[len("repos/"):-len("/milestones")]
    out(paginate(list(state.get("milestones", {}).get(repo, []))))

# Issues list / get / patch / comments / timeline
if method == "GET" and path.endswith("/issues"):
    repo = path[len("repos/"):-len("/issues")]
    issues = sorted(state.get("issues", {}).get(repo, {}).values(), key=lambda x: x.get("number", 0), reverse=True)
    st_filter = params.get("state", ["open"])[0]
    if st_filter != "all":
        issues = [it for it in issues if it.get("state") == st_filter]
    labels = params.get("labels", [])
    if labels:
        wanted = {lb for item in labels for lb in item.split(",") if lb}
        issues = [it for it in issues if wanted.issubset({l.get("name") for l in it.get("labels", [])})]
    milestone = params.get("milestone", [None])[0]
    if milestone is not None:
        issues = [it for it in issues if str((it.get("milestone") or {}).get("number", "")) == str(milestone)]
    out(paginate(issues))

if "/issues/" in path:
    repo, rest = path[len("repos/"):].split("/issues/", 1)
    parts = rest.split("/")
    num = parts[0]
    issue = state.get("issues", {}).get(repo, {}).get(num)
    if not issue:
        fail(1, "HTTP 404")
    if len(parts) == 1:
        if method == "GET":
            out(issue)
        if method == "PATCH":
            issue["state"] = body.get("state", issue["state"])
            state.setdefault("writes", []).append({"op": "PATCH", "repo": repo, "issue": num, "state": issue["state"]})
            save()
            if fkey in state.get("drop_after", []):
                state["drop_after"].remove(fkey)
                save()
                fail(1, "simulated lost response after close")
            out(issue)
    elif parts[1] == "comments":
        if method == "GET":
            out(paginate(issue.get("comments", [])))
        if method == "POST":
            author = "openwiz[bot]" if token == "syn_app_token_4906" else state["owner_login"]
            c = {"id": 5000 + len(issue.get("comments", [])), "body": body["body"], "user": {"login": author}}
            issue.setdefault("comments", []).append(c)
            state.setdefault("writes", []).append({"op": "COMMENT", "repo": repo, "issue": num, "body": body["body"]})
            save()
            if fkey in state.get("drop_after", []):
                state["drop_after"].remove(fkey)
                save()
                fail(1, "simulated lost response after comment")
            out(c)
    elif parts[1] == "timeline" and method == "GET":
        out(paginate(issue.get("timeline", [])))

if method == "GET" and "/pulls/" in path:
    repo, num = path[len("repos/"):].split("/pulls/", 1)
    pr = state.get("pulls", {}).get(f"{repo}#{num}")
    if not pr:
        fail(1, "HTTP 404")
    out(pr)

fail(1, f"unhandled {method} {endpoint}")
'''

FAKE_TS = r'''#!/usr/bin/env python3
import json, os, sys
mode = os.environ.get("FAKE_TS_MODE", "mint")
if mode != "mint":
    sys.stderr.write("refused\n")
    sys.exit(1)
print(json.dumps({"token": "syn_app_token_4906", "login": "openwiz[bot]"}))
'''


def base_state():
    fleet_md = "## GitHub identity\n\n| Setting | Value |\n| --- | --- |\n| Record authors | `openwiz[bot]`, `synthetic-owner` |\n"
    manifest = json.dumps({
        "schema": "openwiz.release-manifest.v1",
        "kernel_version": VERSION,
        "wizskills": {"version": "0.5.0", "commit": WS_SHA, "tree": "c" * 40},
        "records_contract": 1,
    })
    ada_file = {
        "schema": "openwiz.customer-loop.v1",
        "kind": "customer-file",
        "person": "person-ada",
        "waiting": True,
        "items": [{
            "type": "bug",
            "asked": "synthetic export button report",
            "from": {"source": "imessage", "conversation": "chat-7", "message_id": "message-12"},
            "ledger": {
                "schema": "openwiz.context-engine.v1",
                "kind": "ledger-item",
                "id": "item-bug-1",
                "state": {"kind": "Ticketed", "issue": f"https://github.com/{PROJECT}/issues/9110"},
            },
            "links": [{"rel": "issue", "link": f"https://github.com/{PROJECT}/issues/9110"}],
        }],
    }
    ben_file = {
        "schema": "openwiz.customer-loop.v1",
        "kind": "customer-file",
        "person": "person-ben",
        "waiting": True,
        "items": [{
            "type": "bug",
            "asked": "synthetic second report for same issue",
            "from": {"source": "imessage", "conversation": "chat-8", "message_id": "message-20"},
            "ledger": {
                "schema": "openwiz.context-engine.v1",
                "kind": "ledger-item",
                "id": "item-bug-2",
                "state": {"kind": "Ticketed", "issue": f"https://github.com/{PROJECT}/issues/9110"},
            },
            "links": [{"rel": "issue", "link": f"https://github.com/{PROJECT}/issues/9110"}],
        }],
    }
    cora_file = {
        "schema": "openwiz.customer-loop.v1",
        "kind": "customer-file",
        "person": "person-cora",
        "waiting": True,
        "items": [{
            "type": "bug",
            "asked": "synthetic unfixed issue report",
            "from": {"source": "imessage", "conversation": "chat-9", "message_id": "message-30"},
            "ledger": {
                "schema": "openwiz.context-engine.v1",
                "kind": "ledger-item",
                "id": "item-bug-3",
                "state": {"kind": "Ticketed", "issue": f"https://github.com/{PROJECT}/issues/9112"},
            },
            "links": [{"rel": "issue", "link": f"https://github.com/{PROJECT}/issues/9112"}],
        }],
    }
    waiting = {"schema": "openwiz.customer-loop.v1", "kind": "waiting-on-you", "entries": []}
    return {
        "owner_login": "synthetic-owner",
        "owner_orgs": [],
        "repos": {
            PRIVATE_REPO: {
                "full_name": PRIVATE_REPO, "private": True, "visibility": "private",
                "owner": {"login": "synthetic-owner", "type": "User"},
                "default_branch": "main", "branches": ["main"],
            },
            PROJECT: {
                "full_name": PROJECT, "private": False, "visibility": "public",
                "owner": {"login": "synthetic-owner", "type": "User"},
                "default_branch": "main", "branches": ["main"],
            },
        },
        "releases": {
            f"{PROJECT}:v{VERSION}": {
                "tag_name": f"v{VERSION}", "draft": False, "prerelease": False,
                "html_url": RELEASE_URL,
            }
        },
        "commits": {f"{PROJECT}:v{VERSION}": TAG_SHA},
        "compares": {
            f"{PROJECT}:{FIX_SHA_1}...{TAG_SHA}": "ahead",
            f"{WIZSKILLS}:{FIX_SHA_WS}...{WS_SHA}": "identical",
            f"{PROJECT}:{LATE_SHA}...{TAG_SHA}": "behind",
        },
        "files": {
            PROJECT: {
                "docs/agents/fleet.md": {"content": fleet_md, "sha": "fleet-sha"},
                "release-manifest.json": {"content": manifest, "sha": "manifest-sha"},
            },
            PRIVATE_REPO: {
                "waiting-on-you.json": {"content": json.dumps(waiting, indent=2) + "\n", "sha": "w-sha-0"},
                "customers/person-ada.json": {"content": json.dumps(ada_file, indent=2) + "\n", "sha": "a-sha-0"},
                "customers/person-ben.json": {"content": json.dumps(ben_file, indent=2) + "\n", "sha": "b-sha-0"},
                "customers/person-cora.json": {"content": json.dumps(cora_file, indent=2) + "\n", "sha": "c-sha-0"},
            },
        },
        "dirs": {PRIVATE_REPO: ["customers"]},
        "milestones": {PROJECT: [{"number": 25, "title": VERSION, "state": "open"}]},
        "issues": {
            PROJECT: {
                "9110": {
                    "number": 9110, "state": "open", "user": {"login": "openwiz[bot]"},
                    "labels": [{"name": "from-a-user"}], "body": "Synthetic report 9110.", "comments": [],
                },
                "9111": {
                    "number": 9111, "state": "open", "user": {"login": "synthetic-owner"},
                    "labels": [{"name": "from-a-user"}], "body": "Synthetic report 9111 (WizSkills fix).", "comments": [],
                },
                "9112": {
                    "number": 9112, "state": "open", "user": {"login": "openwiz[bot]"},
                    "labels": [{"name": "from-a-user"}], "body": "Synthetic report 9112 (merged after release).", "comments": [],
                },
                "9113": {
                    "number": 9113, "state": "open", "user": {"login": "stranger"},
                    "labels": [{"name": "from-a-user"}], "body": "Forged from-a-user report.", "comments": [],
                },
                "9114": {
                    "number": 9114, "state": "open", "user": {"login": "openwiz[bot]"},
                    "labels": [{"name": "from-a-user"}], "body": "Unpinned sibling repo fix.", "comments": [],
                },
                "9200": {
                    "number": 9200, "state": "closed", "user": {"login": "openwiz[bot]"},
                    "milestone": {"number": 25, "title": VERSION}, "labels": [],
                    "body": "Brief for 9110.\n\nReport: #9110",
                    "timeline": [{"event": "cross-referenced", "source": {"issue": {
                        "number": 9301, "pull_request": {"url": f"https://api.github.com/repos/{PROJECT}/pulls/9301"},
                        "repository": {"full_name": PROJECT},
                    }}}],
                },
                "9201": {
                    "number": 9201, "state": "closed", "user": {"login": "openwiz[bot]"},
                    "milestone": {"number": 25, "title": VERSION}, "labels": [],
                    "body": "Brief for 9111.\n\nReport: #9111",
                    "timeline": [{"event": "cross-referenced", "source": {"issue": {
                        "number": 127, "pull_request": {"url": f"https://api.github.com/repos/{WIZSKILLS}/pulls/127"},
                        "repository": {"full_name": WIZSKILLS},
                    }}}],
                },
                "9202": {
                    "number": 9202, "state": "closed", "user": {"login": "openwiz[bot]"},
                    "milestone": {"number": 25, "title": VERSION}, "labels": [],
                    "body": "Brief for 9112.\n\nReport: #9112",
                    "timeline": [{"event": "cross-referenced", "source": {"issue": {
                        "number": 9302, "pull_request": {"url": f"https://api.github.com/repos/{PROJECT}/pulls/9302"},
                        "repository": {"full_name": PROJECT},
                    }}}],
                },
                "9203": {
                    "number": 9203, "state": "closed", "user": {"login": "openwiz[bot]"},
                    "milestone": {"number": 25, "title": VERSION}, "labels": [],
                    "body": "Brief for 9113.\n\nReport: #9113",
                    "timeline": [{"event": "cross-referenced", "source": {"issue": {
                        "number": 9301, "pull_request": {"url": f"https://api.github.com/repos/{PROJECT}/pulls/9301"},
                        "repository": {"full_name": PROJECT},
                    }}}],
                },
                "9204": {
                    "number": 9204, "state": "closed", "user": {"login": "openwiz[bot]"},
                    "milestone": {"number": 25, "title": VERSION}, "labels": [],
                    "body": "Brief for 9114.\n\nReport: #9114",
                    "timeline": [{"event": "cross-referenced", "source": {"issue": {
                        "number": 55, "pull_request": {"url": f"https://api.github.com/repos/{WIZLOOPS}/pulls/55"},
                        "repository": {"full_name": WIZLOOPS},
                    }}}],
                },
            }
        },
        "pulls": {
            f"{PROJECT}#9301": {"number": 9301, "merged": True, "merge_commit_sha": FIX_SHA_1, "body": f"Closes {PROJECT}#9200"},
            f"{WIZSKILLS}#127": {"number": 127, "merged": True, "merge_commit_sha": FIX_SHA_WS, "body": f"Closes {PROJECT}#9201"},
            f"{PROJECT}#9302": {"number": 9302, "merged": True, "merge_commit_sha": LATE_SHA, "body": f"Closes {PROJECT}#9202"},
            f"{WIZLOOPS}#55": {"number": 55, "merged": True, "merge_commit_sha": UNPINNED_SHA, "body": f"Closes {PROJECT}#9204"},
        },
        "writes": [],
        "faults": {},
        "drop_after": [],
    }


class ReleaseCloserTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="cl6-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.gh = self.bin / "gh"
        self.gh.write_text(FAKE_GH)
        self.gh.chmod(0o755)
        self.ts = self.root / "token-service"
        self.ts.write_text(FAKE_TS)
        self.ts.chmod(0o755)
        self.state_file = self.root / "state.json"
        self.log_file = self.root / "gh.log"
        self.write_state(base_state())

    def write_state(self, state):
        self.state_file.write_text(json.dumps(state, indent=2))

    def read_state(self):
        return json.loads(self.state_file.read_text())

    def run_close(self, *args, extra_env=None):
        env = {
            "PATH": f"{self.bin}:{os.environ.get('PATH', '')}",
            "FAKE_GH_STATE": str(self.state_file),
            "FAKE_GH_LOG": str(self.log_file),
            "OPENWIZ_CUSTOMER_PROJECT": PROJECT,
            "OPENWIZ_CUSTOMER_REPOSITORY": PRIVATE_REPO,
        }
        if extra_env:
            for k, v in extra_env.items():
                if v is None:
                    env.pop(k, None)
                else:
                    env[k] = v
        return subprocess.run(
            [str(CLOSE_BIN), *args],
            env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30,
        )

    def test_closes_contained_issues_writes_private_drafts_and_preserves_unfixed(self):
        res = self.run_close(VERSION)
        self.assertEqual(res.returncode, 0, res.stderr)
        lines = res.stdout.strip().splitlines()
        self.assertEqual(len(lines), 1)
        report = json.loads(lines[0])
        self.assertEqual(report["schema"], "openwiz.customer-loop.v1")
        self.assertEqual(report["kind"], "release-closing")
        self.assertEqual(report["version"], VERSION)
        self.assertTrue(report["published"])
        self.assertEqual(report["identity"], {"as": "owner", "login": "synthetic-owner"})

        closed_by_issue = {c["issue"]: c for c in report["closed"]}
        self.assertEqual(set(closed_by_issue), {
            f"https://github.com/{PROJECT}/issues/9110",
            f"https://github.com/{PROJECT}/issues/9111",
        })
        self.assertEqual(closed_by_issue[f"https://github.com/{PROJECT}/issues/9110"], {
            "issue": f"https://github.com/{PROJECT}/issues/9110",
            "fix": f"{PROJECT}#9301",
            "comment": f"Fixed in {VERSION}.",
            "public": "posted",
        })
        self.assertEqual(closed_by_issue[f"https://github.com/{PROJECT}/issues/9111"]["fix"], f"{WIZSKILLS}#127")

        # Waiting people receive pending Reply drafts with sent_by_engine: false and Done items
        self.assertEqual({d["person"] for d in report["drafts"]}, {"person-ada", "person-ben"})
        for d in report["drafts"]:
            self.assertEqual(d["ledger"]["state"]["kind"], "Reply")
            self.assertEqual(d["ledger"]["state"]["approval"], "pending")
            self.assertFalse(d["ledger"]["state"]["sent_by_engine"])
            self.assertTrue(d["ledger"]["id"].endswith(f"-shipped-{VERSION}"))
        self.assertEqual({d["person"] for d in report["done"]}, {"person-ada", "person-ben"})

        st = self.read_state()
        # Unfixed (#9112), stranger (#9113), unpinned WizLoops (#9114) stay open with no comments
        for num in ("9112", "9113", "9114"):
            self.assertEqual(st["issues"][PROJECT][num]["state"], "open")
            self.assertEqual(st["issues"][PROJECT][num]["comments"], [])
        # Unrelated customer person-cora untouched
        cora = json.loads(st["files"][PRIVATE_REPO]["customers/person-cora.json"]["content"])
        self.assertEqual(cora["items"][0]["ledger"]["state"]["kind"], "Ticketed")
        # Private writes for #9110 occur before public comment/close of #9110
        writes = st["writes"]
        last_priv = max(i for i, w in enumerate(writes) if w["op"] == "PUT")
        first_pub_9110 = min(i for i, w in enumerate(writes) if w.get("issue") == "9110")
        self.assertLess(last_priv, first_pub_9110)

    def test_retry_reconciles_interrupted_draft_and_is_idempotent(self):
        st = base_state()
        # Simulate retry.json case: draft already written and issue already commented/closed, customer still Ticketed
        st["issues"][PROJECT]["9110"]["state"] = "closed"
        st["issues"][PROJECT]["9110"]["comments"] = [{"id": 1, "body": f"Fixed in {VERSION}.", "user": {"login": "synthetic-owner"}}]
        existing_draft = {
            "about": "draft",
            "person": "person-ada",
            "ledger": {
                "schema": "openwiz.context-engine.v1",
                "kind": "ledger-item",
                "id": f"item-bug-1-shipped-{VERSION}",
                "state": {
                    "kind": "Reply",
                    "draft": "Existing custom wording preserved on retry.",
                    "approval": "pending",
                    "sent_by_engine": False,
                },
            },
        }
        st["files"][PRIVATE_REPO]["waiting-on-you.json"]["content"] = json.dumps({
            "schema": "openwiz.customer-loop.v1", "kind": "waiting-on-you", "entries": [existing_draft]
        }, indent=2) + "\n"
        self.write_state(st)

        res = self.run_close(VERSION)
        self.assertEqual(res.returncode, 0, res.stderr)
        report = json.loads(res.stdout.strip())
        c9110 = next(c for c in report["closed"] if c["issue"].endswith("/9110"))
        self.assertEqual(c9110["public"], "found")
        # Preserved existing draft text verbatim, no duplicate
        w = json.loads(self.read_state()["files"][PRIVATE_REPO]["waiting-on-you.json"]["content"])
        ada_drafts = [e for e in w["entries"] if e["ledger"]["id"] == f"item-bug-1-shipped-{VERSION}"]
        self.assertEqual(len(ada_drafts), 1)
        self.assertEqual(ada_drafts[0]["ledger"]["state"]["draft"], "Existing custom wording preserved on retry.")
        ada = json.loads(self.read_state()["files"][PRIVATE_REPO]["customers/person-ada.json"]["content"])
        self.assertEqual(ada["items"][0]["ledger"]["state"], {"kind": "Done", "proof": {"link": RELEASE_URL}})
        self.assertIn({"rel": "release", "link": RELEASE_URL}, ada["items"][0]["links"])

        # Second run is completely idempotent: zero writes
        st2 = self.read_state()
        st2["writes"] = []
        self.write_state(st2)
        res2 = self.run_close(VERSION)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(self.read_state()["writes"], [])
        r2 = json.loads(res2.stdout.strip())
        self.assertEqual(r2["done"], [])

    def test_unpublished_draft_and_prerelease_exit_9_with_zero_writes(self):
        for label, mutate in [
            ("missing", lambda s: s["releases"].clear()),
            ("draft", lambda s: s["releases"][f"{PROJECT}:v{VERSION}"].update({"draft": True})),
            ("prerelease", lambda s: s["releases"][f"{PROJECT}:v{VERSION}"].update({"prerelease": True})),
        ]:
            with self.subTest(case=label):
                st = base_state()
                mutate(st)
                self.write_state(st)
                res = self.run_close(VERSION)
                self.assertEqual(res.returncode, 9, res.stderr)
                self.assertEqual(res.stdout, "")
                self.assertEqual(self.read_state()["writes"], [])

    def test_private_target_refusal_blocks_all_writes(self):
        for label, mutate in [
            ("public", lambda s: s["repos"][PRIVATE_REPO].update({"private": False, "visibility": "public"})),
            ("foreign", lambda s: s["repos"][PRIVATE_REPO]["owner"].update({"login": "stranger"})),
            ("missing-branch", lambda s: s["repos"][PRIVATE_REPO].update({"branches": []})),
        ]:
            with self.subTest(case=label):
                st = base_state()
                mutate(st)
                self.write_state(st)
                res = self.run_close(VERSION)
                self.assertEqual(res.returncode, 1)
                self.assertEqual(self.read_state()["writes"], [])

    def test_uncertain_write_exits_8_and_safe_retry_recovers_without_duplication(self):
        st = base_state()
        st["drop_after"] = [f"POST repos/{PROJECT}/issues/9110/comments"]
        self.write_state(st)
        res = self.run_close(VERSION)
        self.assertEqual(res.returncode, 8)
        # Retry reconciles by reading back and does not post a second comment
        res2 = self.run_close(VERSION)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        comments = self.read_state()["issues"][PROJECT]["9110"]["comments"]
        self.assertEqual(len(comments), 1)
        self.assertEqual(comments[0]["body"], f"Fixed in {VERSION}.")

        # Failed private write keeps customer data intact and does not close public issue
        st3 = base_state()
        st3["faults"] = {f"PUT repos/{PRIVATE_REPO}/contents/waiting-on-you.json": "fail-before-write"}
        self.write_state(st3)
        res3 = self.run_close(VERSION)
        self.assertEqual(res3.returncode, 8)
        self.assertEqual(self.read_state()["issues"][PROJECT]["9110"]["state"], "open")
        ada = json.loads(self.read_state()["files"][PRIVATE_REPO]["customers/person-ada.json"]["content"])
        self.assertEqual(ada["items"][0]["ledger"]["state"]["kind"], "Ticketed")

    def test_app_identity_used_for_public_writes_only_and_falls_back_to_owner(self):
        res = self.run_close(VERSION, extra_env={
            "OPENWIZ_TOKEN_SERVICE": str(self.ts),
            "OPENWIZ_TOKEN_SERVICE_ROUTE": "local",
        })
        self.assertEqual(res.returncode, 0, res.stderr)
        report = json.loads(res.stdout.strip())
        self.assertEqual(report["identity"], {"as": "app", "login": "openwiz[bot]"})
        entries = [json.loads(l) for l in self.log_file.read_text().splitlines()]
        priv_tokens = {e["token"] for e in entries if PRIVATE_REPO in e["path"]}
        self.assertEqual(priv_tokens, {""})
        pub_write_tokens = {e["token"] for e in entries if PROJECT in e["path"] and e["method"] in ("POST", "PATCH")}
        self.assertEqual(pub_write_tokens, {"syn_app_token_4906"})

        # Fallback to owner when token service refuses
        self.write_state(base_state())
        res2 = self.run_close(VERSION, extra_env={
            "OPENWIZ_TOKEN_SERVICE": str(self.ts),
            "OPENWIZ_TOKEN_SERVICE_ROUTE": "local",
            "FAKE_TS_MODE": "refuse",
        })
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(json.loads(res2.stdout.strip())["identity"], {"as": "owner", "login": "synthetic-owner"})

    def test_duplicate_report_link_incomplete_read_and_duplicate_keys_fail_closed(self):
        # Duplicate Report: line in brief body is ignored
        st = base_state()
        st["issues"][PROJECT]["9200"]["body"] = "Report: #9110\n\nReport: #9110"
        self.write_state(st)
        res = self.run_close(VERSION)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.read_state()["issues"][PROJECT]["9110"]["state"], "open")

        # Incomplete/corrupt or duplicate-key waiting-on-you.json prevents any write
        for bad in ('{"schema": "openwiz.customer-loop.v1",', '{"a": 1, "a": 2}'):
            st2 = base_state()
            st2["files"][PRIVATE_REPO]["waiting-on-you.json"]["content"] = bad
            self.write_state(st2)
            res2 = self.run_close(VERSION)
            self.assertEqual(res2.returncode, 1)
            self.assertEqual(self.read_state()["writes"], [])
            self.assertEqual(self.read_state()["issues"][PROJECT]["9110"]["state"], "open")

    def test_usage_errors_exit_2_without_calling_gh(self):
        for args, env in [
            ((), {}),
            (("9.5.0", "extra"), {}),
            (("v9.5.0",), {}),
            (("09.5.0",), {}),
            (("9.5.0",), {"OPENWIZ_CUSTOMER_PROJECT": None}),
            (("9.5.0",), {"OPENWIZ_CUSTOMER_REPOSITORY": "bad/repo/path"}),
        ]:
            with self.subTest(args=args, env=env):
                if self.log_file.exists():
                    self.log_file.unlink()
                res = self.run_close(*args, extra_env=env)
                self.assertEqual(res.returncode, 2)
                self.assertFalse(self.log_file.exists())

    def test_mention_only_and_non_closing_prs_do_not_close_report(self):
        xref_9303 = {
            "event": "cross-referenced",
            "source": {"issue": {
                "number": 9303,
                "pull_request": {"url": f"https://api.github.com/repos/{PROJECT}/pulls/9303"},
                "repository": {"full_name": PROJECT},
            }},
        }
        for label, pr_body in [
            ("mention-only-contained-pr", "see #9202"),
            ("bare-closes-line", "Closes #9202"),
            ("wrong-repo-closing-line", "Closes other-owner/other-repo#9202"),
            ("prefix-collision-closing-line", f"Closes {PROJECT}#92020"),
        ]:
            with self.subTest(case=label):
                st = base_state()
                st["pulls"][f"{PROJECT}#9303"] = {
                    "number": 9303, "merged": True, "merge_commit_sha": FIX_SHA_1, "body": pr_body,
                }
                st["issues"][PROJECT]["9202"]["timeline"].insert(0, xref_9303)
                self.write_state(st)
                res = self.run_close(VERSION)
                self.assertEqual(res.returncode, 0, res.stderr)
                report = json.loads(res.stdout.strip())
                self.assertNotIn(f"https://github.com/{PROJECT}/issues/9112", {c["issue"] for c in report["closed"]})
                after = self.read_state()
                self.assertEqual(after["issues"][PROJECT]["9112"]["state"], "open")
                self.assertEqual(after["issues"][PROJECT]["9112"]["comments"], [])
                cora = json.loads(after["files"][PRIVATE_REPO]["customers/person-cora.json"]["content"])
                self.assertEqual(cora["items"][0]["ledger"]["state"]["kind"], "Ticketed")

        with self.subTest(case="open-brief-with-closing-pr"):
            st = base_state()
            st["issues"][PROJECT]["9200"]["state"] = "open"
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 0, res.stderr)
            report = json.loads(res.stdout.strip())
            self.assertNotIn(f"https://github.com/{PROJECT}/issues/9110", {c["issue"] for c in report["closed"]})
            after = self.read_state()
            self.assertEqual(after["issues"][PROJECT]["9110"]["state"], "open")
            self.assertEqual(after["issues"][PROJECT]["9110"]["comments"], [])

        with self.subTest(case="reopened-then-closed-by-late-pr"):
            st = base_state()
            st["pulls"][f"{PROJECT}#9303"] = {
                "number": 9303, "merged": True, "merge_commit_sha": FIX_SHA_1, "body": "note on #9202",
            }
            st["issues"][PROJECT]["9202"]["timeline"] = [
                xref_9303,
                {"event": "closed", "commit_id": FIX_SHA_1, "commit_url": f"https://api.github.com/repos/{PROJECT}/commits/{FIX_SHA_1}"},
                {"event": "reopened"},
                st["issues"][PROJECT]["9202"]["timeline"][0],
                {"event": "closed", "commit_id": LATE_SHA, "commit_url": f"https://api.github.com/repos/{PROJECT}/commits/{LATE_SHA}"},
            ]
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(self.read_state()["issues"][PROJECT]["9112"]["state"], "open")

        with self.subTest(case="closed-event-commit-id-accepts-closing-pr-and-skips-mention"):
            st = base_state()
            st["compares"][f"{PROJECT}:{MENTION_SHA}...{TAG_SHA}"] = "ahead"
            st["pulls"][f"{PROJECT}#9303"] = {
                "number": 9303, "merged": True, "merge_commit_sha": MENTION_SHA, "body": "see #9200",
            }
            st["pulls"][f"{PROJECT}#9301"]["body"] = "Merged fix without qualified closing line."
            st["issues"][PROJECT]["9200"]["timeline"] = [
                xref_9303,
                st["issues"][PROJECT]["9200"]["timeline"][0],
                {"event": "closed", "commit_id": FIX_SHA_1, "commit_url": f"https://api.github.com/repos/{PROJECT}/commits/{FIX_SHA_1}"},
            ]
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 0, res.stderr)
            report = json.loads(res.stdout.strip())
            c9110 = next(c for c in report["closed"] if c["issue"].endswith("/9110"))
            self.assertEqual(c9110["fix"], f"{PROJECT}#9301")

    def test_paginates_issues_timeline_comments_and_orgs(self):
        with self.subTest(case="issues-and-milestones-past-page-1"):
            st = base_state()
            st["milestones"][PROJECT] = [
                {"number": 100 + i, "title": f"0.0.{i}", "state": "closed"} for i in range(105)
            ] + [{"number": 25, "title": VERSION, "state": "open"}]
            for i in range(105):
                st["issues"][PROJECT][str(9400 + i)] = {
                    "number": 9400 + i, "state": "open", "user": {"login": "openwiz[bot]"},
                    "labels": [{"name": "from-a-user"}], "body": f"Noise report {i}", "comments": [],
                }
                st["issues"][PROJECT][str(9600 + i)] = {
                    "number": 9600 + i, "state": "closed", "user": {"login": "openwiz[bot]"},
                    "milestone": {"number": 25, "title": VERSION}, "labels": [],
                    "body": f"Noise brief {i} without report link", "timeline": [],
                }
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 0, res.stderr)
            report = json.loads(res.stdout.strip())
            self.assertEqual(
                {c["issue"] for c in report["closed"]},
                {f"https://github.com/{PROJECT}/issues/9110", f"https://github.com/{PROJECT}/issues/9111"},
            )

        with self.subTest(case="timeline-past-page-1"):
            st = base_state()
            noise = [{"event": "labeled", "label": {"name": "triaged"}} for _ in range(105)]
            st["issues"][PROJECT]["9200"]["timeline"] = noise + st["issues"][PROJECT]["9200"]["timeline"]
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 0, res.stderr)
            report = json.loads(res.stdout.strip())
            self.assertIn(f"https://github.com/{PROJECT}/issues/9110", {c["issue"] for c in report["closed"]})

        with self.subTest(case="comments-past-page-1-dedup-and-readback"):
            st = base_state()
            st["issues"][PROJECT]["9110"]["state"] = "closed"
            st["issues"][PROJECT]["9110"]["comments"] = [
                {"id": 1000 + i, "body": f"note {i}", "user": {"login": "synthetic-owner"}} for i in range(105)
            ] + [{"id": 2000, "body": f"Fixed in {VERSION}.", "user": {"login": "openwiz[bot]"}}]
            st["issues"][PROJECT]["9111"]["comments"] = [
                {"id": 3000 + i, "body": f"note {i}", "user": {"login": "synthetic-owner"}} for i in range(105)
            ]
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 0, res.stderr)
            report = json.loads(res.stdout.strip())
            by_issue = {c["issue"]: c for c in report["closed"]}
            self.assertEqual(by_issue[f"https://github.com/{PROJECT}/issues/9110"]["public"], "found")
            self.assertEqual(by_issue[f"https://github.com/{PROJECT}/issues/9111"]["public"], "posted")
            after = self.read_state()
            self.assertEqual(len(after["issues"][PROJECT]["9110"]["comments"]), 106)
            self.assertEqual(len(after["issues"][PROJECT]["9111"]["comments"]), 106)
            self.assertEqual(after["issues"][PROJECT]["9111"]["state"], "closed")

        with self.subTest(case="orgs-past-page-1"):
            st = base_state()
            st["owner_orgs"] = [f"synthetic-org-{i:03d}" for i in range(106)]
            st["repos"][PRIVATE_REPO]["owner"] = {"login": "synthetic-org-105", "type": "Organization"}
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 0, res.stderr)
            report = json.loads(res.stdout.strip())
            self.assertEqual(len(report["closed"]), 2)

    def test_pagination_page_2_failures_fail_closed(self):
        with self.subTest(case="issues-page-2-error"):
            st = base_state()
            for i in range(105):
                st["issues"][PROJECT][str(9400 + i)] = {
                    "number": 9400 + i, "state": "open", "user": {"login": "openwiz[bot]"},
                    "labels": [{"name": "from-a-user"}], "body": f"Noise {i}", "comments": [],
                }
            st["faults"] = {f"GET repos/{PROJECT}/issues?page=2": "fail-before-write"}
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 1)
            self.assertEqual(self.read_state()["writes"], [])

        with self.subTest(case="milestones-page-2-error"):
            st = base_state()
            st["milestones"][PROJECT] = [
                {"number": 100 + i, "title": f"0.0.{i}", "state": "closed"} for i in range(105)
            ] + [{"number": 25, "title": VERSION, "state": "open"}]
            st["faults"] = {f"GET repos/{PROJECT}/milestones?page=2": "fail-before-write"}
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 1)
            self.assertEqual(self.read_state()["writes"], [])

        with self.subTest(case="timeline-page-1-and-page-2-error"):
            for fk in (f"GET repos/{PROJECT}/issues/9200/timeline", f"GET repos/{PROJECT}/issues/9200/timeline?page=2"):
                st = base_state()
                st["issues"][PROJECT]["9200"]["timeline"] = (
                    [{"event": "labeled", "label": {"name": "triaged"}} for _ in range(105)]
                    + st["issues"][PROJECT]["9200"]["timeline"]
                )
                st["faults"] = {fk: "fail-before-write"}
                self.write_state(st)
                res = self.run_close(VERSION)
                self.assertEqual(res.returncode, 1)
                self.assertEqual(self.read_state()["writes"], [])

        with self.subTest(case="comments-page-2-error"):
            st = base_state()
            st["issues"][PROJECT]["9110"]["comments"] = [
                {"id": 1000 + i, "body": f"note {i}", "user": {"login": "synthetic-owner"}} for i in range(105)
            ] + [{"id": 2000, "body": f"Fixed in {VERSION}.", "user": {"login": "openwiz[bot]"}}]
            st["faults"] = {f"GET repos/{PROJECT}/issues/9110/comments?page=2": "fail-before-write"}
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 8)
            self.assertEqual(len(self.read_state()["issues"][PROJECT]["9110"]["comments"]), 106)
            self.assertEqual(self.read_state()["issues"][PROJECT]["9110"]["state"], "open")

        with self.subTest(case="orgs-page-2-error"):
            st = base_state()
            st["owner_orgs"] = [f"synthetic-org-{i:03d}" for i in range(106)]
            st["repos"][PRIVATE_REPO]["owner"] = {"login": "synthetic-org-000", "type": "Organization"}
            st["faults"] = {"GET user/orgs?page=2": "fail-before-write"}
            self.write_state(st)
            res = self.run_close(VERSION)
            self.assertEqual(res.returncode, 1)
            self.assertEqual(self.read_state()["writes"], [])


if __name__ == "__main__":
    unittest.main()
