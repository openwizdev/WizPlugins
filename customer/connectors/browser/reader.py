from hashlib import sha256
from html.parser import HTMLParser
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
    "claude-code": "claude",
    "codex": "codex",
    "cursor": "cursor",
    "antigravity": "antigravity",
    "openclaw": "openclaw",
}
OUTCOMES = {0: "read", 1: "waiting-for-owner", 4: "unavailable", 5: "needs-access", 6: "waiting-for-owner"}
FORBID_ACTIONS = [
    "send", "post", "reply", "react", "follow", "click",
    "type", "submit", "open_unread", "store_secret", "write_disk",
]
INCOMPLETE = "Could not read verified browser conversations completely. Retry with the same read positions."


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


class PageParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.body, self.prompt, self.messages, self._msg, self._in_p = {}, None, [], None, False

    def handle_starttag(self, tag, attrs):
        mapping = dict(attrs)
        if mapping.get("data-prompt") in ("pin", "signin"):
            self.prompt = mapping["data-prompt"]
        if tag == "body":
            self.body = mapping
        elif tag == "input" and (mapping.get("type", "").lower() == "password"
                                 or mapping.get("autocomplete", "").lower() == "one-time-code"):
            self.prompt = self.prompt or "signin"
        elif tag == "article":
            if self._msg is not None:
                raise ValueError
            self._msg = {"id": mapping.get("data-message-id"), "author": mapping.get("data-author"),
                         "time": mapping.get("data-time"), "from_me": mapping.get("data-from-me"),
                         "parts": [], "attachments": []}
        elif self._msg is not None and tag == "p":
            self._in_p = True
        elif self._msg is not None and "data-attachment-id" in mapping:
            self._msg["attachments"].append({"id": mapping["data-attachment-id"]})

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


def parse_page(source, conversation, handle, html):
    parser = PageParser()
    parser.feed(html)
    parser.close()
    if parser.prompt is not None:
        raise WaitForOwner
    if (parser._msg is not None or parser.body.get("data-source") != source
            or parser.body.get("data-chat-type") != "direct"
            or parser.body.get("data-conversation") != conversation or parser.body.get("data-handle") != handle):
        raise ValueError
    incoming = []
    for item in parser.messages:
        if item["from_me"] == "true":
            continue
        if item["from_me"] != "false" or not all(isinstance(item[k], str) for k in ("id", "author", "time")):
            raise ValueError
        incoming.append(item)
    return incoming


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
                or conv.keys() != {"conversation", "handle", "already_open", "is_direct", "html"}
                or conv["already_open"] is not True or conv["is_direct"] is not True
                or conv["handle"] not in verified_set
                or (conv["conversation"], conv["handle"]) not in inspected
                or not store._is_id(conv["conversation"]) or not isinstance(conv["html"], str)):
            raise ValueError
        conversation, handle = conv["conversation"], conv["handle"]
        digest = sha256(conversation.encode("utf-8")).hexdigest()
        if digest in seen:
            raise ValueError
        seen.add(digest)
        incoming = parse_page(source, conversation, handle, conv["html"])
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
    binary = shutil.which(HARNESSES[harness])
    if binary is None:
        return 4, [], original, "Selected local harness is not installed on this machine."
    req = dict(schema=SCHEMA, kind="browser-read-request", source=source, mode="passive-open-tabs-only",
               read_only=True, open_unread_tabs=False, verified_handles=handles, forbid_actions=FORBID_ACTIONS)
    try:
        proc = subprocess.run(
            [binary], input=json.dumps(req, ensure_ascii=True, separators=(",", ":")),
            encoding="utf-8", capture_output=True, timeout=timeout, check=False,
        )
    except (subprocess.TimeoutExpired, OSError, UnicodeError):
        return 1, [], original, INCOMPLETE
    if proc.returncode != 0:
        return 1, [], original, INCOMPLETE
    positions = {entry["conversation"]: entry["last_message"] for entry in original}
    label = SOURCES[source]
    try:
        code, records = collect(source, set(handles), json.loads(proc.stdout, object_pairs_hook=unique), positions)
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
