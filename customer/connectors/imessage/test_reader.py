from contextlib import closing, contextmanager
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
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

    @contextmanager
    def connect(self):
        with closing(sqlite3.connect(self.db)) as sql, sql:
            yield sql

    def run_reader(self):
        with patch("socket.socket", side_effect=AssertionError("network call")), \
             patch("subprocess.Popen", side_effect=AssertionError("external command")):
            return reader.execute(self.request, self.db, "darwin")

    def run_entry_point(self, sqlite=sqlite3):
        messages_dir = self.db.parent / "Library" / "Messages"
        messages_dir.mkdir(parents=True, exist_ok=True)
        target = messages_dir / "chat.db"
        original = self.db.read_bytes()
        target.write_bytes(original)
        out, err = io.StringIO(), io.StringIO()
        data = io.TextIOWrapper(io.BytesIO(json.dumps(self.request).encode()))
        with patch.object(Path, "home", return_value=self.db.parent), patch.object(sys, "platform", "darwin"), \
             patch.object(sys, "argv", ["reader.py"]), patch.object(sys, "stdin", data), \
             patch.object(sys, "stdout", out), patch.object(sys, "stderr", err), \
             patch.object(reader, "sqlite3", sqlite):
            try:
                status = reader.main()
            except AttributeError as error:
                self.fail(f"Expected a terminal connector run, got {error}")
        self.assertEqual(target.read_bytes(), original)
        self.assertEqual(list(messages_dir.iterdir()), [target])
        return status, [json.loads(line) for line in out.getvalue().splitlines()], err.getvalue()

    def assert_incomplete_run(self, sqlite=sqlite3):
        status, lines, error = self.run_entry_point(sqlite)
        self.assertEqual((status, lines), (1, [
            dict(schema=SCHEMA, kind="connector-run", connector="imessage",
                 outcome="waiting-for-owner", records=0, positions=self.request["positions"]),
        ]))
        self.assertEqual(error, "Could not read verified Messages completely. Retry with the same read positions.\n")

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

    def test_deleted_cursor_replays_remaining_incoming_messages_and_continues_batch(self):
        other = "synthetic-chat-other"
        self.request["verified"].append(dict(source="imessage", handle="synthetic-other"))
        with self.connect() as sql:
            sql.execute("UPDATE message SET text='Synthetic other' WHERE ROWID=3")
        before_delete = self.run_reader()
        self.assertEqual((before_delete[0], len(before_delete[1])), (0, 3))

        with self.connect() as sql:
            sql.execute("DELETE FROM chat_message_join WHERE message_id=1")
            sql.execute("DELETE FROM message WHERE ROWID=1")
        positions = [
            dict(conversation=DIGEST, last_message="synthetic-last"),
            self.request["positions"][1],
            dict(conversation=hashlib.sha256(other.encode()).hexdigest(), last_message="synthetic-unread"),
        ]
        for attempt in (1, 2):
            with self.subTest(attempt=attempt):
                status, lines, error = self.run_entry_point()
                self.assertEqual((status, error), (0, ""))
                self.assertEqual([(line["conversation"], line["message_id"]) for line in lines[:-1]], [
                    (DIRECT, "synthetic-new"), (DIRECT, "synthetic-last"), (other, "synthetic-unread"),
                ])
                self.assertEqual(lines[-1], dict(schema=SCHEMA, kind="connector-run", connector="imessage",
                                               outcome="read", records=3, positions=positions))
        self.request["positions"] = positions
        self.assertEqual(self.run_reader(), (0, [], positions, ""))

    def test_empty_conversation_with_deleted_cursor_preserves_position_and_continues_batch(self):
        other = "synthetic-chat-other"
        self.request["verified"].append(dict(source="imessage", handle="synthetic-other"))
        with self.connect() as sql:
            sql.execute("DELETE FROM chat_message_join WHERE chat_id=1 AND message_id IN (1, 2, 6)")
            sql.execute("DELETE FROM message WHERE ROWID IN (1, 2, 6)")
            sql.execute("UPDATE message SET text='Synthetic other' WHERE ROWID=3")
        status, lines, error = self.run_entry_point()
        self.assertEqual((status, error), (0, ""))
        self.assertEqual([(line["conversation"], line["message_id"]) for line in lines[:-1]],
                         [(other, "synthetic-unread")])
        self.assertEqual(lines[-1], dict(schema=SCHEMA, kind="connector-run", connector="imessage",
                                       outcome="read", records=1, positions=self.request["positions"] + [
                                           dict(conversation=hashlib.sha256(other.encode()).hexdigest(),
                                                last_message="synthetic-unread"),
                                       ]))

    def test_failed_body_read_keeps_both_cursors_and_retry_replays_complete_batch(self):
        with self.connect() as sql:
            original, = sql.execute("SELECT attributedBody FROM message WHERE ROWID=6").fetchone()
            sql.execute("UPDATE message SET attributedBody=? WHERE ROWID=6", (b"unreadable",))
        before = self.db.read_bytes()
        code, records, positions, error = self.run_reader()
        self.assertEqual((code, records, positions), (1, [], self.request["positions"]))
        self.assertNotIn("unreadable", error)
        self.assertEqual(self.db.read_bytes(), before)
        with self.connect() as sql:
            sql.execute("UPDATE message SET attributedBody=? WHERE ROWID=6", (original,))
        self.assertEqual([record["message_id"] for record in self.run_reader()[1]],
                         ["synthetic-new", "synthetic-last"])

    def test_empty_plain_text_uses_archived_body_before_advancing_cursor(self):
        with self.connect() as sql:
            sql.execute("UPDATE message SET text='' WHERE ROWID=6")
        status, lines, error = self.run_entry_point()
        self.assertEqual((status, error), (0, ""))
        self.assertEqual([line["kind"] for line in lines], ["transcript", "transcript", "connector-run"])
        self.assertEqual((lines[1]["message_id"], lines[1]["text"]), ("synthetic-last", ARCHIVED))
        self.assertEqual(lines[-1]["positions"], [
            dict(conversation=DIGEST, last_message="synthetic-last"), self.request["positions"][1],
        ])

    def test_empty_plain_text_with_unreadable_archive_returns_original_positions(self):
        for archive in (b"unreadable", b""):
            with self.subTest(archive=archive):
                with self.connect() as sql:
                    sql.execute("UPDATE message SET text='', attributedBody=? WHERE ROWID=6", (archive,))
                self.assert_incomplete_run()

    def test_read_errors_emit_terminal_record_without_sqlite_result_constants(self):
        legacy_sqlite = SimpleNamespace(connect=sqlite3.connect, Error=sqlite3.Error)
        for statement in (
            "UPDATE message SET attributedBody=x'00' WHERE ROWID=6",
            "INSERT INTO chat_message_join VALUES (1, 1)",
            "UPDATE message SET text=CAST(x'ff' AS TEXT) WHERE ROWID=6",
        ):
            with self.subTest(statement=statement):
                original = self.db.read_bytes()
                try:
                    with self.connect() as sql:
                        sql.execute(statement)
                    self.assert_incomplete_run(legacy_sqlite)
                finally:
                    self.db.write_bytes(original)

    def test_begin_failure_emits_terminal_record_without_sqlite_result_constants(self):
        def connect(*args, **kwargs):
            db = sqlite3.connect(*args, **kwargs)
            db.execute("BEGIN")
            return db

        self.assert_incomplete_run(SimpleNamespace(connect=connect, Error=sqlite3.Error))

    def test_ambiguous_cursor_and_unverified_sender_do_not_advance(self):
        with self.connect() as sql:
            sql.execute("INSERT INTO chat_message_join VALUES (1, 1)")
            sql.execute("INSERT INTO chat_message_join VALUES (1, 3)")
        self.assertEqual(self.run_reader()[:3], (1, [], self.request["positions"]))
        with self.connect() as sql:
            sql.execute("DELETE FROM chat_message_join WHERE ROWID=(SELECT max(ROWID) FROM chat_message_join WHERE message_id=1)")
        self.assertEqual([record["message_id"] for record in self.run_reader()[1]],
                         ["synthetic-new", "synthetic-last"])

    def test_no_access_and_no_verified_people_leave_positions_unchanged(self):
        missing = self.db.with_name("missing.db")
        self.assertEqual(reader.execute(self.request, missing, "darwin")[:3],
                         (5, [], self.request["positions"]))
        self.assertFalse(missing.exists())
        self.request["verified"] = []
        with patch.object(reader.sqlite3, "connect", side_effect=AssertionError("opened source")):
            self.assertEqual(self.run_reader(), (0, [], self.request["positions"], ""))

    def test_connection_rejects_a_source_write(self):
        connect = sqlite3.connect

        def readonly(*args, **kwargs):
            db = connect(*args, **kwargs)
            with self.assertRaises(sqlite3.OperationalError):
                db.execute("DELETE FROM message")
            db.rollback()
            return db

        with patch.object(reader.sqlite3, "connect", side_effect=readonly):
            self.assertEqual(self.run_reader()[0], 0)

    def test_entry_point_unavailable_off_mac_and_manifest_off(self):
        manifest = json.loads((HERE / "manifest.json").read_text())
        self.assertEqual(manifest["default"], "off")
        self.assertEqual(manifest["scopes"], [{"name": "messages-database", "access": "read"}])
        if sys.platform == "darwin":
            return
        result = subprocess.run([str(HERE / "read")], input=json.dumps(self.request),
                                text=True, capture_output=True, check=False)
        self.assertEqual(result.returncode, 4)
        self.assertEqual(json.loads(result.stdout), dict(schema=SCHEMA, kind="connector-run",
                             connector="imessage", outcome="unavailable", records=0,
                             positions=self.request["positions"]))
        self.assertEqual(len(result.stderr.splitlines()), 1)

    def test_json_lines_entry_point_delivers_transcripts_before_terminal_positions(self):
        status, lines, error = self.run_entry_point()
        self.assertEqual(status, 0)
        self.assertEqual([item["kind"] for item in lines], ["transcript", "transcript", "connector-run"])
        self.assertEqual(lines[-1]["positions"][0]["last_message"], "synthetic-last")
        self.assertEqual(lines[-1]["records"], 2)
        self.assertEqual(error, "")

    def test_macos_launcher_denies_writes_and_sending(self):
        with patch.object(sys, "platform", "darwin"), patch("os.execv") as launch:
            runpy.run_path(str(HERE / "read"))
        executable, command = launch.call_args.args
        self.assertEqual(executable, "/usr/bin/sandbox-exec")
        self.assertEqual(command[1:3], ["-p", "(version 1) (allow default) (deny file-write*) "
                                              "(deny network*) (deny appleevent-send)"])
        self.assertEqual(command[3:6], [sys.executable, "-I", str(HERE / "reader.py")])

    def test_request_refuses_duplicates_before_any_source_call(self):
        good = json.dumps(self.request).encode()
        self.assertEqual(reader.request(good), self.request)
        invalid = [b'{"schema":"x",' + good[1:],
                   json.dumps(self.request | {"positions": self.request["positions"] * 2}).encode(),
                   json.dumps(self.request | {"verified": self.request["verified"] * 2}).encode()]
        for data in invalid:
            with self.assertRaises(ValueError):
                reader.request(data)


if __name__ == "__main__":
    unittest.main()
