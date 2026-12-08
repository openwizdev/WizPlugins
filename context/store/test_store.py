import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import store


FIXTURES = Path(os.environ.get(
    "OPENWIZ_CONTEXT_FIXTURES",
    Path(__file__).resolve().parents[3] / "OpenWiz/contracts/fixtures/context-engine",
))


class StoreTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name) / "state"
        env = patch.dict(os.environ, {"OPENWIZ_STATE_DIR": str(self.state)})
        env.start()
        self.addCleanup(env.stop)
        self.record = json.loads((FIXTURES / "valid.json").read_text())["transcript"]

    def test_contract_redaction_vectors_on_disk(self):
        vectors = json.loads((FIXTURES / "redaction.json").read_text())
        self.assertTrue(vectors, "redaction fixtures are empty")
        for vector in vectors:
            with self.subTest(vector=vector["name"]):
                original = "".join(vector["before"])
                record = dict(self.record, message_id=vector["name"], text=original)
                try:
                    store.write(record)
                except NotImplementedError:
                    pass
                files = list((self.state / "context/transcripts").glob("*.json"))
                saved = next(
                    (row for file in files if (row := json.loads(file.read_bytes()))["message_id"]
                     == vector["name"]), None,
                )
                self.assertIsNotNone(saved, "a redacted record must be persisted")
                self.assertEqual(saved, dict(record, text=vector["after"]))
                self.assertEqual(record["text"], original)

    def test_store_round_trip_is_private_and_offline(self):
        """Catch public modes, socket use, and changes to Unicode or opaque IDs."""
        import sys

        def reject_socket(event, args):
            if guarding and event.startswith("socket."):
                raise AssertionError("the store attempted to use a socket")

        guarding = True
        sys.addaudithook(reject_socket)
        record = dict(self.record, conversation="café/..", message_id='m"\\',
                      text=" Café 🌱\r\n\t  ")
        old_umask = os.umask(0)
        try:
            self.assertEqual(store.read("transcript"), [])
            self.assertFalse(self.state.exists(), "reading an empty store must not create it")
            store.write(record)
            self.assertEqual(store.read("transcript"), [record])
        finally:
            os.umask(old_umask)
            guarding = False
        context = self.state / "context"
        folder = context / "transcripts"
        record_file = folder / (
            "5243f2165ab8f25f1e01f4ce78c23120db7e3d96ebdcd05e664c3b54eba04dde.json"
        )
        self.assertEqual(list(folder.iterdir()), [record_file])
        for path, mode in [(context, 0o700), (folder, 0o700), (record_file, 0o600)]:
            with self.subTest(path=path.name):
                self.assertEqual(path.stat().st_mode & 0o777, mode)
                self.assertEqual(path.stat().st_uid, os.geteuid())

    def test_saved_post_identity_includes_action(self):
        """Catch a connector action being lost when a post has several actions."""
        saved = json.loads((FIXTURES / "valid.json").read_text())["saved-post"]
        posts = [dict(saved, action=action) for action in ("repost", "bookmark", "like")]
        for post in posts:
            store.write(post)
        self.assertCountEqual(store.read("saved-post"), posts)
        self.assertEqual(store.read("transcript"), [])

    def test_worktrees_and_symlinked_destinations_are_refused(self):
        """Catch direct, linked and symlink-resolved worktree writes."""
        import subprocess

        root = self.state.parent
        worktree, linked, bare = (root / name for name in ("worktree", "linked", "bare"))
        git_env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        for args in (
            ("init", "-q", str(worktree)),
            ("-C", str(worktree), "-c", "user.name=Synthetic",
             "-c", "user.email=synthetic@example.invalid", "commit",
             "-qm", "Synthetic", "--allow-empty"),
            ("-C", str(worktree), "worktree", "add", "--detach", str(linked)),
            ("init", "-q", "--bare", str(bare)),
        ):
            subprocess.run(["git", *args], env=git_env, check=True, capture_output=True)
        alias = root / "alias"
        alias.symlink_to(linked, target_is_directory=True)
        for parent, expected in ((worktree, worktree), (linked, linked), (alias, linked), (bare, bare)):
            with self.subTest(parent=parent.name):
                with patch.dict(os.environ, {"OPENWIZ_STATE_DIR": str(parent / "nested")}):
                    with self.assertRaises(store.StoreError) as error:
                        store.write(self.record)
                self.assertIn(str(expected.resolve()), str(error.exception))
                self.assertFalse((parent / "nested").exists())
        self.state.mkdir(mode=0o700)
        (self.state / "context").symlink_to(worktree, target_is_directory=True)
        with self.assertRaises(store.StoreError) as error:
            store.write(self.record)
        self.assertIn(str(worktree.resolve()), str(error.exception))
        self.assertFalse((worktree / "transcripts").exists())

    def test_existing_permissions_and_symlinks_fail_closed(self):
        """Catch reading or replacing an existing unsafe file or directory."""
        store.write(self.record)
        folder = self.state / "context/transcripts"
        [record_file] = folder.iterdir()
        for path in (folder.parent, folder, record_file):
            with self.subTest(path=path.name):
                mode = path.stat().st_mode & 0o777
                path.chmod(mode | 0o044)
                with self.assertRaises(store.StoreError):
                    store.read("transcript")
                with self.assertRaises(store.StoreError):
                    store.write(self.record)
                self.assertEqual(path.stat().st_mode & 0o777, mode | 0o044)
                path.chmod(mode)
        untouched = self.state.parent / "untouched"
        untouched.write_bytes(b"keep these bytes")
        record_file.unlink()
        record_file.symlink_to(untouched)
        with self.assertRaises(store.StoreError):
            store.read("transcript")
        with self.assertRaises(store.StoreError):
            store.write(self.record)
        self.assertEqual(untouched.read_bytes(), b"keep these bytes")
        self.assertTrue(record_file.is_symlink())

    def test_retries_preserve_the_first_valid_record(self):
        """Catch a race or retry overwriting a record with the same identity."""
        from concurrent.futures import ThreadPoolExecutor

        other = dict(self.record, text="A different synthetic message")
        with ThreadPoolExecutor(max_workers=2) as pool:
            writes = [pool.submit(store.write, record) for record in (self.record, other)]
        self.assertEqual(sum(write.exception() is None for write in writes), 1)
        [kept] = store.read("transcript")
        self.assertIn(kept, (self.record, other))
        refused = other if kept == self.record else self.record
        store.write(kept)
        with self.assertRaises(store.StoreError):
            store.write(refused)
        self.assertEqual(store.read("transcript"), [kept])
        self.assertEqual(len(list((self.state / "context/transcripts").iterdir())), 1)

    def test_invalid_records_do_not_create_store(self):
        """Catch invalid contract shapes being persisted before validation."""
        fixtures = json.loads((FIXTURES / "valid.json").read_text())
        cases = json.loads((FIXTURES / "broken.json").read_text())
        checked = []
        for case in cases:
            if case["valid"] not in ("transcript", "saved-post"):
                continue
            record = json.loads(json.dumps(fixtures[case["valid"]]))
            *parents, field = case["at"]
            target = record
            for key in parents:
                target = target[key]
            if "value" in case:
                target[field] = case["value"]
            else:
                del target[field]
            with self.subTest(case=case["case"]):
                with self.assertRaises(store.StoreError):
                    store.write(record)
                self.assertFalse(self.state.exists())
            checked.append(case["case"])
        self.assertTrue(checked, "no source record fixtures were checked")
        with self.assertRaisesRegex(store.StoreError, "UTC message time"):
            store.write(dict(self.record, time="2031-02-29T03:04:05Z"))
        self.assertFalse(self.state.exists())

    def test_corrupt_record_is_refused_and_preserved(self):
        """Catch duplicate JSON keys being silently accepted or overwritten."""
        name = store.write(self.record)
        path = self.state / "context/transcripts" / name
        valid = path.read_bytes()
        corrupt = b'{"text":"extra value",' + valid[1:]
        path.write_bytes(corrupt)
        with self.assertRaisesRegex(store.StoreError, "duplicate JSON keys"):
            store.read("transcript")
        with self.assertRaisesRegex(store.StoreError, "duplicate JSON keys"):
            store.write(self.record)
        self.assertEqual(path.read_bytes(), corrupt)

    def test_staged_write_is_redacted_and_a_failed_publish_leaves_no_record(self):
        """Catch raw staging bytes or a visible partial record after I/O failure."""
        text = 'Authorization: Bearer ' + 'Synthetic' + 'OnlyBearer0123456789'
        record = dict(self.record, text=text)

        def check_stage(source, destination, *, src_dir_fd, dst_dir_fd):
            fd = os.open(source, os.O_RDONLY, dir_fd=src_dir_fd)
            with os.fdopen(fd, "rb") as stream:
                self.assertEqual(json.load(stream), dict(record, text="Authorization: Bearer [redacted:token]"))
                self.assertEqual(os.fstat(stream.fileno()).st_mode & 0o777, 0o600)
            raise OSError("synthetic publish failure")

        with patch("store.os.link", side_effect=check_stage) as publish:
            with self.assertRaisesRegex(store.StoreError, "safely access"):
                store.write(record)
            publish.assert_called_once()
        self.assertEqual(list((self.state / "context/transcripts").iterdir()), [])
        self.assertEqual(store.read("transcript"), [])


