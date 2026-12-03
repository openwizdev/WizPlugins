import hashlib
import importlib.util
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("messages_reader", HERE / "reader.py")
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)
SCHEMA = "openwiz.customer-loop.v1"
DIRECT = "synthetic-chat-direct"
DIGEST = hashlib.sha256(DIRECT.encode()).hexdigest()
IDENTITY = "synthetic-customer"
PLAIN = "Synthetic export bug\n"
ARCHIVED = "  Synthetic 🐢\n"
ARCHIVE_PREFIX = bytes.fromhex(
    "040b73747265616d747970656481e803840140848484124e5341747472696275746564537472696e6700"
    "8484084e534f626a656374008592848484084e53537472696e67019584012b"
)


class ReaderTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = Path(folder.name) / "synthetic.db"
        with self.connect() as sql:
            sql.executescript("""
                CREATE TABLE handle(id);
                CREATE TABLE chat(guid, style);
                CREATE TABLE chat_handle_join(chat_id, handle_id);
                CREATE TABLE message(guid, date, text, attributedBody, handle_id, is_from_me);
                CREATE TABLE chat_message_join(chat_id, message_id);
                CREATE TABLE attachment(guid);
                CREATE TABLE message_attachment_join(message_id, attachment_id);
                INSERT INTO handle VALUES ('synthetic-customer'), ('synthetic-other');
                INSERT INTO chat VALUES ('synthetic-chat-direct', 45), ('synthetic-chat-other', 45),
                                        ('synthetic-group', 43);
                INSERT INTO chat_handle_join VALUES (1, 1), (2, 2), (3, 1), (3, 2);
                INSERT INTO message VALUES
                  ('synthetic-old', 1000000000, 'Synthetic old', NULL, 1, 0),
                  ('synthetic-new', 1000000000123456789, NULL, NULL, 1, 0),
                  ('synthetic-unread', 1000000000, CAST(x'ff' AS TEXT), NULL, 2, 0),
                  ('synthetic-group-msg', 1000000000, CAST(x'ff' AS TEXT), NULL, 1, 0),
                  ('synthetic-self', 1000000000, CAST(x'ff' AS TEXT), NULL, 1, 1),
                  ('synthetic-last', 1000000000, NULL, NULL, 1, 0);
                INSERT INTO chat_message_join VALUES (1, 1), (1, 2), (2, 3), (3, 4), (1, 5), (1, 6);
                INSERT INTO attachment VALUES ('synthetic-attachment');
                INSERT INTO message_attachment_join VALUES (2, 1);
            """)
            sql.execute("UPDATE message SET text=? WHERE ROWID=2",
                        (PLAIN + 'password = "' + "synthetic-value" + '"',))
            raw = ARCHIVED.encode()
            sql.execute("UPDATE message SET attributedBody=? WHERE ROWID=6",
                        (ARCHIVE_PREFIX + bytes([len(raw)]) + raw + b"\x86",))
        self.request = dict(schema=SCHEMA, kind="connector-request", connector="imessage",
                            verified=[dict(source="imessage", handle=IDENTITY)],
                            positions=[dict(conversation=DIGEST, last_message="synthetic-old"),
                                       dict(conversation="b" * 64, last_message="synthetic-preserve")])

    def connect(self):
        from contextlib import closing
        from contextlib import contextmanager

        @contextmanager
        def connection():
            with closing(sqlite3.connect(self.db)) as sql, sql:
                yield sql
        return connection()

    def run_reader(self):
        with patch("socket.socket", side_effect=AssertionError("network call")), \
             patch("subprocess.Popen", side_effect=AssertionError("external command")):
            return reader.execute(self.request, self.db, "darwin")

    def test_existing_cursor_verified_messages_only_and_no_disk_or_send_effect(self):
        before = self.db.read_bytes()
        code, messages, positions, error = self.run_reader()
        self.assertEqual((code, error), (0, ""))
        self.assertEqual(messages, [
            dict(schema="openwiz.context-engine.v1", kind="transcript", source="imessage",
                 conversation=DIRECT, message_id="synthetic-new", author=IDENTITY,
                 time="2032-09-09T01:46:40.123456789Z",
                 text=PLAIN + 'password = "[redacted:password]"',
                 attachments=[dict(id="synthetic-attachment")]),
            dict(schema="openwiz.context-engine.v1", kind="transcript", source="imessage",
                 conversation=DIRECT, message_id="synthetic-last", author=IDENTITY,
                 time="2032-09-09T01:46:40Z", text=ARCHIVED, attachments=[]),
        ])
        self.assertEqual(positions, [dict(conversation=DIGEST, last_message="synthetic-last"),
                                     self.request["positions"][1]])
        self.assertEqual(self.db.read_bytes(), before)
        self.assertEqual(list(self.db.parent.iterdir()), [self.db])
        self.request["positions"] = positions
        self.assertEqual(self.run_reader(), (0, [], positions, ""))


if __name__ == "__main__":
    unittest.main()
