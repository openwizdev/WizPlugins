import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import unicodedata
from urllib.parse import quote

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from context.store import store

SCHEMA = "openwiz.customer-loop.v1"
CE_SCHEMA = "openwiz.context-engine.v1"
TS_SCHEMA = "openwiz.token-service.v1"
LABEL_NAME = "from-a-user"
LABEL_DESC = "A bug a user told the owner about, written in our own words; nothing identifies them"
SECURITY_DRAFT = "Thank you for telling me. I am looking into this privately and will tell you when it is fixed."
OPENSSL = "/usr/bin/openssl"
OAEP = ("-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256", "-pkeyopt", "rsa_mgf1_md:sha256")
TS_REFUSALS = {"usage": 2, "one-owner": 2, "not-installed": 3, "permission": 5, "github": 5, "expiry": 5, "unavailable": 1}

SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{0,63}$")
REPO_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}$")
LOGIN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SHA1_RE = re.compile(r"^[0-9a-f]{40}$")
BRANCH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$")
ISSUE_URL_RE = re.compile(r"^https://github\.com/[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+/issues/[1-9][0-9]*$")
STOPWORDS = frozenset("a an the on in at to of for with by from is are was were be it its this that when and or".split())

DECIDERS = ("Jake",)
THREAD_RE = re.compile(r"\bthr_[A-Za-z0-9][A-Za-z0-9_-]*")
CLOUD_ID_RE = re.compile(r"\b(?:(?:proj|prj|mch|usr|acct|auto)_[A-Za-z0-9]+|cr_(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}|(?:syn|web)[A-Za-z0-9]*))")
HOME_RE = re.compile(r"/(?:Users|home)/([^/\s\"'`<>:;,()\[\]{}]+)")
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}")
HELPER_STATE_RE = re.compile(r"\b(?:snapshot|window)\.([A-Za-z0-9]+)/state\.json\b|helper-checks/\S*?\b(?:snapshot|window)\.([A-Za-z0-9]+)")
CPU_FACT_RE = re.compile(r"\b[0-9]+(?:\.[0-9]+)?[\s-]*(?:v?CPUs?|cores?)\b|\b(?:cpu\.max|CPU quota|quota)\b[^.;]*?\b[0-9]+\b", re.IGNORECASE)
OWNER_MACHINE_RE = re.compile(r"\b(?:the PC|PC's|the Mac|Mac's|owner's|owner machine|host's|Jake's)(?![A-Za-z0-9])", re.IGNORECASE)
INVENTED_RE = re.compile(r"\b(?:for example|e\.g\.|invented|hypothetical|synthetic|imagine)", re.IGNORECASE)
ABBREV_RE = re.compile(r"\b(?:e\.g|i\.e|etc|vs|cf)\.", re.IGNORECASE)
SENT_END_RE = re.compile(r"[.!?](?=\s|$)")
COMMENT_RE = re.compile(r"^\s*(?:#+|//+|/?\*+|>+|--)?\s*")
PHONE_SPAN_RE = re.compile(
    r"(?<![A-Za-z0-9_])[+＋]?\d[\d .()\u3000\uff0e\uff08\uff09\uff0d\u2010\u2011\u2013\u2014-]{5,}\d(?![A-Za-z0-9_])"
)
HANDLE_AT_RE = re.compile(r"(?<![A-Za-z0-9._%+-])@[A-Za-z0-9_][A-Za-z0-9_-]{1,}")


class UsageError(ValueError):
    pass


class FilerError(RuntimeError):
    pass


class NotFoundError(FilerError):
    pass


class UncertainError(FilerError):
    pass


def unique_pairs(pairs):
    out = dict(pairs)
    if len(out) != len(pairs):
        raise ValueError("duplicate JSON key")
    return out


def parse_json(text):
    return json.loads(text, object_pairs_hook=unique_pairs)


def is_nonempty_text(val, max_len=None):
    return (isinstance(val, str) and bool(re.search(r"\S", val)) and not store._has_secret(val)
            and (max_len is None or len(val) <= max_len))


def is_line(val, max_len=None):
    return is_nonempty_text(val, max_len) and "\n" not in val and "\r" not in val


def git_blob(raw):
    return hashlib.sha1(b"blob %d\0" % len(raw) + raw).hexdigest()


def emit(records):
    sys.stdout.write("".join(json.dumps(r, ensure_ascii=True, separators=(",", ":")) + "\n" for r in records))