class RecapAndLedgerTest(unittest.TestCase):
    """Recap and ledger-item buckets from the contract's local store section."""

    KINDS = {
        "recap": ("recap",),
        "ledger-item": ("done-link", "done-record", "ticketed", "decide", "reply", "drop"),
    }

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name) / "state"
        env = patch.dict(os.environ, {"OPENWIZ_STATE_DIR": str(self.state)})
        env.start()
        self.addCleanup(env.stop)
        self.fixtures = json.loads((FIXTURES / "valid.json").read_text())

    def test_contract_recap_and_ledger_items_round_trip_in_their_folders(self):
        """Catch the new kinds being refused, misfiled or named off the contract digest."""
        from hashlib import sha256

        for kind, names in self.KINDS.items():
            records = [self.fixtures[name] for name in names]
            for record in records:
                store.write(record)
            self.assertCountEqual(store.read(kind), records)
        recap = self.fixtures["recap"]
        identity = json.dumps(["synthetic-garden", recap["period"]["start"], recap["period"]["end"]],
                              separators=(",", ":"))
        self.assertEqual(
            [path.name for path in (self.state / "context/recaps").iterdir()],
            [sha256(identity.encode()).hexdigest() + ".json"],
        )
        ledger = self.state / "context/ledger"
        self.assertEqual(len(list(ledger.iterdir())), 6)
        self.assertIn(sha256(b'["item-4"]').hexdigest() + ".json", os.listdir(ledger))
        for path in (self.state / "context/recaps", ledger, *ledger.iterdir()):
            with self.subTest(path=path.name):
                self.assertEqual(path.stat().st_mode & 0o777, 0o700 if path.is_dir() else 0o600)
        self.assertEqual(store.read("transcript"), [])

    def test_contract_broken_recaps_and_ledger_items_are_refused(self):
        """Catch an unresolved, ambiguous or engine-sent state being stored as closed."""
        sources = {name for names in self.KINDS.values() for name in names}
        cases = [case for case in json.loads((FIXTURES / "broken.json").read_text())
                 if case["valid"] in sources]
        self.assertGreaterEqual(len(cases), 10, "recap and ledger broken fixtures are missing")
        extra = [
            ("backwards-period", "recap", ["period", "end"], "2030-12-31T00:00:00Z"),
            ("duplicate-citation", "recap", ["citations"], [self.fixtures["recap"]["citations"][0]] * 2),
            ("blank-text", "recap", ["text"], " \n"),
            ("issue-not-issue", "ticketed", ["state", "issue"],
             "https://github.com/synthetic-owner/synthetic-work/pull/3"),
            ("blank-reason", "drop", ["state", "reason"], "\t"),
            ("secret-id", "drop", ["id"], "ghp_" + "A" * 36),
        ]
        cases += [{"case": c, "valid": v, "at": a, "value": x} for c, v, a, x in extra]
        for case in cases:
            record = json.loads(json.dumps(self.fixtures[case["valid"]]))
            *parents, field = case["at"]
            target = record
            for key in parents:
                target = target[key]
            if "value" in case:
                target[field] = case["value"]
            else:
                del target[field]
            with self.subTest(case=case["case"]):
                with self.assertRaises(store.StoreError):
                    store.write(record)
                self.assertFalse(self.state.exists())

    def test_free_text_is_redacted_and_ids_are_kept(self):
        """Catch recap or ledger prose persisting a secret shape."""
        secret = "Authorization: Bearer " + "Synthetic" + "OnlyBearer0123456789"
        cleaned = "Authorization: Bearer [redacted:token]"
        recap = dict(self.fixtures["recap"], text=secret)
        reply = json.loads(json.dumps(self.fixtures["reply"]))
        reply["state"]["draft"] = secret
        store.write(recap)
        store.write(reply)
        self.assertEqual(store.read("recap"), [dict(recap, text=cleaned)])
        [saved] = store.read("ledger-item")
        self.assertEqual(saved["state"], dict(reply["state"], draft=cleaned))
        self.assertEqual(saved["id"], "item-5")
        self.assertEqual(reply["state"]["draft"], secret, "the caller's record must not change")

    def test_existing_ledger_item_retry_keeps_the_stored_state(self):
        """Catch a second state for one item id silently replacing the first."""
        drop = self.fixtures["drop"]
        name = store.write(drop)
        path = self.state / "context/ledger" / name
        before = path.read_bytes()
        self.assertEqual(store.write(json.loads(json.dumps(drop))), name)
        changed = dict(self.fixtures["decide"], id=drop["id"])
        with self.assertRaisesRegex(store.StoreError, "different record already stored"):
            store.write(changed)
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(store.read("ledger-item"), [drop])

    def test_failed_ledger_publish_keeps_existing_items_and_retry_succeeds(self):
        """Catch a partial write hiding or damaging items already in the ledger."""
        store.write(self.fixtures["drop"])
        ledger = self.state / "context/ledger"
        kept = {path.name: path.read_bytes() for path in ledger.iterdir()}
        with patch("store.os.link", side_effect=OSError("synthetic publish failure")):
            with self.assertRaisesRegex(store.StoreError, "safely access"):
                store.write(self.fixtures["decide"])
        self.assertEqual({path.name: path.read_bytes() for path in ledger.iterdir()}, kept)
        store.write(self.fixtures["decide"])
        self.assertCountEqual(store.read("ledger-item"), [self.fixtures["drop"], self.fixtures["decide"]])

    def test_a_record_in_the_wrong_bucket_fails_the_whole_read(self):
        """Catch a misplaced recap being returned as a ledger item, or a partial list."""
        name = store.write(self.fixtures["recap"])
        store.write(self.fixtures["drop"])
        ledger = self.state / "context/ledger"
        misplaced = ledger / name
        misplaced.write_bytes((self.state / "context/recaps" / name).read_bytes())
        misplaced.chmod(0o600)
        with self.assertRaisesRegex(store.StoreError, "filename or kind"):
            store.read("ledger-item")
        self.assertEqual(store.read("recap"), [self.fixtures["recap"]])
