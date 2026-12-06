from contextlib import closing
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import sqlite3
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from context.store import store

SCHEMA = "openwiz.customer-loop.v1"
SOURCE = "imessage"
EPOCH = datetime(2001, 1, 1, tzinfo=timezone.utc)
OUTCOMES = {0: "read", 1: "waiting-for-owner", 4: "unavailable", 5: "needs-access"}
ACCESS = "Grant this terminal or runner access to Messages in macOS Privacy & Security settings."
# External: SQLITE_PERM, SQLITE_CANTOPEN and SQLITE_AUTH primary codes (https://www.sqlite.org/rescode.html).
SQLITE_ACCESS_CODES = (3, 14, 23)
CONVERSATIONS = """
    SELECT c.ROWID, c.guid, h.ROWID
    FROM handle h JOIN chat_handle_join j ON j.handle_id = h.ROWID
    JOIN chat c ON c.ROWID = j.chat_id
    WHERE h.id = ? COLLATE BINARY AND c.style = 45 AND
        (SELECT count(*) FROM chat_handle_join members WHERE members.chat_id = c.ROWID) = 1
    ORDER BY c.ROWID
"""
INCOMING = """
    FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
    WHERE j.chat_id = ? AND m.handle_id = ? AND m.is_from_me = 0
"""
ATTACHMENTS = """
    SELECT DISTINCT a.guid FROM message_attachment_join j
    JOIN attachment a ON a.ROWID = j.attachment_id WHERE j.message_id = ? ORDER BY a.guid
"""
STRING_FIELD = re.compile(rb"\x84\x84\x08NSString[\x00\x01][\x85\x92-\xff]\x84\x01\+")


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def request(data):
    value = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    if (not isinstance(value, dict) or value.keys() != {"schema", "kind", "connector", "verified", "positions"}
            or (value["schema"], value["kind"], value["connector"]) != (SCHEMA, "connector-request", SOURCE)
            or not all(isinstance(value[key], list) for key in ("verified", "positions"))):
        raise ValueError
    seen = set()
    for entry in value["verified"]:
        if (not isinstance(entry, dict) or entry.keys() != {"source", "handle"}
                or entry["source"] not in (SOURCE, "phone", "email", "linkedin", "x")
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


def timestamp(value):
    if type(value) is not int:
        raise ValueError
    seconds, nanos = divmod(value, 10**9) if abs(value) >= 10**12 else (value, 0)
    result = (EPOCH + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%S")
    return result + (f".{nanos:09d}".rstrip("0") if nanos else "") + "Z"


def body(text, archive):
    if text is not None and not isinstance(text, str):
        raise ValueError
    if text or archive is None:
        return text or ""
    if not isinstance(archive, bytes) or not archive.startswith(b"\x04\x0bstreamtyped"):
        raise ValueError
    field = STRING_FIELD.search(archive, 16, 200)
    if field is None or b"NSAttributedString\0" not in archive[16:field.start()]:
        raise ValueError
    start = field.end()
    if start >= len(archive):
        raise ValueError
    marker = archive[start]
    width = {0x81: 2, 0x82: 4}.get(marker)
    if width:
        start += 1
        count = int.from_bytes(archive[start:start + width], "little")
        start += width
    elif marker < 0x80:
        count, start = marker, start + 1
    else:
        raise ValueError
    if archive[start + count:start + count + 1] != b"\x86":
        raise ValueError
    return archive[start:start + count].decode("utf-8")


def collect(db, handles, positions):
    records, seen = [], set()
    for author in handles:
        for chat_id, conversation, handle_id in db.execute(CONVERSATIONS, (author,)):
            if not store._is_id(conversation):
                raise ValueError
            digest = sha256(conversation.encode()).hexdigest()
            if digest in seen or db.execute("SELECT count(*) FROM chat WHERE guid = ?", (conversation,)).fetchone() != (1,):
                raise ValueError
            seen.add(digest)
            last = positions.get(digest)
            where, params = INCOMING, (chat_id, handle_id)
            if last is not None:
                matches = db.execute("SELECT m.ROWID " + INCOMING + " AND m.guid = ?", (*params, last)).fetchmany(2)
                if len(matches) > 1:
                    raise ValueError
                if matches:
                    where += " AND m.ROWID > ?"
                    params += (matches[0][0],)
            rows = db.execute("SELECT m.ROWID, m.guid, m.date, m.text, m.attributedBody " + where
                              + " ORDER BY m.ROWID", params)
            ids = {last}
            for rowid, guid, date, text, archive in rows:
                if guid in ids or len(records) == 1_000_000:
                    raise ValueError
                attachments = [{"id": ref} for ref, in db.execute(ATTACHMENTS, (rowid,))]
                records.append(store._validated(
                    dict(schema=store.SCHEMA, kind="transcript", source=SOURCE, conversation=conversation,
                         message_id=guid, author=author, time=timestamp(date), text=body(text, archive),
                         attachments=attachments), redact=True))
                ids.add(guid)
                positions[digest] = guid
    return records


def execute(value, database, platform):
    original = value["positions"]
    if platform != "darwin":
        return 4, [], original, "Text messages are available only on macOS."
    handles = [item["handle"] for item in value["verified"] if item["source"] == SOURCE]
    if not handles:
        return 0, [], original, ""
    try:
        db = sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=2)
    except (sqlite3.Error, OSError):
        return 5, [], original, ACCESS
    positions = {item["conversation"]: item["last_message"] for item in original}
    try:
        with closing(db):
            db.execute("PRAGMA query_only = ON")
            db.execute("PRAGMA trusted_schema = OFF")
            db.execute("PRAGMA temp_store = MEMORY")
            db.execute("BEGIN")
            records = collect(db, handles, positions)
    except (sqlite3.Error, OSError, ValueError, OverflowError) as error:
        sqlite_code = getattr(error, "sqlite_errorcode", 0) & 255
        if isinstance(error, PermissionError) or sqlite_code in SQLITE_ACCESS_CODES:
            return 5, [], original, ACCESS
        return 1, [], original, "Could not read verified Messages completely. Retry with the same read positions."
    return 0, records, [dict(conversation=key, last_message=guid) for key, guid in positions.items()], ""


def main():
    try:
        if len(sys.argv) != 1:
            raise ValueError
        value = request(sys.stdin.buffer.read())
    except (ValueError, OSError, RecursionError):
        print("Expected one valid iMessage connector request on standard input.", file=sys.stderr)
        return 2
    result, records, positions, error = execute(value, Path.home() / "Library/Messages/chat.db", sys.platform)
    records.append(dict(schema=SCHEMA, kind="connector-run", connector=SOURCE, outcome=OUTCOMES[result],
                        records=len(records), positions=positions))
    sys.stdout.write("".join(json.dumps(record, ensure_ascii=True, separators=(",", ":")) + "\n"
                             for record in records))
    if error:
        print(error, file=sys.stderr)
    return result


if __name__ == "__main__":
    sys.exit(main())