def validate_bug_item(data):
    try:
        obj = parse_json(data.decode("utf-8"))
    except (UnicodeError, ValueError, RecursionError) as err:
        raise UsageError("invalid bug-item JSON") from err
    keys = {"schema", "kind", "item", "person", "project", "asked", "security",
            "draft", "hold", "verified_literals", "people_file"}
    if not isinstance(obj, dict) or obj.keys() != keys:
        raise UsageError("invalid bug-item fields")
    if obj["schema"] != SCHEMA or obj["kind"] != "bug-item":
        raise UsageError("invalid bug-item schema or kind")
    if (not store._is_id(obj["item"]) or not isinstance(obj["person"], str) or not SLUG_RE.fullmatch(obj["person"])
            or not isinstance(obj["project"], str) or not REPO_RE.fullmatch(obj["project"])
            or not is_nonempty_text(obj["asked"]) or obj["security"] not in ("no", "yes", "unsure")):
        raise UsageError("invalid bug-item attributes")
    draft = obj["draft"]
    if (not isinstance(draft, dict) or draft.keys() != {"title", "body", "labels"}
            or not is_line(draft["title"], 256) or not is_nonempty_text(draft["body"], 65536)
            or draft["labels"] != [LABEL_NAME]):
        raise UsageError("invalid bug-item draft")
    hold = obj["hold"]
    if (not isinstance(hold, dict) or hold.keys() != {"first", "owner_yes"} or type(hold["first"]) is not bool
            or not (hold["owner_yes"] is None or (isinstance(hold["owner_yes"], str) and SHA256_RE.fullmatch(hold["owner_yes"])))):
        raise UsageError("invalid bug-item hold")
    pf = obj["people_file"]
    if (not isinstance(pf, dict) or pf.keys() != {"repository", "path", "blob", "verified"}
            or not isinstance(pf["repository"], str) or not REPO_RE.fullmatch(pf["repository"])
            or pf["path"] != "people.json" or not isinstance(pf["blob"], str) or not SHA1_RE.fullmatch(pf["blob"])
            or type(pf["verified"]) is not int or not (1 <= pf["verified"] <= 1_000_000)):
        raise UsageError("invalid people_file")
    vlit = obj["verified_literals"]
    if not isinstance(vlit, list) or not vlit:
        raise UsageError("invalid verified_literals")
    seen_entries = set()
    for entry in vlit:
        if (not isinstance(entry, dict) or entry.keys() != {"person", "literals"}
                or not isinstance(entry["person"], str) or not SLUG_RE.fullmatch(entry["person"])
                or not isinstance(entry["literals"], list) or not entry["literals"]
                or not all(is_line(x) for x in entry["literals"])
                or len(set(entry["literals"])) != len(entry["literals"])):
            raise UsageError("invalid verified_literals entry")
        key = json.dumps(entry, sort_keys=True)
        if key in seen_entries:
            raise UsageError("duplicate verified_literals entry")
        seen_entries.add(key)
    return obj


def gh_api(endpoint, *, method="GET", payload=None, token=None, create=False, clear_token=False):
    cmd = ["gh", "api"]
    if method != "GET":
        cmd += ["-X", method]
    cmd.append(endpoint)
    stdin_text = None
    if payload is not None:
        cmd += ["--input", "-"]
        stdin_text = json.dumps(payload, ensure_ascii=False)
    env = dict(os.environ)
    if token is not None:
        env["GH_TOKEN"] = token
    elif clear_token:
        env.pop("GH_TOKEN", None)
    try:
        proc = subprocess.run(cmd, input=stdin_text, text=True, capture_output=True, env=env, timeout=30)
    except subprocess.TimeoutExpired as err:
        raise (UncertainError if create else FilerError)("GitHub request timed out") from err
    except OSError as err:
        raise FilerError("could not run gh") from err
    if proc.returncode != 0:
        err_text = proc.stderr or ""
        if "404" in err_text or "Not Found" in err_text:
            raise NotFoundError("not found")
        if create and not any(code in err_text for code in ("400", "401", "403", "422")):
            raise UncertainError("create response lost or uncertain")
        raise FilerError("GitHub API call failed")
    if not proc.stdout.strip():
        raise (UncertainError if create else FilerError)("empty GitHub API response")
    try:
        return parse_json(proc.stdout)
    except (ValueError, RecursionError) as err:
        raise (UncertainError if create else FilerError)("unreadable GitHub API response") from err


