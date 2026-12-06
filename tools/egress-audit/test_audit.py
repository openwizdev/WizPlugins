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

    def assert_unlisted_source(self, path, source, line, call):
        self.source.unlink(missing_ok=True)
        fixture = self.root / path
        fixture.write_text(source, encoding="utf-8")
        status, out, err = self.run_entry()
        fixture.unlink()
        self.assertEqual((status, out, err.rsplit(" ", 1)[0]),
                         (1, "", f"unlisted: {path}:{line} {call}"))

    def test_subprocess_forms_are_inventoried(self):
        for source, call in (
            ('execFile("openwiz", ["usage", "--json"], cb);', 'openwiz'),
            ('spawn("t3", ["list"]);', 't3'),
            ('execSync("curl https://example.invalid/catalog");', 'curl'),
            ('execSync(`curl https://example.invalid/catalog`);', 'curl'),
            ('exec("openwiz usage --json", cb);', 'openwiz'),
            ('childProcess.exec("t3 list", cb);', 't3'),
            ('import * as child from "node:child_process"; child.exec(cmd, cb);',
             'process (delegated shell command)'),
            ('import child from "node:child_process"; child.exec("curl", cb);', 'curl'),
            ('const child = require("child_process"); child.exec("openwiz usage", cb);', 'openwiz'),
            ('execFile(cfg.gh, args, cb);', 'process (delegated command)'),
            ('execFile("curl");', 'curl'),
            ('execFile("gh", [subcmd, ...rest], cb);', 'gh (delegated arguments)'),
            ('spawnSync("git", [options[0], "push"]);', 'git (delegated arguments)'),
            ('execFileSync("git", ["push", targets[0]]);', 'git push'),
        ):
            with self.subTest(source=source):
                self.assert_unlisted_source("t3/probe.ts", source, 1, call)

    def test_local_commands_and_regex_exec_stay_out_of_inventory(self):
        self.source.unlink()
        (self.root / "t3/probe.ts").write_text(
            'execFile("openwiz", ["--version"]);\n'
            'execFile("t3", ["help"]);\n'
            'execSync("t3 --help");\n'
            'execFile("git", ["status", paths[0]]);\n'
            'const match = /curl/.exec("curl");\n'
            'const other = pattern.exec("curl");\n',
            encoding="utf-8",
        )
        self.assertEqual(self.run_entry(), (0, "egress audit: 0 call sites checked\n", ""))

    def test_jsx_calls_are_visible_among_prose_quotes(self):
        for suffix, source, line in (
            ("tsx", "<div>It's ready.\n<button onClick={() => fetch(route)} />\nThat's all.</div>", 2),
            ("jsx", "<div>It's {fetch(route)} and that's all.</div>", 1),
            ("tsx", '<><p>"Ready {fetch(route)} now"</p></>', 1),
        ):
            with self.subTest(source=source):
                self.assert_unlisted_source(f"t3/probe.{suffix}", f"const view = {source};", line, "fetch")

    def test_template_expressions_are_executable_source(self):
        for source, line in (
            ('const label = `display ${await fetch(route)}`;', 1),
            ("const label = `display ${`it's ${fetch(route)} and that's the label`} done`;", 1),
            ('const label = `display ${{ label: "}", value: 1 }.label}\n${fetch(route)}`;', 2),
            ('const label = `<script>\nconst result = ${fetch(route)};\n</script>`;', 2),
        ):
            with self.subTest(source=source):
                self.assert_unlisted_source("t3/probe.ts", source, line, "fetch")

    def test_unterminated_template_reports_an_error_without_writing(self):
        self.source.write_text("const label = `display ${value};", encoding="utf-8")
        saved = self.ledger.read_bytes()
        self.assertEqual(self.run_entry(), (1, "", "egress audit: wizbar/catalog.ts: "
                                                       "unterminated JavaScript template\n"))
        self.assertEqual(self.ledger.read_bytes(), saved)


if __name__ == "__main__":
    unittest.main()
