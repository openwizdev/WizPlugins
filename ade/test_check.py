import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
CHECK = ROOT / 'ade' / 'check.py'
PARITY = ROOT / 'ade' / 'parity.json'
MATRIX = ROOT / 'ade' / 'PARITY.md'
WORKFLOW = ROOT / '.github' / 'workflows' / 'ade.yml'
WIZSKILLS_LOCK_COMMIT = '3550755c983e6d6b6c7d05099099713e774ca200'


def make_fixture(root, skills=('install', 'grill'), *, claude_skills=None, cursor_skills=None,
                 missing_openai=(), descriptions=None, names=None, raw_skill_md=None):
    root = Path(root)
    (root / '.claude-plugin').mkdir(parents=True, exist_ok=True)
    (root / '.cursor-plugin').mkdir(parents=True, exist_ok=True)
    descriptions = descriptions or {}
    names = names or {}
    raw_skill_md = raw_skill_md or {}
    for skill in skills:
        sdir = root / 'skills' / skill
        sdir.mkdir(parents=True, exist_ok=True)
        if skill in raw_skill_md:
            (sdir / 'SKILL.md').write_text(raw_skill_md[skill], encoding='utf-8')
        else:
            sname = names.get(skill, skill)
            desc = descriptions.get(skill, f'Run {skill} workflow cleanly.')
            (sdir / 'SKILL.md').write_text(
                f'---\nname: {sname}\ndescription: "{desc}"\n---\n\n# {skill}\n',
                encoding='utf-8',
            )
        if skill not in missing_openai:
            (sdir / 'agents').mkdir(parents=True, exist_ok=True)
            (sdir / 'agents' / 'openai.yaml').write_text(
                f'interface:\n  display_name: "{skill}"\n  short_description: "Run {skill}"\n',
                encoding='utf-8',
            )
    c_list = [f'./skills/{s}' for s in skills] if claude_skills is None else claude_skills
    (root / '.claude-plugin' / 'plugin.json').write_text(
        json.dumps({'name': 'openwiz', 'version': '0.7.0', 'skills': c_list}),
        encoding='utf-8',
    )
    k_list = ['./skills/install'] if cursor_skills is None else cursor_skills
    (root / '.cursor-plugin' / 'plugin.json').write_text(
        json.dumps({'name': 'openwiz', 'version': '0.7.0', 'skills': k_list}),
        encoding='utf-8',
    )
    return root


