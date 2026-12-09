#!/usr/bin/env python3
import base64
import json
import os
import re
import subprocess
import sys
from urllib.parse import quote

VERSION_RE = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
REPO_RE = re.compile(r"^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$")
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
REPORT_LINE = re.compile(r"Report: #([1-9][0-9]*)")
COMMIT_URL_RE = re.compile(r"^https://api\.github\.com/repos/([^/]+/[^/]+)/commits/([0-9a-f]{40})$")


class CloseError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def strict_json(text):
    def hook(pairs):
        out = {}
        for k, v in pairs:
            if k in out:
                raise ValueError("duplicate key")
            out[k] = v
        return out
    return json.loads(text, object_pairs_hook=hook)


def gh_api(endpoint, method="GET", payload=None, token=None, timeout=30):
    cmd = ["gh", "api", "-X", method, endpoint]
    data = None
    if payload is not None:
        cmd += ["--input", "-"]
        data = json.dumps(payload)
    env = dict(os.environ)
    if token is not None:
        env["GH_TOKEN"] = token
    else:
        env.pop("GH_TOKEN", None)
    try:
        res = subprocess.run(cmd, input=data, env=env, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    try:
        return strict_json(res.stdout) if res.stdout.strip() else {}
    except ValueError:
        return None


def gh_api_pages(endpoint, token=None, timeout=30, per_page=100):
    items = []
    sep = "&" if "?" in endpoint else "?"
    page = 1
    while True:
        chunk = gh_api(f"{endpoint}{sep}per_page={per_page}&page={page}", token=token, timeout=timeout)
        if not isinstance(chunk, list):
            return None
        items.extend(chunk)
        if len(chunk) < per_page:
            return items
        page += 1


def login_of(user):
    return (user.get("login") or "").lower() if isinstance(user, dict) else ""


def decode_content(obj):
    if not isinstance(obj, dict) or obj.get("type") != "file" or not isinstance(obj.get("content"), str):
        return None, None
    try:
        return base64.b64decode(obj["content"]).decode("utf-8"), obj.get("sha")
    except (ValueError, UnicodeDecodeError):
        return None, None


def put_json_file(repo, path, branch, sha, doc, message):
    encoded = base64.b64encode((json.dumps(doc, indent=2) + "\n").encode("utf-8")).decode("ascii")
    payload = {"message": message, "content": encoded, "branch": branch}
    if sha:
        payload["sha"] = sha
    return gh_api(f"repos/{repo}/contents/{quote(path, safe='/')}", method="PUT", payload=payload)


def read_record_authors(project):
    text, _ = decode_content(gh_api(f"repos/{project}/contents/docs/agents/fleet.md") or {})
    if not text:
        raise CloseError(1, "Cannot read docs/agents/fleet.md on project.")
    in_id = False
    for line in text.splitlines():
        if line.startswith("## "):
            in_id = line.strip() == "## GitHub identity"
        elif in_id and re.match(r"^\|\s*Record authors\s*\|", line):
            authors = {m.lower() for m in re.findall(r"`([^`]+)`", line.split("|")[2])}
            if authors:
                return authors
    raise CloseError(1, "No Record authors found in docs/agents/fleet.md.")


def resolve_identity():
    me = gh_api("user")
    owner = login_of(me)
    if not owner:
        raise CloseError(1, "Cannot read owner GitHub login.")
    svc = os.environ.get("OPENWIZ_TOKEN_SERVICE", "").strip()
    route = os.environ.get("OPENWIZ_TOKEN_SERVICE_ROUTE", "local").strip() or "local"
    if svc and (route == "local" or (route == "pairing" and os.environ.get("OPENWIZ_TOKEN_SERVICE_READBACK") == "passed")):
        try:
            r = subprocess.run([svc], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
            if r.returncode == 0 and r.stdout.strip():
                ans = strict_json(r.stdout)
                tok = ans.get("token")
                if isinstance(tok, str) and tok:
                    return owner, {"as": "app", "login": ans.get("login") or "openwiz[bot]"}, tok
        except (OSError, subprocess.SubprocessError, ValueError):
            pass
    return owner, {"as": "owner", "login": owner}, None


def verify_private_target(private_repo, owner_login):
    meta = gh_api(f"repos/{private_repo}")
    if not isinstance(meta, dict) or meta.get("visibility") != "private" or meta.get("private") is not True:
        raise CloseError(1, "Private target refused: repository is not private.")
    owner = meta.get("owner") if isinstance(meta.get("owner"), dict) else {}
    otype, ologin = owner.get("type"), login_of(owner)
    if otype == "User":
        matched = ologin == owner_login
    elif otype == "Organization":
        orgs = gh_api_pages("user/orgs")
        if orgs is None:
            raise CloseError(1, "Private target refused: cannot read owner organizations.")
        matched = any(login_of(o) == ologin for o in orgs)
    else:
        matched = False
    branch = meta.get("default_branch")
    if not matched or not isinstance(branch, str) or not branch:
        raise CloseError(1, "Private target refused: owner or default branch mismatch.")
    if not gh_api(f"repos/{private_repo}/branches/{quote(branch, safe='')}"):
        raise CloseError(1, "Private target refused: default branch does not exist.")
    return branch


def read_release_pins(project, version):
    rel = gh_api(f"repos/{project}/releases/tags/v{version}")
    if not isinstance(rel, dict) or rel.get("draft") or rel.get("prerelease"):
        raise CloseError(9, f"Release v{version} is not published.")
    commit = gh_api(f"repos/{project}/commits/v{version}")
    tag_sha = commit.get("sha") if isinstance(commit, dict) else None
    if not isinstance(tag_sha, str) or not SHA_RE.fullmatch(tag_sha):
        raise CloseError(9, f"Release v{version} tag commit unreadable.")
    pins = {project.lower(): tag_sha}
    m_raw, _ = decode_content(gh_api(f"repos/{project}/contents/release-manifest.json?ref={tag_sha}") or {})
    if m_raw:
        try:
            m = strict_json(m_raw)
            ws_sha = (m.get("wizskills") or {}).get("commit") if isinstance(m, dict) else None
            if m.get("schema") == "openwiz.release-manifest.v1" and m.get("kernel_version") == version and isinstance(ws_sha, str) and SHA_RE.fullmatch(ws_sha):
                pins[f"{project.split('/')[0].lower()}/wizskills"] = ws_sha
        except ValueError:
            pass
    return rel.get("html_url") or f"https://github.com/{project}/releases/tag/v{version}", pins


def report_link_number(body):
    lines = (body or "").replace("\r\n", "\n").split("\n")
    if len(lines) < 3 or lines[-2] != "":
        return None
    m = REPORT_LINE.fullmatch(lines[-1])
    if not m or any(REPORT_LINE.fullmatch(line) for line in lines[:-1]):
        return None
    return int(m.group(1))


def pr_closes_brief(body, project, brief_num):
    target = f"closes {project}#{brief_num}".lower()
    for line in (body or "").replace("\r\n", "\n").split("\n"):
        if line.startswith("Closes ") and line.lower() == target:
            return True
    return False


def last_closed_event(timeline, project):
    last = None
    for ev in timeline:
        if isinstance(ev, dict) and ev.get("event") == "closed":
            last = ev
    if last is None:
        return None
    raw_sha = last.get("commit_id")
    sha = raw_sha if isinstance(raw_sha, str) and SHA_RE.fullmatch(raw_sha) else None
    repo = None
    curl = last.get("commit_url")
    if sha is not None and curl is not None:
        m = COMMIT_URL_RE.fullmatch(curl) if isinstance(curl, str) else None
        if m and m.group(2) == sha:
            repo = m.group(1).lower()
        else:
            sha = None
    closed_pr = None
    src = (last.get("source") or {}).get("issue") if isinstance(last.get("source"), dict) else None
    if isinstance(src, dict) and src.get("pull_request") and isinstance(src.get("number"), int):
        closed_pr = (((src.get("repository") or {}).get("full_name") or project).lower(), src["number"])
    return sha, repo, closed_pr


def closed_event_names_pr(closed_info, pr_repo, pr_num, msha):
    if not closed_info:
        return False
    closed_sha, closed_repo, closed_pr = closed_info
    if closed_pr is not None and closed_pr == (pr_repo.lower(), pr_num):
        return True
    if closed_sha is not None and msha == closed_sha:
        return closed_repo is None or closed_repo == pr_repo.lower()
    return False


def find_fixed_issues(project, version, record_authors, pins):
    report_issues = gh_api_pages(f"repos/{project}/issues?state=all&labels=from-a-user")
    if report_issues is None:
        raise CloseError(1, "Cannot list project reports.")
    reports = {
        it["number"]: it for it in report_issues
        if isinstance(it, dict) and "pull_request" not in it and login_of(it.get("user")) in record_authors
        and any(isinstance(l, dict) and l.get("name") == "from-a-user" for l in it.get("labels") or [])
    }
    milestones = gh_api_pages(f"repos/{project}/milestones?state=all")
    if milestones is None:
        raise CloseError(1, "Cannot list project milestones.")
    milestone_num = next(
        (m.get("number") for m in milestones if isinstance(m, dict) and m.get("title") == version and isinstance(m.get("number"), int)),
        None,
    )
    if milestone_num is None:
        return []
    brief_issues = gh_api_pages(f"repos/{project}/issues?state=closed&milestone={milestone_num}")
    if brief_issues is None:
        raise CloseError(1, "Cannot list milestone briefs.")
    fixed = {}
    for brief in sorted(brief_issues, key=lambda x: x.get("number", 0)):
        if not isinstance(brief, dict) or "pull_request" in brief or brief.get("state") != "closed":
            continue
        if login_of(brief.get("user")) not in record_authors:
            continue
        if (brief.get("milestone") or {}).get("title") != version:
            continue
        rnum = report_link_number(brief.get("body", ""))
        if rnum not in reports or rnum in fixed:
            continue
        timeline = gh_api_pages(f"repos/{project}/issues/{brief['number']}/timeline")
        if timeline is None:
            raise CloseError(1, f"Cannot read timeline for brief #{brief['number']}.")
        closed_info = last_closed_event(timeline, project)
        candidates = []
        seen = set()
        for ev in timeline:
            if not isinstance(ev, dict) or ev.get("event") not in ("cross-referenced", "closed"):
                continue
            src = ((ev.get("source") or {}).get("issue") or {})
            if not src.get("pull_request") or not isinstance(src.get("number"), int):
                continue
            pr_repo = (src.get("repository") or {}).get("full_name") or project
            pr_num = src["number"]
            key = (pr_repo.lower(), pr_num)
            if key not in seen:
                seen.add(key)
                candidates.append((pr_repo, pr_num))
        for pr_repo, pr_num in candidates:
            target_sha = pins.get(pr_repo.lower())
            if not target_sha:
                continue
            pr = gh_api(f"repos/{pr_repo}/pulls/{pr_num}")
            if not isinstance(pr, dict):
                raise CloseError(1, f"Cannot read pull request {pr_repo}#{pr_num}.")
            msha = pr.get("merge_commit_sha") if pr.get("merged") else None
            if not isinstance(msha, str) or not SHA_RE.fullmatch(msha):
                continue
            if not (pr_closes_brief(pr.get("body"), project, brief["number"]) or closed_event_names_pr(closed_info, pr_repo, pr_num, msha)):
                continue
            cmp_res = gh_api(f"repos/{pr_repo}/compare/{msha}...{target_sha}")
            if not isinstance(cmp_res, dict):
                raise CloseError(1, f"Cannot compare {pr_repo} {msha} against release pin.")
            if cmp_res.get("status") in ("identical", "ahead"):
                fixed[rnum] = f"{pr_repo}#{pr_num}"
                break
    return sorted(fixed.items())


def reconcile_private(private_repo, branch, issue_url, version, release_url, drafts_out, done_out):
    w_raw, w_sha = decode_content(gh_api(f"repos/{private_repo}/contents/waiting-on-you.json?ref={quote(branch, safe='')}") or {})
    if not w_raw:
        raise CloseError(1, "Cannot read waiting-on-you.json.")
    waiting = strict_json(w_raw)
    c_list = gh_api(f"repos/{private_repo}/contents/customers?ref={quote(branch, safe='')}")
    if not isinstance(c_list, list):
        raise CloseError(1, "Cannot list customers/ in private repository.")
    for entry in sorted(c_list, key=lambda x: x.get("name", "")):
        cpath = entry.get("path", "")
        if not cpath.endswith(".json"):
            continue
        c_raw, c_sha = decode_content(gh_api(f"repos/{private_repo}/contents/{quote(cpath, safe='/')}?ref={quote(branch, safe='')}") or {})
        if not c_raw:
            raise CloseError(1, f"Cannot read {cpath}.")
        cfile = strict_json(c_raw)
        person, changed = cfile.get("person"), False
        for item in cfile.get("items") or []:
            links = item.get("links") or []
            if not any(l.get("rel") == "issue" and l.get("link") == issue_url for l in links):
                continue
            done_state = {"kind": "Done", "proof": {"link": release_url}}
            rel_link = {"rel": "release", "link": release_url}
            if item.get("ledger", {}).get("state") == done_state and rel_link in links:
                continue
            item_id = item["ledger"]["id"]
            draft_id = f"{item_id}-shipped-{version}"
            existing = next((e for e in waiting.get("entries", []) if (e.get("ledger") or {}).get("id") == draft_id), None)
            if existing is None:
                existing = {
                    "about": "draft", "person": person,
                    "ledger": {
                        "schema": "openwiz.context-engine.v1", "kind": "ledger-item", "id": draft_id,
                        "state": {
                            "kind": "Reply",
                            "draft": f"The fix for your report shipped in {version}. Update when you can, and thanks again for telling me.",
                            "approval": "pending", "sent_by_engine": False,
                        },
                    },
                }
                waiting.setdefault("entries", []).append(existing)
                if not put_json_file(private_repo, "waiting-on-you.json", branch, w_sha, waiting, f"customer: add {draft_id} draft"):
                    raise CloseError(8, "Uncertain write to waiting-on-you.json.")
                rb_raw, w_sha = decode_content(gh_api(f"repos/{private_repo}/contents/waiting-on-you.json?ref={quote(branch, safe='')}") or {})
                if not rb_raw or not any((e.get("ledger") or {}).get("id") == draft_id for e in strict_json(rb_raw).get("entries", [])):
                    raise CloseError(8, "Read-back of waiting-on-you.json failed.")
            drafts_out.append({"person": person, "item": item_id, "issue": issue_url, "ledger": existing["ledger"]})
            item["ledger"]["state"] = done_state
            if rel_link not in links:
                links.append(rel_link)
            cfile["waiting"] = True
            changed = True
            done_out.append({"person": person, "ledger": item["ledger"]})
        if changed:
            if not put_json_file(private_repo, cpath, branch, c_sha, cfile, f"customer: mark {person} done for {version}"):
                raise CloseError(8, f"Uncertain write to {cpath}.")
            rb_raw, _ = decode_content(gh_api(f"repos/{private_repo}/contents/{quote(cpath, safe='/')}?ref={quote(branch, safe='')}") or {})
            if not rb_raw or strict_json(rb_raw) != cfile:
                raise CloseError(8, f"Read-back of {cpath} failed.")


def reconcile_public(project, issue_num, version, record_authors, app_token):
    comment_text = f"Fixed in {version}."
    comments = gh_api_pages(f"repos/{project}/issues/{issue_num}/comments", token=app_token)
    issue = gh_api(f"repos/{project}/issues/{issue_num}", token=app_token)
    if comments is None or not isinstance(issue, dict):
        raise CloseError(8, f"Cannot read public issue #{issue_num}.")
    has_comment = any(c.get("body") == comment_text and login_of(c.get("user")) in record_authors for c in comments)
    is_closed = issue.get("state") == "closed"
    did_write = False
    if not has_comment:
        if gh_api(f"repos/{project}/issues/{issue_num}/comments", method="POST", payload={"body": comment_text}, token=app_token) is None:
            raise CloseError(8, f"Uncertain comment post on #{issue_num}.")
        rb = gh_api_pages(f"repos/{project}/issues/{issue_num}/comments", token=app_token)
        if rb is None or not any(c.get("body") == comment_text and login_of(c.get("user")) in record_authors for c in rb):
            raise CloseError(8, f"Read-back of comment on #{issue_num} failed.")
        did_write = True
    if not is_closed:
        if gh_api(f"repos/{project}/issues/{issue_num}", method="PATCH", payload={"state": "closed"}, token=app_token) is None:
            raise CloseError(8, f"Uncertain close on #{issue_num}.")
        rb = gh_api(f"repos/{project}/issues/{issue_num}", token=app_token)
        if not isinstance(rb, dict) or rb.get("state") != "closed":
            raise CloseError(8, f"Read-back of close on #{issue_num} failed.")
        did_write = True
    return "posted" if did_write else "found"


def main(argv):
    if len(argv) != 2 or not VERSION_RE.fullmatch(argv[1]):
        raise CloseError(2, "usage: close <MAJOR.MINOR.PATCH>")
    version = argv[1]
    project = os.environ.get("OPENWIZ_CUSTOMER_PROJECT", "").strip()
    private_repo = os.environ.get("OPENWIZ_CUSTOMER_REPOSITORY", "").strip()
    if not REPO_RE.fullmatch(project) or not REPO_RE.fullmatch(private_repo):
        raise CloseError(2, "OPENWIZ_CUSTOMER_PROJECT and OPENWIZ_CUSTOMER_REPOSITORY must be owner/repo.")
    owner_login, identity, app_token = resolve_identity()
    release_url, pins = read_release_pins(project, version)
    branch = verify_private_target(private_repo, owner_login)
    record_authors = read_record_authors(project)
    fixed = find_fixed_issues(project, version, record_authors, pins)
    closed_out, drafts_out, done_out = [], [], []
    for num, fix_pr in fixed:
        issue_url = f"https://github.com/{project}/issues/{num}"
        reconcile_private(private_repo, branch, issue_url, version, release_url, drafts_out, done_out)
        pub_status = reconcile_public(project, num, version, record_authors, app_token)
        closed_out.append({"issue": issue_url, "fix": fix_pr, "comment": f"Fixed in {version}.", "public": pub_status})
    report = {
        "schema": "openwiz.customer-loop.v1", "kind": "release-closing", "version": version,
        "published": True, "identity": identity, "closed": closed_out, "drafts": drafts_out, "done": done_out,
    }
    print(json.dumps(report, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except CloseError as err:
        print(str(err), file=sys.stderr)
        sys.exit(err.code)
