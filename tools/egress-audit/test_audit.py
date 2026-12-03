from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import audit


class AuditTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        (self.root / "t3").mkdir()
        (self.root / "wizbar").mkdir()
        self.source = self.root / "wizbar/catalog.ts"
        self.source.write_text('fetch("https://example.invalid/catalog");\n', encoding="utf-8")
        self.ledger = self.root / "tools/egress-audit/allowed.json"
        self.ledger.parent.mkdir(parents=True)
        self.save([])

    def run_entry(self):
        with (redirect_stdout(StringIO()) as out, redirect_stderr(StringIO()) as err,
              patch("socket.socket", side_effect=AssertionError("network is forbidden")),
              patch("subprocess.Popen", side_effect=AssertionError("subprocess is forbidden"))):
            code = audit.main(["--root", str(self.root)])
        return code, out.getvalue(), err.getvalue()

    def row(self, reason="owner-started: fetch the selected catalog"):
        return {"path": "wizbar/catalog.ts", "call": "fetch", "site": "018083f0e9e54b81-1", "reason": reason}

    def save(self, rows):
        self.ledger.write_text(json.dumps(rows) + "\n", encoding="utf-8")

    def test_planted_call_is_unlisted(self):
        self.assertEqual(self.run_entry(), (1, "", "unlisted: wizbar/catalog.ts:1 fetch 018083f0e9e54b81-1\n"))

    def test_saved_ledger_survives_failed_source_read_and_retry(self):
        self.save([self.row()])
        saved = self.ledger.read_bytes()
        original = self.source.read_bytes()
        unrelated = self.root / "unrelated.txt"
        unrelated.write_bytes(b"synthetic saved data\n")
        success = (0, "egress audit: 1 call sites checked\n", "")
        self.assertEqual(self.run_entry(), success)
        self.source.write_bytes(b"\xff")
        self.assertEqual(self.run_entry(), (1, "", "egress audit: wizbar/catalog.ts: cannot read source\n"))
        self.assertEqual(self.source.read_bytes(), b"\xff")
        self.assertEqual(self.ledger.read_bytes(), saved)
        self.source.write_bytes(original)
        self.assertEqual(self.run_entry(), success)
        self.assertEqual(self.ledger.read_bytes(), saved)
        self.assertEqual(unrelated.read_bytes(), b"synthetic saved data\n")

    def test_duplicate_ledger_fails_without_writing(self):
        self.save([self.row(), self.row()])
        saved = self.ledger.read_bytes()
        self.assertEqual(self.run_entry(), (1, "", "egress audit: duplicate inventory row\n"))
        self.assertEqual(self.ledger.read_bytes(), saved)

    def test_only_pinned_opt_in_rows_pass_and_breach_is_visible(self):
        for reason, code in (("opt-in: telemetry", 0), ("opt-in: channels.t3", 1)):
            with self.subTest(reason=reason):
                self.save([self.row(reason)])
                self.assertEqual(self.run_entry()[0], code)
        self.save([self.row("breach: #100")])
        self.assertEqual(self.run_entry(), (0,
            "breach: #100 wizbar/catalog.ts fetch\negress audit: 1 call sites checked\n", ""))
        self.source.unlink()
        self.assertEqual(self.run_entry(), (1, "", "stale: wizbar/catalog.ts fetch 018083f0e9e54b81-1\n"))

    def test_delegated_calls_and_inline_script_are_scanned(self):
        self.source.unlink()
        (self.root / "t3/board.tsx").write_text(
            'const display = "fetch(display only)";\n'
            '// fetch("comment only");\n'
            'execFile(gh, args);\n'
            'execFile("git", ["status"]);\n'
            'execFile("curl", ["https://example.invalid/catalog"]);\n'
            'const page = `<script nonce="${nonce}">\n'
            '  fetch("/board");\n'
            '</script>`;\n',
            encoding="utf-8",
        )
        status, out, err = self.run_entry()
        self.assertEqual((status, out), (1, ""))
        self.assertEqual([line.rsplit(" ", 1)[0] for line in err.splitlines()], [
            "unlisted: t3/board.tsx:3 gh (delegated arguments)",
            "unlisted: t3/board.tsx:5 curl",
            "unlisted: t3/board.tsx:7 fetch",
        ])


if __name__ == "__main__":
    unittest.main()
