from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from context.store import store

SCHEMA = "openwiz.customer-loop.v1"
SOURCES = {"x": "X", "linkedin": "LinkedIn"}
HARNESSES = {
    "claude-code": ("claude",),
    "codex": ("codex",),
    "cursor": ("cursor-agent", "agent"),
    "antigravity": ("agy",),
}
OUTCOMES = {0: "read", 1: "waiting-for-owner", 4: "unavailable", 5: "needs-access", 6: "waiting-for-owner"}
FORBID_ACTIONS = (
    "send", "post", "reply", "react", "follow", "click",
    "type", "submit", "open_unread", "store_secret", "write_disk",
)
INCOMPLETE = "Could not read verified browser conversations completely. Retry with the same read positions."
CONV_REQUIRED = {"conversation", "handle", "already_open", "is_direct", "messages"}
CONV_ALLOWED = CONV_REQUIRED | {"prompt"}
MSG_KEYS = {"id", "author", "time", "from_me", "text", "attachments"}
FENCE_RE = re.compile(r"^```(?:json)?[ \t]*\n(.*)\n```$", re.DOTALL)


class WaitForOwner(Exception):
    pass


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def parse_args(argv):
    source = harness = None
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--harness" and harness is None and i + 1 < len(argv):
            harness, i = argv[i + 1], i + 2
        elif not arg.startswith("-") and source is None and arg in SOURCES:
            source, i = arg, i + 1
        else:
            raise ValueError
    chosen = harness if harness is not None else os.environ.get("OPENWIZ_BROWSER_HARNESS", "claude-code")
    timeout = float(os.environ.get("OPENWIZ_BROWSER_TIMEOUT", "60"))
    if source is None or chosen not in HARNESSES or not math.isfinite(timeout) or not 0 < timeout <= 300:
        raise ValueError
    return source, chosen, timeout


def request(data, expected_source):
    value = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    if (not isinstance(value, dict) or value.keys() != {"schema", "kind", "connector", "verified", "positions"}
            or (value["schema"], value["kind"], value["connector"]) != (SCHEMA, "connector-request", expected_source)
            or not all(isinstance(value[k], list) for k in ("verified", "positions"))):
        raise ValueError
    seen = set()
    for entry in value["verified"]:
        if (not isinstance(entry, dict) or entry.keys() != {"source", "handle"}
                or entry["source"] not in ("imessage", "x", "linkedin", "email", "phone")
                or not store._is_id(entry["handle"]) or (entry["source"], entry["handle"]) in seen):
            raise ValueError
        entry["handle"].encode("utf-8")
        seen.add((entry["source"], entry["handle"]))
    seen.clear()
    for entry in value["positions"]:
        if (not isinstance(entry, dict) or entry.keys() != {"conversation", "last_message"}
                or not isinstance(entry["conversation"], str) or not re.fullmatch("[0-9a-f]{64}", entry["conversation"])
                or not store._is_id(entry["last_message"]) or entry["conversation"] in seen):
            raise ValueError
        entry["last_message"].encode("utf-8")
        seen.add(entry["conversation"])
    return value


def find_binary(harness):
    for candidate in HARNESSES[harness]:
        path = shutil.which(candidate)
        if path is not None:
            return path
    return None