def run_check(*args):
    return subprocess.run(
        [sys.executable, '-I', '-B', str(CHECK), *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=30,
    )


def load_check_module():
    spec = importlib.util.spec_from_file_location('ade_check', CHECK)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class AdeCheckTests(unittest.TestCase):
    def test_missing_openai_yaml_fails_with_skill_name(self):
        with self.subTest('catches: missing agents/openai.yaml passing silently without naming the skill'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            with tempfile.TemporaryDirectory() as tmp:
                tree = make_fixture(Path(tmp) / 'ws', skills=('install', 'build-ticket'), missing_openai=('build-ticket',))
                res = run_check(str(tree))
                self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
                self.assertIn('build-ticket', res.stderr)
                self.assertIn('openai.yaml', res.stderr)
                mod = load_check_module()
                parity = mod.load_parity(PARITY)
                results, errors = mod.evaluate(tree, parity)
                self.assertTrue(errors)
                self.assertFalse(results['codex'])
                self.assertIn('✗', mod.render_matrix(parity, results, 2))

    def test_description_length_boundaries(self):
        with self.subTest('catches: over-long or empty SKILL.md description passing discovery'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            with tempfile.TemporaryDirectory() as tmp:
                ok_tree = make_fixture(Path(tmp) / 'ok', descriptions={'grill': 'a' * 1024})
                res_ok = run_check(str(ok_tree))
                self.assertEqual(res_ok.returncode, 0, res_ok.stdout + res_ok.stderr)

                long_tree = make_fixture(Path(tmp) / 'long', descriptions={'grill': 'a' * 1025})
                res_long = run_check(str(long_tree))
                self.assertEqual(res_long.returncode, 1, res_long.stdout + res_long.stderr)
                self.assertIn('grill', res_long.stderr)
                self.assertIn('1024', res_long.stderr)

                empty_tree = make_fixture(Path(tmp) / 'empty', descriptions={'grill': '   '})
                res_empty = run_check(str(empty_tree))
                self.assertEqual(res_empty.returncode, 1, res_empty.stdout + res_empty.stderr)
                self.assertIn('grill', res_empty.stderr)

    def test_frontmatter_name_and_yaml_guards(self):
        with self.subTest('catches: invalid, mismatched, over-64-char or duplicate-key SKILL.md frontmatter'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            with tempfile.TemporaryDirectory() as tmp:
                exact_64 = 'a' * 64
                t64 = make_fixture(Path(tmp) / 'n64', skills=('install', exact_64))
                self.assertEqual(run_check(str(t64)).returncode, 0)

                over_64 = 'a' * 65
                t65 = make_fixture(Path(tmp) / 'n65', skills=('install', over_64))
                r65 = run_check(str(t65))
                self.assertEqual(r65.returncode, 1)
                self.assertIn(over_64, r65.stderr)

                mismatch = make_fixture(Path(tmp) / 'mm', names={'grill': 'other-name'})
                rmm = run_check(str(mismatch))
                self.assertEqual(rmm.returncode, 1)
                self.assertIn('grill', rmm.stderr)

                bad_case = make_fixture(Path(tmp) / 'uc', skills=('install', 'BadName'))
                self.assertEqual(run_check(str(bad_case)).returncode, 1)

                double_hyphen = make_fixture(Path(tmp) / 'dh', skills=('install', 'bad--name'))
                self.assertEqual(run_check(str(double_hyphen)).returncode, 1)

                dup_key = make_fixture(
                    Path(tmp) / 'dup',
                    raw_skill_md={'grill': '---\nname: grill\nname: grill\ndescription: ok\n---\n'},
                )
                self.assertEqual(run_check(str(dup_key)).returncode, 1)

                no_close = make_fixture(
                    Path(tmp) / 'noclose',
                    raw_skill_md={'grill': '---\nname: grill\ndescription: ok\n'},
                )
                self.assertEqual(run_check(str(no_close)).returncode, 1)

                folded = make_fixture(
                    Path(tmp) / 'folded',
                    raw_skill_md={'grill': '---\nname: grill\ndescription: >\n  Line one\n  line two\n---\n'},
                )
                self.assertEqual(run_check(str(folded)).returncode, 0)

    def test_claude_and_cursor_manifest_guards(self):
        with self.subTest('catches: Claude manifest omitting a skill or Cursor manifest dropping install'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            with tempfile.TemporaryDirectory() as tmp:
                miss_claude = make_fixture(Path(tmp) / 'mc', claude_skills=['./skills/install'])
                rc = run_check(str(miss_claude))
                self.assertEqual(rc.returncode, 1)
                self.assertIn('grill', rc.stderr)

                extra_claude = make_fixture(Path(tmp) / 'ec', claude_skills=['./skills/install', './skills/grill', './skills/ghost'])
                self.assertEqual(run_check(str(extra_claude)).returncode, 1)

                miss_cursor = make_fixture(Path(tmp) / 'mk', cursor_skills=['./skills/grill'])
                rk = run_check(str(miss_cursor))
                self.assertEqual(rk.returncode, 1)
                self.assertIn('install', rk.stderr)

                dup_json = make_fixture(Path(tmp) / 'dj')
                (dup_json / '.cursor-plugin' / 'plugin.json').write_text(
                    '{"skills": ["./skills/install"], "skills": ["./skills/install"]}',
                    encoding='utf-8',
                )
                self.assertEqual(run_check(str(dup_json)).returncode, 1)

    def test_parity_file_matrix_and_cli_boundaries(self):
        with self.subTest('catches: invalid parity.json, drifted PARITY.md, unsafe overwrite or quoting bugs'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            self.assertTrue(PARITY.is_file(), 'missing ade/parity.json')
            self.assertTrue(MATRIX.is_file(), 'missing ade/PARITY.md')
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                spaced = make_fixture(base / "wiz 'skills' tree")
                matrix_out = base / 'PARITY.md'
                existing_other = base / 'keep.txt'
                existing_other.write_text('untouched\n', encoding='utf-8')

                res = run_check(str(spaced), '--write-matrix', str(matrix_out))
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertEqual(res.stderr, '')
                text = matrix_out.read_text(encoding='utf-8')
                self.assertIn('✓', text)
                self.assertNotIn('✗', text)
                self.assertEqual(existing_other.read_text(encoding='utf-8'), 'untouched\n')

                chk_ok = run_check(str(spaced), '--check-matrix', str(matrix_out))
                self.assertEqual(chk_ok.returncode, 0, chk_ok.stdout + chk_ok.stderr)

                matrix_out.write_text('stale\n', encoding='utf-8')
                chk_bad = run_check(str(spaced), '--check-matrix', str(matrix_out))
                self.assertEqual(chk_bad.returncode, 1)

                sentinel = 'keep-existing-matrix\n'
                matrix_out.write_text(sentinel, encoding='utf-8')
                bad_parity = base / 'bad-parity.json'
                bad_parity.write_text('{"schema": "bad"}', encoding='utf-8')
                res_bad_p = run_check(str(spaced), '--parity', str(bad_parity), '--write-matrix', str(matrix_out))
                self.assertEqual(res_bad_p.returncode, 1)
                self.assertEqual(matrix_out.read_text(encoding='utf-8'), sentinel)

                bad_tree = make_fixture(base / 'broken', missing_openai=('grill',))
                res_fail = run_check(str(bad_tree), '--write-matrix', str(matrix_out))
                self.assertEqual(res_fail.returncode, 1)
                self.assertEqual(matrix_out.read_text(encoding='utf-8'), sentinel)

                empty_skills = base / 'empty-skills'
                (empty_skills / 'skills').mkdir(parents=True)
                self.assertEqual(run_check(str(empty_skills)).returncode, 1)

                bad_flag = run_check('--no-such-flag')
                self.assertEqual(bad_flag.returncode, 2)

    def test_workflow_is_read_only_and_pinned(self):
        with self.subTest('catches: ade.yml requesting write permission or unpinned actions'):
            self.assertTrue(WORKFLOW.is_file(), 'missing .github/workflows/ade.yml')
            text = WORKFLOW.read_text(encoding='utf-8')
            self.assertIn('contents: read', text)
            self.assertNotRegex(text, r'(?i):\s*write\b')
            self.assertIn('persist-credentials: false', text)
            self.assertIn('openwizdev/WizSkills', text)
            self.assertIn(WIZSKILLS_LOCK_COMMIT, text)
            for uses in re.findall(r'uses:\s*(\S+)', text):
                self.assertRegex(uses, r'^[^@]+@[0-9a-f]{40}$', f'unpinned action: {uses}')
            self.assertIn('unittest discover -s ade', text)
            self.assertIn('ade/check.py', text)

    def test_committed_matrix_and_parity_data(self):
        with self.subTest('catches: parity.json missing an ADE row or PARITY.md missing expected matrix rows'):
            self.assertTrue(PARITY.is_file(), 'missing ade/parity.json')
            self.assertTrue(MATRIX.is_file(), 'missing ade/PARITY.md')
            data = json.loads(PARITY.read_text(encoding='utf-8'))
            self.assertEqual(data.get('schema'), 'openwiz.ade-parity.v1')
            self.assertEqual(data.get('source'), 'openwizdev/WizSkills@v0.7.0')
            self.assertEqual([a['name'] for a in data.get('ades', [])],
                             ['Claude Code', 'Cursor', 'Codex', 'OpenCode'])
            matrix = MATRIX.read_text(encoding='utf-8')
            for name in ('Claude Code', 'Cursor', 'Codex', 'OpenCode'):
                self.assertIn(name, matrix)
            self.assertIn('✓', matrix)


    def test_symlink_and_unwritable_matrix_fail_closed(self):
        with self.subTest('catches: symlinked skill folder or missing write-matrix parent passing or crashing'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                outside = base / 'outside'
                outside.mkdir()
                tree = make_fixture(base / 'sym')
                (tree / 'skills' / 'link-skill').symlink_to(outside)
                res_sym = run_check(str(tree))
                self.assertEqual(res_sym.returncode, 1)
                self.assertIn('symlink', res_sym.stderr)

                ok = make_fixture(base / 'ok')
                res_dir = run_check(str(ok), '--write-matrix', str(base / 'no-such-dir' / 'PARITY.md'))
                self.assertEqual(res_dir.returncode, 1)
                self.assertIn('ade-check:', res_dir.stderr)
                self.assertNotIn('Traceback', res_dir.stderr)

if __name__ == '__main__':
    unittest.main()
