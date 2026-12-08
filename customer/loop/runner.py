"""One pass of the OpenWiz customer loop (openwiz.customer-loop.v1, CL2 #4897)."""

import base64
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import urllib.error
import urllib.request
from uuid import uuid4

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from context.store import store


SCHEMA = "openwiz.customer-loop.v1"
CE_SCHEMA = "openwiz.context-engine.v1"
CONNECTORS = ("imessage", "x", "linkedin")
SOURCES = ("imessage", "x", "linkedin", "email", "phone")
REPO_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
VERSION_RE = re.compile(r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$")
STRIPE_ENTRY = "openwiz-customer-loop-stripe"
STRIPE_STORES = ("macos-keychain", "linux-secret-service")
SECURITY_WORDS = re.compile(r"\b(security|vulnerabilit|exploit|unauthorized|other user|someone else'?s|leak|bypass|injection|xss|csrf)\b", re.I)
BUG_WORDS = re.compile(r"\b(bug|broken|crash|error|fail|does nothing|doesn't work|not working|hangs|freezes|stuck)\b", re.I)
REQUEST_WORDS = re.compile(r"\b(feature|request|add support|please add|would love|wish|could you add)\b", re.I)


class UsageError(ValueError):
    """Invalid pass-request input; exit 2 with no effect."""


class TargetRefused(RuntimeError):
    """Private target did not verify as private and owned; exit 3."""


class PassError(RuntimeError):
    """Runtime failure during pass; exit 1."""


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON keys")
    return result


def parse_json(text):
    return json.loads(text, object_pairs_hook=unique_object)


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def slugify(text, prefix="person"):
    cleaned = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    base = f"{prefix}-{cleaned}" if cleaned else f"{prefix}-{sha256((text or 'x').encode('utf-8')).hexdigest()[:8]}"
    return base[:64].rstrip("-")


def validate_request(raw):
    try:
        req = parse_json(raw)
    except (ValueError, RecursionError) as err:
        raise UsageError("pass-request must be valid JSON without duplicate keys") from err
    need = {"schema", "kind", "repository", "project", "connectors", "sweep", "stripe"}
    if not isinstance(req, dict) or req.keys() != need:
        raise UsageError("pass-request fields do not match openwiz.customer-loop.v1")
    if req["schema"] != SCHEMA or req["kind"] != "pass-request":
        raise UsageError("unexpected schema or kind")
    for key in ("repository", "project"):
        if not isinstance(req[key], str) or not REPO_RE.fullmatch(req[key]):
            raise UsageError(f"invalid {key}")
    conns = req["connectors"]
    if not isinstance(conns, list) or len(set(conns)) != len(conns) or any(c not in CONNECTORS for c in conns):
        raise UsageError("invalid connectors list")
    sweep = req["sweep"]
    if sweep is not None:
        if not isinstance(sweep, dict) or sweep.keys() != {"days"} or type(sweep["days"]) is not int or not 1 <= sweep["days"] <= 365:
            raise UsageError("invalid sweep window")
    stripe = req["stripe"]
    if stripe is not None:
        if (not isinstance(stripe, dict) or stripe.keys() != {"store", "entry"}
                or stripe["store"] not in STRIPE_STORES or stripe["entry"] != STRIPE_ENTRY):
            raise UsageError("invalid stripe configuration")
    return req


def run_gh(args, *, stdin_json=None, timeout=30):
    cmd = ["gh", *args]
    inp = json.dumps(stdin_json, ensure_ascii=False) if stdin_json is not None else None
    try:
        proc = subprocess.run(cmd, input=inp, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise PassError("gh invocation failed") from err
    return proc.returncode, proc.stdout, proc.stderr


def verify_private_target(repository):
    rc, out, _ = run_gh(["api", f"repos/{repository}"])
    if rc != 0:
        raise TargetRefused("repository could not be read")
    try:
        repo = parse_json(out)
    except ValueError as err:
        raise TargetRefused("repository response was not valid JSON") from err
    visibility = repo.get("visibility")
    owner = repo.get("owner") or {}
    owner_login = owner.get("login")
    owner_type = owner.get("type")
    default_branch = repo.get("default_branch")
    if (visibility != "private" or repo.get("private") is not True
            or not isinstance(owner_login, str) or owner_type not in ("User", "Organization")
            or not isinstance(default_branch, str) or not default_branch):
        raise TargetRefused("repository is not private or missing owner/default_branch")
    rc_u, out_u, _ = run_gh(["api", "user"])
    if rc_u != 0:
        raise TargetRefused("could not read authenticated owner")
    try:
        user = parse_json(out_u)
    except ValueError as err:
        raise TargetRefused("user response was not valid JSON") from err
    user_login = user.get("login")
    if not isinstance(user_login, str) or not user_login:
        raise TargetRefused("missing owner login")
    if owner_type == "User":
        owner_matches = owner_login.lower() == user_login.lower()
    else:
        rc_o, out_o, _ = run_gh(["api", f"user/memberships/orgs/{owner_login}"])
        try:
            mem = parse_json(out_o) if rc_o == 0 else {}
        except ValueError:
            mem = {}
        owner_matches = rc_o == 0 and mem.get("state") == "active"
    if not owner_matches:
        raise TargetRefused("repository owner does not match the authenticated owner")
    rc_b, _, _ = run_gh(["api", f"repos/{repository}/git/ref/heads/{default_branch}"])
    if rc_b != 0:
        raise TargetRefused("default branch does not exist")
    return {
        "schema": SCHEMA,
        "kind": "private-target",
        "repository": repository,
        "visibility": "private",
        "owner": {"login": owner_login, "type": owner_type},
        "owner_matches": True,
        "default_branch": default_branch,
        "write": "commit-to-default-branch",
    }, user_login


def gh_read_file(repository, branch, path):
    rc, out, err = run_gh(["api", f"repos/{repository}/contents/{path}?ref={branch}"])
    if rc != 0:
        if "404" in err or "Not Found" in err:
            return None, None
        raise PassError(f"could not read {path}")
    try:
        payload = parse_json(out)
        raw = base64.b64decode(payload["content"]).decode("utf-8")
        return parse_json(raw), payload["sha"]
    except (ValueError, KeyError, TypeError, UnicodeError) as err:
        raise PassError(f"invalid JSON in {path}") from err


def gh_write_file(repository, branch, path, data, existing_sha, message):
    encoded = base64.b64encode((json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")).decode("ascii")
    body = {"message": message, "content": encoded, "branch": branch}
    if existing_sha:
        body["sha"] = existing_sha
    rc, _, _ = run_gh(["api", "-X", "PUT", f"repos/{repository}/contents/{path}", "--input", "-"], stdin_json=body)
    if rc != 0:
        raise PassError(f"failed writing {path}")
    read_back, new_sha = gh_read_file(repository, branch, path)
    if read_back != data or not new_sha:
        raise PassError(f"read-back mismatch for {path}")
    return new_sha


def validate_people(data):
    if data is None:
        return {"schema": SCHEMA, "kind": "people", "verified": [], "team": [], "excluded": [], "declined": []}
    need = {"schema", "kind", "verified", "team", "excluded", "declined"}
    if not isinstance(data, dict) or data.keys() != need or data["schema"] != SCHEMA or data["kind"] != "people":
        raise PassError("invalid people.json record")
    seen_identities = set()
    seen_ids = set()
    for p in data["verified"]:
        if not isinstance(p, dict) or p.keys() != {"id", "name", "identities", "verified"}:
            raise PassError("invalid verified person entry")
        if not SLUG_RE.fullmatch(p["id"]) or p["id"] in seen_ids or not p["identities"]:
            raise PassError("duplicate or invalid verified person id")
        seen_ids.add(p["id"])
        for ident in p["identities"]:
            key = (ident["source"], ident["handle"])
            if ident["source"] not in SOURCES or key in seen_identities:
                raise PassError("duplicate or invalid identity in people.json")
            seen_identities.add(key)
    for bucket in ("team", "excluded", "declined"):
        for entry in data[bucket]:
            if not isinstance(entry, dict) or entry.keys() != {"identities", "on"} or not entry["identities"]:
                raise PassError(f"invalid {bucket} entry in people.json")
            for ident in entry["identities"]:
                key = (ident["source"], ident["handle"])
                if ident["source"] not in SOURCES or key in seen_identities:
                    raise PassError("duplicate identity across people.json lists")
                seen_identities.add(key)
    return data


def validate_waiting(data):
    if data is None:
        return {"schema": SCHEMA, "kind": "waiting-on-you", "entries": []}
    if (not isinstance(data, dict) or data.keys() != {"schema", "kind", "entries"}
            or data["schema"] != SCHEMA or data["kind"] != "waiting-on-you"
            or not isinstance(data["entries"], list)):
        raise PassError("invalid waiting-on-you.json record")
    return data


def positions_dir(create):
    try:
        root = store._state_dir().resolve() / "customer-loop"
        path = root / "positions"
        if path.resolve() != path:
            raise PassError("positions directory must not be a symlink")
        return root, path
    except store.StoreError as err:
        raise PassError(str(err)) from err


def read_positions(connector):
    root, path = positions_dir(create=False)
    try:
        with store._directory(path, create=False, private_from=root) as directory:
            fd = os.open(f"{connector}.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.geteuid():
                    raise PassError("read-positions file must be owner-only (0600)")
                rec = parse_json(stream.read().decode("utf-8"))
                if rec.get("schema") != SCHEMA or rec.get("kind") != "read-positions" or rec.get("connector") != connector:
                    raise PassError("invalid read-positions record")
                return rec["positions"]
    except FileNotFoundError:
        return []
    except (OSError, ValueError, store.StoreError) as err:
        raise PassError(f"could not read positions for {connector}") from err


def write_positions(connector, positions):
    root, path = positions_dir(create=True)
    record = {"schema": SCHEMA, "kind": "read-positions", "connector": connector, "positions": positions}
    payload = (json.dumps(record, ensure_ascii=False) + "\n").encode("utf-8")
    try:
        with store._directory(path, create=True, private_from=root) as directory:
            tmp = f".pending-{uuid4().hex}"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
            try:
                with os.fdopen(fd, "wb") as stream:
                    info = os.fstat(stream.fileno())
                    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600:
                        raise PassError("could not create owner-only read-positions file")
                    stream.write(payload)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(tmp, f"{connector}.json", src_dir_fd=directory, dst_dir_fd=directory)
            except Exception:
                try:
                    os.unlink(tmp, dir_fd=directory)
                except OSError:
                    pass
                raise
            os.fsync(directory)
    except (OSError, store.StoreError) as err:
        raise PassError(f"could not write positions for {connector}") from err


def read_stripe_payers(stripe_cfg):
    if not stripe_cfg:
        return set(), set()
    if stripe_cfg["store"] == "macos-keychain":
        cmd = ["security", "find-generic-password", "-s", stripe_cfg["entry"], "-w"]
    else:
        cmd = ["secret-tool", "lookup", "service", stripe_cfg["entry"]]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise PassError("could not read Stripe key from credential store") from err
    key = proc.stdout.strip()
    if proc.returncode != 0 or not key:
        raise PassError("Stripe key not found in credential store")
    base = os.environ.get("OPENWIZ_STRIPE_API_BASE", "https://api.stripe.com").rstrip("/")
    req = urllib.request.Request(f"{base}/v1/customers?limit=100", headers={"Authorization": f"Bearer {key}"}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = parse_json(resp.read().decode("utf-8"))
    except (urllib.error.URLError, ValueError, OSError) as err:
        raise PassError("Stripe payer lookup failed") from err
    emails = {c["email"].strip().lower() for c in data.get("data", []) if isinstance(c.get("email"), str) and c["email"].strip()}
    phones = {c["phone"].strip() for c in data.get("data", []) if isinstance(c.get("phone"), str) and c["phone"].strip()}
    return emails, phones


def build_verified_literals(people):
    result = []
    for p in people["verified"]:
        lits = []
        for value in [p["name"], *(i["handle"] for i in p["identities"])]:
            if value not in lits:
                lits.append(value)
        result.append({"person": p["id"], "literals": lits})
    return result


def classify_message(text):
    if SECURITY_WORDS.search(text):
        return "security", "yes"
    if BUG_WORDS.search(text):
        return "bug", "no"
    if REQUEST_WORDS.search(text):
        return "request", "no"
    if "?" in text:
        return "question", "no"
    return "other", "no"


def make_draft(item_type):
    if item_type == "security":
        return {
            "title": "Reported security issue requires private review",
            "body": "What goes wrong: a user reported a possible security issue.\n\nWhat was expected: private data stays isolated to its own account.\n\nHow to see it: inspect the private report details.",
            "labels": ["from-a-user"],
        }
    return {
        "title": "Reported user-facing behavior failure",
        "body": "What goes wrong: a user reported a control failing to complete its action.\n\nWhat was expected: the action completes or reports an error.\n\nHow to see it: reproduce the reported workflow from the product UI.",
        "labels": ["from-a-user"],
    }


def customer_root():
    override = os.environ.get("OPENWIZ_CUSTOMER_ROOT")
    return Path(override) if override else Path(__file__).resolve().parents[1]


def run_connector(connector, verified_identities, positions):
    root = customer_root()
    cmd = [str(root / "connectors/imessage/read")] if connector == "imessage" else [str(root / "connectors/browser/read"), connector]
    req = {"schema": SCHEMA, "kind": "connector-request", "connector": connector, "verified": verified_identities, "positions": positions}
    try:
        proc = subprocess.run(cmd, input=json.dumps(req, ensure_ascii=False), capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise PassError(f"connector {connector} failed to run") from err
    if proc.returncode not in (0, 4, 5, 6):
        raise PassError(f"connector {connector} exited {proc.returncode}")
    transcripts, run_rec = [], None
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        rec = parse_json(line)
        if rec.get("schema") == CE_SCHEMA and rec.get("kind") == "transcript":
            rec["text"] = store._redact(rec["text"])
            transcripts.append(rec)
        elif rec.get("schema") == SCHEMA and rec.get("kind") == "connector-run":
            run_rec = rec
    if run_rec is None:
        raise PassError(f"connector {connector} returned no connector-run record")
    return transcripts, run_rec["positions"]


def invoke_filer(bug_item):
    filer = customer_root() / "file/file"
    if not filer.is_file():
        return None
    try:
        proc = subprocess.run([str(filer)], input=json.dumps(bug_item, ensure_ascii=False), capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise PassError("filer command failed") from err
    if proc.returncode not in (0, 7, 8):
        raise PassError(f"filer exited {proc.returncode}")
    result = None
    for line in proc.stdout.splitlines():
        if line.strip():
            rec = parse_json(line)
            if rec.get("schema") == SCHEMA and rec.get("kind") == "filing-result":
                result = rec
    if result is None:
        raise PassError("filer produced no filing-result")
    return result


def invoke_release_closer(version):
    closer = customer_root() / "release/close"
    if not closer.is_file():
        return None
    try:
        proc = subprocess.run([str(closer), version], capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise PassError("release closer failed") from err
    if proc.returncode not in (0, 8, 9):
        raise PassError(f"release closer exited {proc.returncode}")
    for line in proc.stdout.splitlines():
        if line.strip():
            rec = parse_json(line)
            if rec.get("schema") == SCHEMA and rec.get("kind") == "release-closing":
                return rec
    return None


def main():
    try:
        req = validate_request(sys.stdin.read())
    except UsageError as err:
        print(f"customer-loop: {err}", file=sys.stderr)
        sys.exit(2)

    report = {
        "schema": SCHEMA,
        "kind": "pass-report",
        "identity": None,
        "target": "unchanged",
        "read": 0,
        "proposed": 0,
        "verified": 0,
        "filed": 0,
        "linked": 0,
        "advisories": 0,
        "held": 0,
        "refused": 0,
        "uncertain": 0,
        "drafts": 0,
        "sent": 0,
    }

    try:
        target, owner_login = verify_private_target(req["repository"])
    except TargetRefused as err:
        report["target"] = "refused"
        print(json.dumps(report, ensure_ascii=False))
        print(f"customer-loop: refused target ({err})", file=sys.stderr)
        sys.exit(3)

    branch = target["default_branch"]
    repo = req["repository"]

    try:
        people_raw, people_sha = gh_read_file(repo, branch, "people.json")
        people = validate_people(people_raw)
        waiting_raw, waiting_sha = gh_read_file(repo, branch, "waiting-on-you.json")
        waiting = validate_waiting(waiting_raw)
        initial_waiting_count = len(waiting["entries"])

        blocked_keys = {
            (i["source"], i["handle"])
            for b in ("team", "excluded", "declined")
            for e in people[b]
            for i in e["identities"]
        }
        verified_by_key = {
            (i["source"], i["handle"]): p
            for p in people["verified"]
            for i in p["identities"]
        }
        pending_verify_keys = {
            (e["identity"]["source"], e["identity"]["handle"])
            for e in waiting["entries"]
            if e.get("about") == "verify"
        }

        people_changed = people_raw is None
        waiting_changed = waiting_raw is None
        now = utc_now()

        # Apply recorded owner yes/no answers to pending verify proposals
        decisions_path = os.environ.get("OPENWIZ_CUSTOMER_DECISIONS")
        if decisions_path and Path(decisions_path).is_file():
            answers = parse_json(Path(decisions_path).read_text(encoding="utf-8"))
            remaining = []
            for entry in waiting["entries"]:
                dec_id = entry.get("ledger", {}).get("id")
                if entry.get("about") == "verify" and dec_id in answers:
                    ans = answers[dec_id]
                    ident = entry["identity"]
                    key = (ident["source"], ident["handle"])
                    if ans.get("answer") == "yes" and key not in blocked_keys and key not in verified_by_key:
                        pid = slugify(ans.get("name") or ident["handle"])
                        existing_ids = {p["id"] for p in people["verified"]}
                        while pid in existing_ids:
                            pid = f"{pid[:59]}-{len(existing_ids) + 1}"
                        person = {
                            "id": pid,
                            "name": store._redact(ans.get("name") or ident["handle"]),
                            "identities": [ident],
                            "verified": {"by": "owner", "on": now, "decision": dec_id},
                        }
                        people["verified"].append(person)
                        verified_by_key[key] = person
                        people_changed = True
                        report["verified"] += 1
                    elif ans.get("answer") == "no" and key not in blocked_keys:
                        people["declined"].append({"identities": [ident], "on": now})
                        blocked_keys.add(key)
                        people_changed = True
                    pending_verify_keys.discard(key)
                    waiting_changed = True
                else:
                    remaining.append(entry)
            waiting["entries"] = remaining

        # Stripe auto-verification + first-time sweep proposals
        stripe_emails, stripe_phones = read_stripe_payers(req["stripe"])
        sweep_path = os.environ.get("OPENWIZ_CUSTOMER_SWEEP_FILE")
        candidates = []
        if req["sweep"] is not None and sweep_path and Path(sweep_path).is_file():
            candidates = parse_json(Path(sweep_path).read_text(encoding="utf-8"))
        for cand in candidates:
            key = (cand["source"], cand["handle"])
            if key in blocked_keys or key in verified_by_key:
                continue
            handle_norm = cand["handle"].strip().lower()
            match = "email" if handle_norm in stripe_emails else ("phone" if cand["handle"].strip() in stripe_phones else None)
            if match:
                pid = slugify(cand.get("name") or cand["handle"])
                existing_ids = {p["id"] for p in people["verified"]}
                while pid in existing_ids:
                    pid = f"{pid[:59]}-{len(existing_ids) + 1}"
                person = {
                    "id": pid,
                    "name": store._redact(cand.get("name") or cand["handle"]),
                    "identities": [{"source": cand["source"], "handle": cand["handle"]}],
                    "verified": {"by": "payment", "on": now, "provider": "stripe", "match": match},
                }
                people["verified"].append(person)
                verified_by_key[key] = person
                people_changed = True
                report["verified"] += 1
            elif cand.get("mentions_product") and key not in pending_verify_keys:
                dec_id = f"item-verify-{sha256(f'{key[0]}:{key[1]}'.encode('utf-8')).hexdigest()[:8]}"
                waiting["entries"].append({
                    "about": "verify",
                    "identity": {"source": cand["source"], "handle": cand["handle"]},
                    "ledger": {
                        "schema": CE_SCHEMA,
                        "kind": "ledger-item",
                        "id": dec_id,
                        "state": {
                            "kind": "Decide",
                            "question": f"Verify {cand['handle']} on {cand['source']}?",
                            "recommendation": store._redact(cand.get("reason") or "Mentioned the product in conversation."),
                        },
                    },
                })
                pending_verify_keys.add(key)
                waiting_changed = True
                report["proposed"] += 1

        # Write people.json first if changed so blob SHA is current for filer handoff
        if people_changed:
            verify_private_target(repo)
            people_sha = gh_write_file(repo, branch, "people.json", people, people_sha, "Update verified people")
            report["target"] = "written"

        # Read turned-on connectors for verified people only
        new_positions = {}
        customer_cache = {}
        dirty_customers = set()
        verified_literals = build_verified_literals(people)

        for connector in req["connectors"]:
            conn_verified = [i for p in people["verified"] for i in p["identities"] if i["source"] == connector]
            pos = read_positions(connector)
            transcripts, next_pos = run_connector(connector, conn_verified, pos)
            new_positions[connector] = next_pos
            for tr in transcripts:
                person = next((p for p in people["verified"] if p["name"] == tr["author"]), None)
                if person is None:
                    continue
                report["read"] += 1
                pid = person["id"]
                if pid not in customer_cache:
                    c_raw, c_sha = gh_read_file(repo, branch, f"customers/{pid}.json")
                    c_data = c_raw if c_raw is not None else {"schema": SCHEMA, "kind": "customer-file", "person": pid, "waiting": False, "items": []}
                    customer_cache[pid] = (c_data, c_sha)
                c_data, _ = customer_cache[pid]
                source_ref = {"source": tr["source"], "conversation": tr["conversation"], "message_id": tr["message_id"]}
                if any(it.get("from") == source_ref for it in c_data["items"]):
                    continue
                item_type, sec_flag = classify_message(tr["text"])
                item_id = f"item-{item_type}-{sha256(json.dumps(source_ref, sort_keys=True).encode('utf-8')).hexdigest()[:8]}"
                links = []
                ledger_state = None
                if item_type in ("bug", "security") and people_sha:
                    bug_item = {
                        "schema": SCHEMA,
                        "kind": "bug-item",
                        "item": item_id,
                        "person": pid,
                        "project": req["project"],
                        "asked": tr["text"],
                        "security": sec_flag,
                        "draft": make_draft(item_type),
                        "hold": {"first": False, "owner_yes": None},
                        "verified_literals": verified_literals,
                        "people_file": {"repository": repo, "path": "people.json", "blob": people_sha, "verified": len(people["verified"])},
                    }
                    fres = invoke_filer(bug_item)
                    if fres is not None:
                        report["identity"] = fres["identity"]
                        outc = fres["outcome"]
                        if outc == "filed" and fres.get("route") == "issue":
                            report["filed"] += 1
                            issue_url = fres["issue"]
                            links = [{"rel": "issue", "link": issue_url}]
                            ledger_state = {"kind": "Ticketed", "issue": issue_url}
                            draft_text = f"Thanks for telling me. You can watch it here; it will close when the fix ships: {issue_url}"
                        elif outc == "filed" and fres.get("route") == "advisory":
                            report["advisories"] += 1
                            links = [{"rel": "advisory"}]
                            draft_text = "Thank you for telling me. I am looking into this privately and will tell you when it is fixed."
                            ledger_state = {"kind": "Reply", "draft": draft_text, "approval": "pending", "sent_by_engine": False}
                        elif outc == "linked":
                            report["linked"] += 1
                            issue_url = fres["issue"]
                            links = [{"rel": "issue", "link": issue_url}]
                            ledger_state = {"kind": "Ticketed", "issue": issue_url}
                            draft_text = f"Thanks for telling me. There is already an open issue you can watch here: {issue_url}"
                        elif outc == "held":
                            report["held"] += 1
                            ledger_state = {"kind": "Decide", "question": "File the first public issue?", "recommendation": "Review the draft before filing."}
                            draft_text = None
                        elif outc == "refused":
                            report["refused"] += 1
                            ledger_state = {"kind": "Decide", "question": "Privacy check refused this draft. Rewrite it?", "recommendation": "Rewrite without identifying details."}
                            draft_text = None
                        else:
                            report["uncertain"] += 1
                            ledger_state = {"kind": "Decide", "question": "Reconcile uncertain filing result?", "recommendation": "Read the project repository before retrying."}
                            draft_text = None
                        if draft_text:
                            waiting["entries"].append({
                                "about": "draft",
                                "person": pid,
                                "ledger": {
                                    "schema": CE_SCHEMA,
                                    "kind": "ledger-item",
                                    "id": f"draft-{item_id}",
                                    "state": {"kind": "Reply", "draft": draft_text, "approval": "pending", "sent_by_engine": False},
                                },
                            })
                            waiting_changed = True
                            report["drafts"] += 1
                if ledger_state is None:
                    draft_text = "Thanks for reaching out. I noted your message and will follow up soon."
                    ledger_state = {"kind": "Reply", "draft": draft_text, "approval": "pending", "sent_by_engine": False}
                    waiting["entries"].append({
                        "about": "draft",
                        "person": pid,
                        "ledger": {
                            "schema": CE_SCHEMA,
                            "kind": "ledger-item",
                            "id": f"draft-{item_id}",
                            "state": dict(ledger_state),
                        },
                    })
                    waiting_changed = True
                    report["drafts"] += 1
                c_data["items"].append({
                    "type": item_type,
                    "asked": tr["text"],
                    "from": source_ref,
                    "ledger": {"schema": CE_SCHEMA, "kind": "ledger-item", "id": item_id, "state": ledger_state},
                    "links": links,
                })
                c_data["waiting"] = True
                dirty_customers.add(pid)

        # Optional release closing handoff
        rel_version = os.environ.get("OPENWIZ_RELEASE_VERSION", "").strip()
        if rel_version and VERSION_RE.fullmatch(rel_version):
            rel = invoke_release_closer(rel_version)
            if rel is not None:
                report["identity"] = rel.get("identity") or report["identity"]
                report["drafts"] += len(rel.get("drafts", []))

        # Write changed customer files and waiting-on-you.json to private target
        if dirty_customers or waiting_changed:
            verify_private_target(repo)
            for pid in sorted(dirty_customers):
                c_data, c_sha = customer_cache[pid]
                gh_write_file(repo, branch, f"customers/{pid}.json", c_data, c_sha, f"Update customer file {pid}")
            if waiting_changed:
                gh_write_file(repo, branch, "waiting-on-you.json", waiting, waiting_sha, "Update waiting-on-you")
            report["target"] = "written"

        # Update local read positions ONLY AFTER all private writes have been read back
        for connector, next_pos in new_positions.items():
            write_positions(connector, next_pos)

        if len(waiting["entries"]) > initial_waiting_count:
            grew = len(waiting["entries"]) - initial_waiting_count
            print(f"customer-loop: {grew} new item(s) waiting on you in {repo}/waiting-on-you.json", file=sys.stderr)

        print(json.dumps(report, ensure_ascii=False))
        sys.exit(0)
    except PassError as err:
        print(f"customer-loop: {err}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
