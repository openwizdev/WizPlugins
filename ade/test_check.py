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


def init_git_fixture(root):
    root = Path(root)
    env = {
        'PATH': '/usr/local/bin:/usr/bin:/bin',
        'GIT_AUTHOR_NAME': 'synthetic',
        'GIT_AUTHOR_EMAIL': 'synthetic@users.noreply.github.com',
        'GIT_COMMITTER_NAME': 'synthetic',
        'GIT_COMMITTER_EMAIL': 'synthetic@users.noreply.github.com',
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': '/dev/null',
    }
    subprocess.run(['git', 'init', '-q'], cwd=root, env=env, check=True)
    subprocess.run(['git', 'add', '.'], cwd=root, env=env, check=True)
    subprocess.run(['git', 'commit', '-q', '-m', 'seed'], cwd=root, env=env, check=True)
    return subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, env=env, text=True).strip()


def write_parity_for_commit(path, commit):
    data = json.loads(PARITY.read_text(encoding='utf-8'))
    data['commit'] = commit
    Path(path).write_text(json.dumps(data), encoding='utf-8')
    return Path(path)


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

    def test_frontmatter_yaml_scalars_comments_and_quotes(self):
        with self.subTest('catches: non-string YAML scalars, comment-only values or malformed quotes passing discovery (R1)'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                bad_cases = {
                    'bool-true': '---\nname: grill\ndescription: true\n---\n',
                    'bool-false': '---\nname: grill\ndescription: false\n---\n',
                    'null-word': '---\nname: grill\ndescription: null\n---\n',
                    'tilde-null': '---\nname: grill\ndescription: ~\n---\n',
                    'number-int': '---\nname: grill\ndescription: 123\n---\n',
                    'number-float': '---\nname: grill\ndescription: 3.14\n---\n',
                    'comment-only': '---\nname: grill\ndescription: # just a comment\n---\n',
                    'flow-list': '---\nname: grill\ndescription: [a, b]\n---\n',
                    'flow-map': '---\nname: grill\ndescription: {a: b}\n---\n',
                    'unterminated-quote': '---\nname: grill\ndescription: "unterminated\n---\n',
                    'trailing-after-quote': '---\nname: grill\ndescription: "ok" junk\n---\n',
                    'unquoted-colon': '---\nname: grill\ndescription: bad: colon\n---\n',
                    'non-str-name': '---\nname: true\ndescription: valid text\n---\n',
                }
                for label, raw in bad_cases.items():
                    tree = make_fixture(base / label, raw_skill_md={'grill': raw})
                    res = run_check(str(tree))
                    self.assertEqual(res.returncode, 1, f'{label} should fail: {res.stdout} {res.stderr}')

                good_cases = {
                    'quoted-bool': '---\nname: grill\ndescription: "true"\n---\n',
                    'single-quoted': "---\nname: grill\ndescription: 'It''s a valid: description'\n---\n",
                    'quoted-comment': '---\nname: grill\ndescription: "valid text" # trailing comment\n---\n',
                    'plain-comment': '---\nname: grill\ndescription: valid plain text # inline comment\n---\n',
                    'digit-prefix-str': '---\nname: grill\ndescription: 30-second fleet guide\n---\n',
                }
                for label, raw in good_cases.items():
                    tree = make_fixture(base / label, raw_skill_md={'grill': raw})
                    res = run_check(str(tree))
                    self.assertEqual(res.returncode, 0, f'{label} should pass: {res.stdout} {res.stderr}')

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

    def test_parity_file_matrix_provenance_and_cli_boundaries(self):
        with self.subTest('catches: unverified checkout confirming pinned matrix, drifted PARITY.md, unsafe overwrite or quoting bugs (R3)'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            self.assertTrue(PARITY.is_file(), 'missing ade/parity.json')
            self.assertTrue(MATRIX.is_file(), 'missing ade/PARITY.md')
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                spaced = make_fixture(base / "wiz 'skills' tree")
                unverified_res = run_check(str(spaced))
                self.assertEqual(unverified_res.returncode, 0, unverified_res.stdout + unverified_res.stderr)
                self.assertIn('unverified', unverified_res.stdout)
                self.assertNotIn('openwizdev/WizSkills@v0.7.0', unverified_res.stdout)

                matrix_out = base / 'PARITY.md'
                sentinel = 'keep-existing-matrix\n'
                matrix_out.write_text(sentinel, encoding='utf-8')
                self.assertEqual(run_check(str(spaced), '--write-matrix', str(matrix_out)).returncode, 1)
                self.assertEqual(matrix_out.read_text(encoding='utf-8'), sentinel)
                self.assertEqual(run_check(str(spaced), '--check-matrix', str(matrix_out)).returncode, 1)

                commit = init_git_fixture(spaced)
                parity_pin = write_parity_for_commit(base / 'parity.json', commit)
                existing_other = base / 'keep.txt'
                existing_other.write_text('untouched\n', encoding='utf-8')

                res = run_check(str(spaced), '--parity', str(parity_pin), '--write-matrix', str(matrix_out))
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertEqual(res.stderr, '')
                self.assertIn('openwizdev/WizSkills@v0.7.0', res.stdout)
                text = matrix_out.read_text(encoding='utf-8')
                self.assertIn('✓', text)
                self.assertNotIn('✗', text)
                self.assertEqual(existing_other.read_text(encoding='utf-8'), 'untouched\n')

                chk_ok = run_check(str(spaced), '--parity', str(parity_pin), '--check-matrix', str(matrix_out))
                self.assertEqual(chk_ok.returncode, 0, chk_ok.stdout + chk_ok.stderr)

                # Dirty edit to a tracked file must fail pinned --check-matrix and --write-matrix
                orig_md = (spaced / 'skills' / 'grill' / 'SKILL.md').read_text(encoding='utf-8')
                (spaced / 'skills' / 'grill' / 'SKILL.md').write_text(
                    '---\nname: grill\ndescription: "Edited locally."\n---\n',
                    encoding='utf-8',
                )
                self.assertEqual(run_check(str(spaced), '--parity', str(parity_pin), '--check-matrix', str(matrix_out)).returncode, 1)
                self.assertEqual(run_check(str(spaced), '--parity', str(parity_pin), '--write-matrix', str(matrix_out)).returncode, 1)
                self.assertEqual(matrix_out.read_text(encoding='utf-8'), text)
                (spaced / 'skills' / 'grill' / 'SKILL.md').write_text(orig_md, encoding='utf-8')

                # Wrong pinned commit SHA must fail --check-matrix
                wrong_pin = write_parity_for_commit(base / 'wrong-parity.json', '0' * 40)
                self.assertEqual(run_check(str(spaced), '--parity', str(wrong_pin), '--check-matrix', str(matrix_out)).returncode, 1)

                # Untracked file inside checkout must fail --check-matrix
                (spaced / 'untracked.txt').write_text('extra\n', encoding='utf-8')
                self.assertEqual(run_check(str(spaced), '--parity', str(parity_pin), '--check-matrix', str(matrix_out)).returncode, 1)
                (spaced / 'untracked.txt').unlink()

                # Drifted PARITY.md must fail --check-matrix
                matrix_out.write_text('stale\n', encoding='utf-8')
                self.assertEqual(run_check(str(spaced), '--parity', str(parity_pin), '--check-matrix', str(matrix_out)).returncode, 1)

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

    def test_symlink_guards_on_all_path_components_and_unwritable_matrix(self):
        with self.subTest('catches: symlinked skills root, agents parent, manifest dirs or files bypassing guard (R2)'):
            self.assertTrue(CHECK.is_file(), 'missing ade/check.py')
            with tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                outside = base / 'outside'
                outside.mkdir()
                (outside / 'openai.yaml').write_text('interface:\n  display_name: "grill"\n', encoding='utf-8')

                # 1. Symlinked agents/ parent directory (reported R2 break)
                t_agents = make_fixture(base / 'sym-agents', missing_openai=('grill',))
                (t_agents / 'skills' / 'grill' / 'agents').symlink_to(outside)
                res_agents = run_check(str(t_agents))
                self.assertEqual(res_agents.returncode, 1, res_agents.stdout + res_agents.stderr)
                self.assertIn('symlink', res_agents.stderr.lower())

                # 2. Symlinked skills/ root directory
                real_skills = make_fixture(base / 'real-skills')
                t_root = base / 'sym-root'
                t_root.mkdir()
                (t_root / '.claude-plugin').mkdir()
                (t_root / '.claude-plugin' / 'plugin.json').write_text(
                    (real_skills / '.claude-plugin' / 'plugin.json').read_text(encoding='utf-8'), encoding='utf-8')
                (t_root / '.cursor-plugin').mkdir()
                (t_root / '.cursor-plugin' / 'plugin.json').write_text(
                    (real_skills / '.cursor-plugin' / 'plugin.json').read_text(encoding='utf-8'), encoding='utf-8')
                (t_root / 'skills').symlink_to(real_skills / 'skills')
                res_root = run_check(str(t_root))
                self.assertEqual(res_root.returncode, 1, res_root.stdout + res_root.stderr)
                self.assertIn('symlink', res_root.stderr.lower())

                # 3. Symlinked top-level skill folder
                t_skill = make_fixture(base / 'sym-skill')
                (t_skill / 'skills' / 'link-skill').symlink_to(outside)
                self.assertEqual(run_check(str(t_skill)).returncode, 1)

                # 4. Symlinked .claude-plugin dir and .cursor-plugin/plugin.json file
                t_claude = make_fixture(base / 'sym-claude')
                real_claude_json = (t_claude / '.claude-plugin' / 'plugin.json').read_text(encoding='utf-8')
                (t_claude / '.claude-plugin' / 'plugin.json').unlink()
                (t_claude / '.claude-plugin').rmdir()
                ext_c = base / 'ext-claude'
                ext_c.mkdir()
                (ext_c / 'plugin.json').write_text(real_claude_json, encoding='utf-8')
                (t_claude / '.claude-plugin').symlink_to(ext_c)
                self.assertEqual(run_check(str(t_claude)).returncode, 1)

                t_cursor = make_fixture(base / 'sym-cursor')
                real_cursor_json = (t_cursor / '.cursor-plugin' / 'plugin.json').read_text(encoding='utf-8')
                (t_cursor / '.cursor-plugin' / 'plugin.json').unlink()
                ext_k = base / 'ext-cursor.json'
                ext_k.write_text(real_cursor_json, encoding='utf-8')
                (t_cursor / '.cursor-plugin' / 'plugin.json').symlink_to(ext_k)
                self.assertEqual(run_check(str(t_cursor)).returncode, 1)

                # 5. Missing --write-matrix parent directory fails cleanly (no traceback)
                ok = make_fixture(base / 'ok')
                commit = init_git_fixture(ok)
                parity_pin = write_parity_for_commit(base / 'ok-parity.json', commit)
                res_dir = run_check(str(ok), '--parity', str(parity_pin), '--write-matrix', str(base / 'no-such-dir' / 'PARITY.md'))
                self.assertEqual(res_dir.returncode, 1)
                self.assertIn('ade-check:', res_dir.stderr)
                self.assertNotIn('Traceback', res_dir.stderr)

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


if __name__ == '__main__':
    unittest.main()