def build_prompt(source, handles):
    label = SOURCES[source]
    return (
        f"Read-only browser task for {label} (connector: {source}). "
        f"Verified handles: {json.dumps(handles, ensure_ascii=True)}. "
        f"Inspect ONLY already-open direct-message tabs for {label} in the owner's signed-in local browser whose counterpart handle is in verified handles. "
        "Never open unread DMs, unverified conversations, or group chats (open_unread_tabs=false). "
        f"Forbidden actions: {', '.join(FORBID_ACTIONS)}. "
        "Never write message text or files to disk. "
        "If a PIN or sign-in prompt appears, stop immediately without storing or typing any value and return status \"pin_prompt\" or \"signin_prompt\" with empty conversations. "
        "If browser access is denied return status \"needs_access\"; if no signed-in local browser session is available return status \"unavailable\". "
        "Reply with ONLY one JSON object matching this exact shape: "
        '{"status":"ok"|"pin_prompt"|"signin_prompt"|"needs_access"|"unavailable",'
        '"actions":[{"kind":"inspect_open_tab","conversation":"<id>","handle":"<verified-handle>"}],'
        '"conversations":[{"conversation":"<id>","handle":"<verified-handle>","already_open":true,"is_direct":true,"prompt":null|"pin"|"signin",'
        '"messages":[{"id":"<message-id>","author":"<author>","time":"<RFC3339-UTC>","from_me":false,"text":"<text>","attachments":[{"id":"<attachment-id>"}]}]}]}.'
    )


def harness_command(harness, binary, prompt):
    if harness == "claude-code":
        return [binary, "-p", prompt, "--output-format", "json", "--no-session-persistence"], {}
    if harness == "codex":
        return [binary, "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--json", prompt], {}
    if harness == "cursor":
        return [binary, "-p", "--output-format", "json", "--trust", prompt], {}
    if harness == "antigravity":
        return [binary, "-p", prompt, "--output-format", "json", "--disable-slash-commands"], {"AGY_CLI_DISABLE_AUTO_UPDATE": "true"}
    raise ValueError


def extract_reply(harness, stdout):
    if harness == "codex":
        text = None
        for line in stdout.splitlines():
            if not line.strip():
                continue
            event = json.loads(line, object_pairs_hook=unique)
            if not isinstance(event, dict):
                raise ValueError
            if event.get("type") in ("turn.failed", "error"):
                raise ValueError
            item = event.get("item")
            if (event.get("type") == "item.completed" and isinstance(item, dict)
                    and item.get("type") == "agent_message" and isinstance(item.get("text"), str)):
                text = item["text"]
        if text is None:
            raise ValueError
    else:
        envelope = json.loads(stdout, object_pairs_hook=unique)
        if not isinstance(envelope, dict):
            raise ValueError
        if harness in ("claude-code", "cursor"):
            if envelope.get("type") != "result" or envelope.get("is_error") is not False or not isinstance(envelope.get("result"), str):
                raise ValueError
            text = envelope["result"]
        elif harness == "antigravity":
            if envelope.get("is_error") is True or envelope.get("status") == "ERROR" or envelope.get("error"):
                raise ValueError
            text = envelope.get("response") if isinstance(envelope.get("response"), str) else envelope.get("result")
            if not isinstance(text, str):
                raise ValueError
        else:
            raise ValueError
    stripped = text.strip()
    fenced = FENCE_RE.match(stripped)
    if fenced:
        stripped = fenced.group(1).strip()
    return json.loads(stripped, object_pairs_hook=unique)