def run_openssl(args, data=b"", fds=()):
    try:
        proc = subprocess.run([OPENSSL, *args], input=data, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, env={}, pass_fds=fds, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    return proc.stdout if proc.returncode == 0 else None


def open_sealed_token(sealed, private_pem):
    try:
        raw = base64.b64decode(sealed, validate=True)
    except ValueError:
        return None
    if not raw or len(raw) % 384 or len(raw) > 8 * 384:
        return None
    parts = []
    for pos in range(0, len(raw), 384):
        r_fd, w_fd = os.pipe()
        try:
            os.set_inheritable(r_fd, True)
            with os.fdopen(w_fd, "wb") as writer:
                writer.write(private_pem)
            chunk = run_openssl(["pkeyutl", "-decrypt", "-inkey", f"/dev/fd/{r_fd}", *OAEP],
                                raw[pos:pos + 384], fds=(r_fd,))
        finally:
            os.close(r_fd)
        if chunk is None:
            return None
        parts.append(chunk)
    try:
        token = b"".join(parts).decode("ascii")
    except UnicodeDecodeError:
        return None
    return token if re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", token) else None


def mint_app_token(project):
    service = os.environ.get("OPENWIZ_TOKEN_SERVICE", "").strip()
    if not service:
        return None
    route = os.environ.get("OPENWIZ_TOKEN_SERVICE_ROUTE", "local").strip() or "local"
    reason = None
    if route == "pairing":
        if os.environ.get("OPENWIZ_TOKEN_SERVICE_READBACK") != "passed":
            reason = "pairing-off"
        elif any(ch in service for ch in ("'", "\n", "\r", "\0")):
            reason = "unreachable"
        else:
            argv = ["room-cli", "mac", "run", "--stdin", f"python3 -I '{service}' mint"]
    elif route == "local":
        if not os.path.isabs(service) or any(ch in service for ch in ("\n", "\r", "\0")):
            reason = "unreachable"
        else:
            argv = [sys.executable, "-I", service, "mint"]
    else:
        reason = "unreachable"

    if reason is None:
        priv = run_openssl(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072"])
        pub = run_openssl(["pkey", "-pubout"], priv) if priv else None
        if not priv or not pub:
            reason = "unavailable"
        else:
            perms = {"issues": "write", "metadata": "read"}
            req = json.dumps({
                "schema": TS_SCHEMA,
                "kind": "request",
                "requester": "customer-loop-filer",
                "answer_key": pub.decode("ascii"),
                "repositories": [project],
                "permissions": perms,
            }, ensure_ascii=True).encode("utf-8") + b"\n"
            try:
                proc = subprocess.run(argv, input=req, stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL, timeout=60)
            except (OSError, subprocess.SubprocessError):
                reason = "unreachable"
            else:
                try:
                    msg = parse_json(proc.stdout.decode("utf-8").strip())
                except (UnicodeError, ValueError, RecursionError):
                    msg = None
                if proc.returncode == 0 and isinstance(msg, dict):
                    now = int(time.time())
                    exp = msg.get("expires_at")
                    repos = msg.get("repositories")
                    if (msg.get("schema") == TS_SCHEMA and msg.get("kind") == "answer"
                            and isinstance(repos, list) and len(repos) == 1
                            and isinstance(repos[0], str) and repos[0].casefold() == project.casefold()
                            and msg.get("permissions") == perms and type(exp) is int
                            and now + 300 < exp <= now + 3900 and isinstance(msg.get("sealed_token"), str)):
                        token = open_sealed_token(msg["sealed_token"], priv)
                        if token:
                            return token
                    reason = "expiry" if (type(exp) is int and not (now + 300 < exp <= now + 3900)) else "bad-answer"
                elif (isinstance(msg, dict) and msg.get("schema") == TS_SCHEMA and msg.get("kind") == "refusal"
                      and TS_REFUSALS.get(msg.get("refusal")) == proc.returncode):
                    reason = msg["refusal"]
                else:
                    reason = "bad-answer" if isinstance(msg, dict) else "unreachable"
    print(f"openwiz: no openwiz[bot] token ({reason}); using the owner's GitHub account", file=sys.stderr)
    return None


def get_owner_login(clear_token=False):
    user = gh_api("user", clear_token=clear_token)
    login = user.get("login") if isinstance(user, dict) else None
    if not isinstance(login, str) or not LOGIN_RE.fullmatch(login):
        raise FilerError("could not determine signed-in GitHub owner login")
    return login


def verify_private_target(repo, owner_login):
    meta = gh_api(f"repos/{repo}")
    if not isinstance(meta, dict):
        raise FilerError("unreadable private target metadata")
    owner = meta.get("owner")
    branch = meta.get("default_branch")
    if (meta.get("visibility") != "private" or meta.get("private") is False
            or not isinstance(owner, dict) or not isinstance(owner.get("login"), str)
            or owner.get("type") not in ("User", "Organization")
            or not isinstance(branch, str) or not BRANCH_RE.fullmatch(branch)):
        raise FilerError("target repository is not a valid private target")
    if owner["type"] == "User":
        if owner["login"].casefold() != owner_login.casefold():
            raise FilerError("target repository owner does not match signed-in owner")
    else:
        orgs = gh_api("user/orgs")
        if not isinstance(orgs, list) or not any(
                isinstance(o, dict) and isinstance(o.get("login"), str)
                and o["login"].casefold() == owner["login"].casefold() for o in orgs):
            raise FilerError("signed-in owner does not belong to target organization")
    br = gh_api(f"repos/{repo}/branches/{quote(branch, safe='')}")
    if not isinstance(br, dict) or br.get("name") != branch:
        raise FilerError("target default branch does not exist")
    return branch


def read_private_file(repo, branch, path):
    obj = gh_api(f"repos/{repo}/contents/{path}?ref={quote(branch, safe='')}")
    if (not isinstance(obj, dict) or obj.get("type") != "file"
            or not isinstance(obj.get("sha"), str) or not SHA1_RE.fullmatch(obj["sha"])
            or not isinstance(obj.get("content"), str)):
        raise FilerError(f"unreadable private file {path}")
    try:
        raw = base64.b64decode(obj["content"].encode("ascii"))
    except (UnicodeError, ValueError) as err:
        raise FilerError(f"corrupt base64 in {path}") from err
    if git_blob(raw) != obj["sha"]:
        raise FilerError(f"blob digest mismatch reading {path}")
    return raw, obj["sha"]


def write_private_file(repo, owner_login, path, obj, prev_sha, message):
    branch = verify_private_target(repo, owner_login)
    raw = (json.dumps(obj, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    expected_sha = git_blob(raw)
    body = {"message": message, "content": base64.b64encode(raw).decode("ascii"), "branch": branch}
    if prev_sha is not None:
        body["sha"] = prev_sha
    gh_api(f"repos/{repo}/contents/{path}", method="PUT", payload=body)
    read_raw, read_sha = read_private_file(repo, branch, path)
    if read_sha != expected_sha or read_raw != raw:
        raise FilerError(f"read-back mismatch after writing {path}")
    return read_sha


def verify_people_handoff(bug, owner_login):
    pf = bug["people_file"]
    try:
        branch = verify_private_target(pf["repository"], owner_login)
    except FilerError:
        return None, False
    try:
        raw, sha = read_private_file(pf["repository"], branch, "people.json")
        if sha != pf["blob"]:
            return branch, False
        people = parse_json(raw.decode("utf-8"))
        if (not isinstance(people, dict)
                or people.keys() != {"schema", "kind", "verified", "team", "excluded", "declined"}
                or people["schema"] != SCHEMA or people["kind"] != "people"
                or not isinstance(people["verified"], list) or len(people["verified"]) != pf["verified"]):
            return branch, False
        rebuilt = []
        for p in people["verified"]:
            if (not isinstance(p, dict) or not isinstance(p.get("id"), str) or not isinstance(p.get("name"), str)
                    or not isinstance(p.get("identities"), list) or not p["identities"]
                    or not all(isinstance(i, dict) and isinstance(i.get("handle"), str) for i in p["identities"])):
                return branch, False
            lits = list(dict.fromkeys([p["name"]] + [i["handle"] for i in p["identities"]]))
            rebuilt.append({"person": p["id"], "literals": lits})
        if rebuilt != bug["verified_literals"] or bug["person"] not in {e["person"] for e in rebuilt}:
            return branch, False
        return branch, True
    except (FilerError, UnicodeError, ValueError, KeyError, TypeError):
        return branch, False


def load_owner_literals():
    path_str = os.environ.get("OPENWIZ_PRIVACY_LITERALS", "").strip()
    if not path_str:
        return None
    path = Path(path_str)
    try:
        if not path.is_file():
            return None
        lines = path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError):
        return None
    if not lines or any(not x.strip() for x in lines):
        return None
    return lines


def allowed_email(value):
    local, domain = value.rsplit("@", 1)
    return (domain in {"example.com", "example.org", "example.net", "example.invalid"}
            or domain.endswith(".example") or domain == "users.noreply.github.com"
            or (domain == "github.com" and local in {"noreply", "git", "user", "pass"}))


def machine_fact(lines, n):
    prev = COMMENT_RE.sub("", lines[n - 2]) if n > 1 else ""
    curr = COMMENT_RE.sub("", lines[n - 1])
    nxt = COMMENT_RE.sub("", lines[n]) if n < len(lines) else ""
    text = prev + " " + curr
    start, end = len(prev) + 1, len(text)
    masked = ABBREV_RE.sub(lambda m: m[0].replace(".", "_"), text)
    near = text + " " + nxt
    for fact in CPU_FACT_RE.finditer(masked):
        if not start < fact.end() <= end:
            continue
        low = 0 if fact.start() < start else start
        before = [m.end() for m in SENT_END_RE.finditer(masked, low, fact.start())]
        after = SENT_END_RE.search(masked, fact.end(), end)
        stmt = text[before[-1] if before else low:after.end() if after else end]
        if OWNER_MACHINE_RE.search(near) and not INVENTED_RE.search(stmt):
            return True
    return False


def normalize_words(text):
    return re.sub(r"[^a-z0-9]+", " ", text.casefold()).strip()


def asked_sentences(asked):
    sents = []
    full = normalize_words(asked)
    if len(full.split()) >= 3:
        sents.append(full)
    for part in re.split(r"[.!?\n;]+", asked):
        norm = normalize_words(part)
        if len(norm.split()) >= 4 or len(norm) >= 20:
            if norm not in sents:
                sents.append(norm)
    return sents


def phone_digits(text):
    out = []
    for ch in text:
        d = unicodedata.decimal(ch, None)
        if d is not None:
            out.append(str(d))
    return "".join(out)


def word_boundary_match(low, token):
    if not token:
        return False
    left = r"(?<![A-Za-z0-9_])" if token[0].isascii() and (token[0].isalnum() or token[0] in "_@") else ""
    right = r"(?![A-Za-z0-9_])" if token[-1].isascii() and (token[-1].isalnum() or token[-1] == "_") else ""
    return bool(re.search(rf"{left}{re.escape(token)}{right}", low))


def person_literal_match(line, person_lits):
    low = line.casefold()
    spans = [phone_digits(m[0]) for m in PHONE_SPAN_RE.finditer(line)]
    for lit in person_lits:
        lit_low = lit.casefold()
        if word_boundary_match(low, lit_low):
            return True
        if lit_low.startswith("@") and len(lit_low) >= 2 and word_boundary_match(low, lit_low[1:]):
            return True
        digs = phone_digits(lit)
        if len(digs) >= 7 and not re.search(r"[A-Za-z]", lit):
            tail = digs[-7:]
            for sp in spans:
                if len(sp) >= 7 and (digs in sp or sp in digs or sp.endswith(tail)):
                    return True
    return False


def check_privacy(draft, asked, verified_literals, owner_literals):
    person_lits = [lit for entry in verified_literals for lit in entry["literals"]]
    sents = asked_sentences(asked)
    names_re = re.compile(r'["“”]|\b(?:' + "|".join(re.escape(x) for x in DECIDERS) + r")\b")
    for field in ("title", "body"):
        lines = draft[field].splitlines() or [""]
        prev_line, prev_named = "", False
        for n, line in enumerate(lines, 1):
            if person_literal_match(line, person_lits):
                return {"rule": "person-literal", "field": field, "line": n}
            norm_line = normalize_words(line)
            if any(re.search(rf"(?<!\w){re.escape(s)}(?!\w)", norm_line) for s in sents):
                return {"rule": "copied-sentence", "field": field, "line": n}
            if any(not m[0].startswith(("thr_syn", "thr_web")) for m in THREAD_RE.finditer(line)):
                return {"rule": "T1", "field": field, "line": n}
            positions, quoted = [], False
            for m in names_re.finditer(line):
                if m[0] in ('"', "“", "”"):
                    quoted = not quoted
                elif not quoted:
                    positions.append(m.start())
            if any(re.search(r'^[^"“”]*:(?:\*\*)?\s*\\?["“”]', line[p:]) for p in positions):
                return {"rule": "T2", "field": field, "line": n}
            if line.lstrip().startswith(">") and prev_named and re.search(r":(?:\*\*)?\s*$", prev_line):
                return {"rule": "T2", "field": field, "line": n}
            bad_id = any(not re.match(r"^(?:proj|prj|mch|usr|acct|auto|cr)_(?:syn|web)", m[0]) for m in CLOUD_ID_RE.finditer(line))
            bad_home = any(m[1] not in {"runner", "cache", "token", "secret", "someone"}
                           and not m[1].startswith(("synthetic", "example")) for m in HOME_RE.finditer(line))
            bad_email = any(not allowed_email(m[0]) for m in EMAIL_RE.finditer(line))
            bad_helper = any(not re.fullmatch("X+", m[1] or m[2]) for m in HELPER_STATE_RE.finditer(line))
            bad_phone = any(not re.fullmatch(r"[\d.]+|\d{4}-\d\d-\d\d.*", m[0]) for m in PHONE_SPAN_RE.finditer(line))
            bad_at = bool(HANDLE_AT_RE.search(line))
            if (bad_id or bad_home or bad_email or bad_helper or machine_fact(lines, n)
                    or store._has_secret(line) or bad_phone or bad_at
                    or any(lit in line for lit in owner_literals)):
                return {"rule": "T3", "field": field, "line": n}
            prev_line, prev_named = line, bool(positions)
        full_norm = normalize_words(draft[field])
        if any(re.search(rf"(?<!\w){re.escape(s)}(?!\w)", full_norm) for s in sents):
            return {"rule": "copied-sentence", "field": field, "line": 1}
    return None


def content_tokens(text):
    return {w for w in normalize_words(text).split() if w not in STOPWORDS}


def find_matching_open_issues(project, draft, token, clear_token=False):
    open_issues = []
    truncated = True
    for page in range(1, 21):
        batch = gh_api(f"repos/{project}/issues?state=open&per_page=100&page={page}",
                       token=token, clear_token=clear_token)
        if not isinstance(batch, list):
            raise FilerError("invalid open issues list")
        open_issues.extend(it for it in batch if isinstance(it, dict) and "pull_request" not in it)
        if len(batch) < 100:
            truncated = False
            break
    if truncated:
        raise FilerError("open issues list exceeded pagination limit; refusing incomplete read")
    d_title = normalize_words(draft["title"])
    d_body = normalize_words(draft["body"])
    d_toks = content_tokens(draft["title"])
    matches = []
    for it in open_issues:
        t = it.get("title") or ""
        b = it.get("body") or ""
        url = it.get("html_url") or ""
        if not isinstance(t, str) or not isinstance(b, str) or not ISSUE_URL_RE.fullmatch(url):
            raise FilerError("incomplete open issue record")
        i_title = normalize_words(t)
        i_toks = content_tokens(t)
        if (i_title == d_title or (d_body and normalize_words(b) == d_body)
                or (d_toks and i_toks == d_toks)):
            matches.append(it)
    return matches


def load_or_init_private(repo, branch, path, default_obj, expected_kind):
    try:
        raw, sha = read_private_file(repo, branch, path)
    except NotFoundError:
        return default_obj, None
    try:
        doc = parse_json(raw.decode("utf-8"))
    except (UnicodeError, ValueError, RecursionError) as err:
        raise FilerError(f"corrupt JSON in {path}") from err
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA or doc.get("kind") != expected_kind:
        raise FilerError(f"unexpected record shape in {path}")
    return doc, sha


def update_customer_file(bug, owner_login, branch, *, route, issue_url=None):
    repo = bug["people_file"]["repository"]
    person = bug["person"]
    path = f"customers/{person}.json"
    default = {"schema": SCHEMA, "kind": "customer-file", "person": person, "waiting": True, "items": []}
    doc, sha = load_or_init_private(repo, branch, path, default, "customer-file")
    if doc.get("person") != person or not isinstance(doc.get("items"), list):
        raise FilerError("invalid customer file")
    if route == "issue":
        state = {"kind": "Ticketed", "issue": issue_url}
        link_entry = {"rel": "issue", "link": issue_url}
        item_type = "bug"
    else:
        state = {"kind": "Reply", "draft": SECURITY_DRAFT, "approval": "pending", "sent_by_engine": False}
        link_entry = {"rel": "advisory"}
        item_type = "security"
    existing = next((it for it in doc["items"] if isinstance(it, dict)
                     and isinstance(it.get("ledger"), dict) and it["ledger"].get("id") == bug["item"]), None)
    if existing is not None:
        if route == "issue" and existing.get("type") == "security":
            raise FilerError("refusing to link public issue to existing security item")
        existing["type"] = item_type
        existing["ledger"]["state"] = state
        if route == "advisory":
            existing["links"] = [link_entry]
        elif link_entry not in existing["links"]:
            existing["links"].append(link_entry)
    else:
        doc["items"].append({
            "type": item_type,
            "asked": store._redact(bug["asked"]),
            "from": {"source": "customer-loop", "conversation": person, "message_id": bug["item"]},
            "ledger": {"schema": CE_SCHEMA, "kind": "ledger-item", "id": bug["item"], "state": state},
            "links": [link_entry],
        })
    doc["waiting"] = True
    write_private_file(repo, owner_login, path, doc, sha, f"Update customer file for {person}")


def append_waiting_entry(bug, owner_login, branch, entry, message):
    repo = bug["people_file"]["repository"]
    path = "waiting-on-you.json"
    default = {"schema": SCHEMA, "kind": "waiting-on-you", "entries": []}
    doc, sha = load_or_init_private(repo, branch, path, default, "waiting-on-you")
    if not isinstance(doc.get("entries"), list):
        raise FilerError("invalid waiting-on-you file")
    entry_id = entry["ledger"]["id"]
    if any(isinstance(e, dict) and isinstance(e.get("ledger"), dict) and e["ledger"].get("id") == entry_id
           for e in doc["entries"]):
        return
    doc["entries"].append(entry)
    write_private_file(repo, owner_login, path, doc, sha, message)


def make_link_draft_entry(bug, issue_url):
    return {
        "about": "draft",
        "person": bug["person"],
        "ledger": {
            "schema": CE_SCHEMA,
            "kind": "ledger-item",
            "id": f"{bug['item']}-link",
            "state": {
                "kind": "Reply",
                "draft": f"Thanks for telling me. You can watch it here; it will close when the fix ships: {issue_url}",
                "approval": "pending",
                "sent_by_engine": False,
            },
        },
    }


def make_advisory_draft_entry(bug):
    return {
        "about": "draft",
        "person": bug["person"],
        "ledger": {
            "schema": CE_SCHEMA,
            "kind": "ledger-item",
            "id": f"{bug['item']}-advisory",
            "state": {"kind": "Reply", "draft": SECURITY_DRAFT, "approval": "pending", "sent_by_engine": False},
        },
    }


def ensure_label(project, token, clear_token=False):
    try:
        lbl = gh_api(f"repos/{project}/labels/{LABEL_NAME}", token=token, clear_token=clear_token)
        if not isinstance(lbl, dict) or lbl.get("name") != LABEL_NAME or lbl.get("description") != LABEL_DESC:
            raise FilerError("existing from-a-user label does not match contract description")
        return False
    except NotFoundError:
        pass
    gh_api(f"repos/{project}/labels", method="POST",
           payload={"name": LABEL_NAME, "description": LABEL_DESC, "color": "0e8a16"},
           token=token, create=True, clear_token=clear_token)
    read_back = gh_api(f"repos/{project}/labels/{LABEL_NAME}", token=token, clear_token=clear_token)
    if not isinstance(read_back, dict) or read_back.get("name") != LABEL_NAME or read_back.get("description") != LABEL_DESC:
        raise FilerError("created from-a-user label failed read-back")
    return True


def create_and_verify_issue(project, draft, token, clear_token=False):
    created = gh_api(f"repos/{project}/issues", method="POST",
                     payload={"title": draft["title"], "body": draft["body"], "labels": [LABEL_NAME]},
                     token=token, create=True, clear_token=clear_token)
    num = created.get("number") if isinstance(created, dict) else None
    if type(num) is not int or num < 1:
        raise UncertainError("issue create returned no issue number")
    rb = gh_api(f"repos/{project}/issues/{num}", token=token, clear_token=clear_token)
    labels = [l.get("name") for l in (rb.get("labels") or []) if isinstance(l, dict)] if isinstance(rb, dict) else []
    url = rb.get("html_url") if isinstance(rb, dict) else None
    if (not isinstance(rb, dict) or not isinstance(url, str) or not ISSUE_URL_RE.fullmatch(url)
            or rb.get("title") != draft["title"] or rb.get("body") != draft["body"]
            or labels != [LABEL_NAME] or rb.get("milestone") is not None):
        raise FilerError("created issue failed read-back verification")
    return url


def reconcile_or_create_advisory(project, draft, clear_token=False):
    existing = gh_api(f"repos/{project}/security-advisories", clear_token=clear_token)
    if not isinstance(existing, list):
        raise FilerError("unreadable repository security advisories")
    for adv in existing:
        if (isinstance(adv, dict) and adv.get("summary") == draft["title"]
                and adv.get("description") == draft["body"]):
            return
    created = gh_api(f"repos/{project}/security-advisories/reports", method="POST",
                     payload={"summary": draft["title"], "description": draft["body"]},
                     create=True, clear_token=clear_token)
    ghsa = created.get("ghsa_id") if isinstance(created, dict) else None
    if not isinstance(ghsa, str) or not ghsa:
        raise UncertainError("advisory create returned no id")
    rb = gh_api(f"repos/{project}/security-advisories/{ghsa}", clear_token=clear_token)
    if (not isinstance(rb, dict) or rb.get("summary") != draft["title"]
            or rb.get("description") != draft["body"]):
        raise FilerError("created private advisory failed read-back")


def execute(bug):
    ts_configured = bool(os.environ.get("OPENWIZ_TOKEN_SERVICE", "").strip())
    app_token = mint_app_token(bug["project"]) if bug["security"] == "no" else None
    clear_token = ts_configured and app_token is None
    owner_login = get_owner_login(clear_token=clear_token)
    identity = {"as": "app", "login": "openwiz[bot]"} if app_token else {"as": "owner", "login": owner_login}
    out_records = []

    if bug["security"] == "no":
        matches = find_matching_open_issues(bug["project"], bug["draft"], app_token, clear_token=clear_token)
        if len(matches) > 1:
            raise FilerError("multiple open issues match this draft; refusing to guess")
        if len(matches) == 1:
            issue_url = matches[0]["html_url"]
            branch = verify_private_target(bug["people_file"]["repository"], owner_login)
            update_customer_file(bug, owner_login, branch, route="issue", issue_url=issue_url)
            append_waiting_entry(bug, owner_login, branch, make_link_draft_entry(bug, issue_url),
                                 f"Draft issue link for {bug['item']}")
            out_records.append({"schema": SCHEMA, "kind": "filing-result", "item": bug["item"],
                                "identity": identity, "outcome": "linked", "issue": issue_url})
            return 0, out_records

    branch, people_ok = verify_people_handoff(bug, owner_login)
    owner_literals = load_owner_literals()
    if not people_ok or owner_literals is None:
        refusal = {"rule": "literals-unavailable"}
        out_records.append({"schema": SCHEMA, "kind": "privacy-gate", "item": bug["item"],
                            "literals": None, "result": {"outcome": "refused", "refusal": refusal}})
        if branch is not None:
            append_waiting_entry(bug, owner_login, branch, {
                "about": "privacy-refusal",
                "person": bug["person"],
                "item": bug["item"],
                "gate": refusal,
                "ledger": {
                    "schema": CE_SCHEMA,
                    "kind": "ledger-item",
                    "id": f"{bug['item']}-privacy-refusal",
                    "state": {
                        "kind": "Decide",
                        "question": "The privacy check could not run (rule literals-unavailable). Check the literals list and people.json?",
                        "recommendation": "Make sure the owner literals list and private people.json match before retrying.",
                    },
                },
            }, f"Record privacy refusal for {bug['item']}")
        out_records.append({"schema": SCHEMA, "kind": "filing-result", "item": bug["item"],
                            "identity": identity, "outcome": "refused", "gate": refusal})
        return 7, out_records

    refusal = check_privacy(bug["draft"], bug["asked"], bug["verified_literals"], owner_literals)
    gate_lits = {"owner_list": True, "people": len(bug["verified_literals"])}
    if refusal is not None:
        out_records.append({"schema": SCHEMA, "kind": "privacy-gate", "item": bug["item"],
                            "literals": gate_lits, "result": {"outcome": "refused", "refusal": refusal}})
        append_waiting_entry(bug, owner_login, branch, {
            "about": "privacy-refusal",
            "person": bug["person"],
            "item": bug["item"],
            "gate": refusal,
            "ledger": {
                "schema": CE_SCHEMA,
                "kind": "ledger-item",
                "id": f"{bug['item']}-privacy-refusal",
                "state": {
                    "kind": "Decide",
                    "question": f"The privacy check refused an issue draft (rule {refusal['rule']}, {refusal['field']} line {refusal['line']}). Rewrite it?",
                    "recommendation": f"Rewrite line {refusal['line']} of the {refusal['field']} without the detail it names.",
                },
            },
        }, f"Record privacy refusal for {bug['item']}")
        out_records.append({"schema": SCHEMA, "kind": "filing-result", "item": bug["item"],
                            "identity": identity, "outcome": "refused", "gate": refusal})
        return 7, out_records

    out_records.append({"schema": SCHEMA, "kind": "privacy-gate", "item": bug["item"],
                        "literals": gate_lits, "result": {"outcome": "passed"}})

    if bug["security"] in ("yes", "unsure"):
        out_records.append({
            "schema": SCHEMA,
            "kind": "security-route",
            "item": bug["item"],
            "project": bug["project"],
            "route": "advisory",
            "report": {"summary": bug["draft"]["title"], "description": bug["draft"]["body"]},
        })
        try:
            reconcile_or_create_advisory(bug["project"], bug["draft"], clear_token=clear_token)
        except UncertainError:
            out_records.append({"schema": SCHEMA, "kind": "filing-result", "item": bug["item"],
                                "identity": identity, "outcome": "uncertain", "route": "advisory", "reconcile": "read"})
            return 8, out_records
        update_customer_file(bug, owner_login, branch, route="advisory")
        append_waiting_entry(bug, owner_login, branch, make_advisory_draft_entry(bug),
                             f"Draft advisory reply for {bug['item']}")
        out_records.append({"schema": SCHEMA, "kind": "filing-result", "item": bug["item"],
                            "identity": identity, "outcome": "filed", "route": "advisory"})
        return 0, out_records

    if bug["hold"]["first"]:
        digest = hashlib.sha256((bug["draft"]["title"] + "\n" + bug["draft"]["body"]).encode("utf-8")).hexdigest()
        if bug["hold"]["owner_yes"] != digest:
            decide_id = f"{bug['item']}-first-issue"
            append_waiting_entry(bug, owner_login, branch, {
                "about": "first-issue",
                "person": bug["person"],
                "item": bug["item"],
                "draft": bug["draft"],
                "ledger": {
                    "schema": CE_SCHEMA,
                    "kind": "ledger-item",
                    "id": decide_id,
                    "state": {
                        "kind": "Decide",
                        "question": "File the first public issue with exactly this title and body?",
                        "recommendation": "Yes: it names nobody and copies no sentence from the message.",
                    },
                },
            }, f"Hold first issue for {bug['item']}")
            out_records.append({"schema": SCHEMA, "kind": "filing-result", "item": bug["item"],
                                "identity": identity, "outcome": "held", "decide": decide_id})
            return 0, out_records

    try:
        label_created = ensure_label(bug["project"], app_token, clear_token=clear_token)
    except UncertainError:
        out_records.append({"schema": SCHEMA, "kind": "filing-result", "item": bug["item"],
                            "identity": identity, "outcome": "uncertain", "route": "label", "reconcile": "read"})
        return 8, out_records
    try:
        issue_url = create_and_verify_issue(bug["project"], bug["draft"], app_token, clear_token=clear_token)
    except UncertainError:
        out_records.append({"schema": SCHEMA, "kind": "filing-result", "item": bug["item"],
                            "identity": identity, "outcome": "uncertain", "route": "issue", "reconcile": "read"})
        return 8, out_records

    update_customer_file(bug, owner_login, branch, route="issue", issue_url=issue_url)
    append_waiting_entry(bug, owner_login, branch, make_link_draft_entry(bug, issue_url),
                         f"Draft issue link for {bug['item']}")
    out_records.append({
        "schema": SCHEMA,
        "kind": "filing-result",
        "item": bug["item"],
        "identity": identity,
        "outcome": "filed",
        "route": "issue",
        "issue": issue_url,
        "label_created": label_created,
    })
    return 0, out_records


def main():
    try:
        if len(sys.argv) != 1:
            raise UsageError("expected no command arguments")
        bug = validate_bug_item(sys.stdin.buffer.read())
    except (UsageError, OSError) as err:
        print(f"Expected one valid bug-item record on standard input ({err}).", file=sys.stderr)
        return 2
    try:
        code, records = execute(bug)
    except FilerError as err:
        print(f"Filing failed: {err}.", file=sys.stderr)
        return 1
    emit(records)
    return code


if __name__ == "__main__":
    sys.exit(main())