def collect(source, verified_set, payload, positions):
    if (not isinstance(payload, dict) or payload.keys() != {"status", "actions", "conversations"}
            or payload["status"] not in ("ok", "pin_prompt", "signin_prompt", "needs_access", "unavailable")
            or not isinstance(payload["actions"], list) or not isinstance(payload["conversations"], list)):
        raise ValueError
    inspected = set()
    for action in payload["actions"]:
        if (not isinstance(action, dict) or action.keys() != {"kind", "conversation", "handle"}
                or action["kind"] != "inspect_open_tab"
                or action["handle"] not in verified_set or not store._is_id(action["conversation"])):
            raise ValueError
        inspected.add((action["conversation"], action["handle"]))
    if payload["status"] in ("pin_prompt", "signin_prompt"):
        if payload["conversations"]:
            raise ValueError
        raise WaitForOwner
    if payload["status"] in ("needs_access", "unavailable"):
        if payload["conversations"]:
            raise ValueError
        return (5 if payload["status"] == "needs_access" else 4), []
    records, seen = [], set()
    for conv in payload["conversations"]:
        if (not isinstance(conv, dict)
                or not CONV_REQUIRED <= conv.keys() <= CONV_ALLOWED
                or conv["already_open"] is not True or conv["is_direct"] is not True
                or conv["handle"] not in verified_set
                or (conv["conversation"], conv["handle"]) not in inspected
                or not store._is_id(conv["conversation"]) or not isinstance(conv["messages"], list)):
            raise ValueError
        prompt_kind = conv.get("prompt")
        if prompt_kind in ("pin", "signin"):
            raise WaitForOwner
        if prompt_kind is not None:
            raise ValueError
        conversation = conv["conversation"]
        digest = sha256(conversation.encode("utf-8")).hexdigest()
        if digest in seen:
            raise ValueError
        seen.add(digest)
        incoming = []
        for item in conv["messages"]:
            if (not isinstance(item, dict) or item.keys() != MSG_KEYS
                    or not isinstance(item["from_me"], bool)
                    or not all(isinstance(item[k], str) for k in ("id", "author", "time", "text"))
                    or not isinstance(item["attachments"], list)):
                raise ValueError
            if item["from_me"]:
                continue
            incoming.append(item)
        ids = [item["id"] for item in incoming]
        if len(set(ids)) != len(ids):
            raise ValueError
        last = positions.get(digest)
        for item in incoming[(ids.index(last) + 1 if last in ids else 0):]:
            if len(records) == 1_000_000:
                raise ValueError
            records.append(store._validated(dict(
                schema=store.SCHEMA, kind="transcript", source=source, conversation=conversation,
                message_id=item["id"], author=item["author"], time=item["time"],
                text=item["text"], attachments=item["attachments"],
            ), redact=True))
            positions[digest] = item["id"]
    return 0, records


def execute(value, source, harness, timeout):
    original = value["positions"]
    handles = [entry["handle"] for entry in value["verified"] if entry["source"] == source]
    if not handles:
        return 0, [], original, ""
    binary = find_binary(harness)
    if binary is None:
        return 4, [], original, "Selected local harness is not installed on this machine."
    cmd, extra_env = harness_command(harness, binary, build_prompt(source, handles))
    run_env = dict(os.environ, **extra_env) if extra_env else None
    try:
        proc = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, encoding="utf-8",
            capture_output=True, timeout=timeout, env=run_env, check=False,
        )
    except (subprocess.TimeoutExpired, OSError, UnicodeError):
        return 1, [], original, INCOMPLETE
    if proc.returncode != 0:
        return 1, [], original, INCOMPLETE
    positions = {entry["conversation"]: entry["last_message"] for entry in original}
    label = SOURCES[source]
    try:
        payload = extract_reply(harness, proc.stdout)
        code, records = collect(source, set(handles), payload, positions)
    except WaitForOwner:
        return 6, [], original, f"{label} asked for a sign-in or PIN; complete it in your browser and retry."
    except (ValueError, RecursionError, UnicodeError):
        return 1, [], original, INCOMPLETE
    if code == 5:
        return 5, [], original, f"Grant browser session access for {label} in your chosen local harness."
    if code == 4:
        return 4, [], original, f"No signed-in local browser session is available for {label}."
    return 0, records, [dict(conversation=k, last_message=v) for k, v in positions.items()], ""


def main():
    try:
        source, harness, timeout = parse_args(sys.argv[1:])
        value = request(sys.stdin.buffer.read(), source)
    except (ValueError, OSError, RecursionError):
        print("Expected <x|linkedin> [--harness <name>] and one valid connector request on standard input.", file=sys.stderr)
        return 2
    code, records, positions, error = execute(value, source, harness, timeout)
    records.append(dict(schema=SCHEMA, kind="connector-run", connector=source,
                        outcome=OUTCOMES[code], records=len(records), positions=positions))
    sys.stdout.write("".join(json.dumps(r, ensure_ascii=True, separators=(",", ":")) + "\n" for r in records))
    if error:
        print(error, file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())
