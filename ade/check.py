#!/usr/bin/env python3
import argparse, json, os, re, sys, tempfile
from pathlib import Path

sys.dont_write_bytecode = True
SCHEMA, ADE_IDS = 'openwiz.ade-parity.v1', ('claude-code', 'cursor', 'codex', 'opencode')
ADE_KEYS = {'id', 'name', 'install_folder', 'manifest', 'source'}
NAME_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$', re.ASCII)
COMMIT_RE = re.compile(r'^[0-9a-f]{40}$', re.ASCII)
SOURCE_RE = re.compile(r'^openwizdev/WizSkills@v[0-9]+\.[0-9]+\.[0-9]+$', re.ASCII)

def read_json(path):
    def unique(pairs):
        seen = {}
        for k, v in pairs:
            if k in seen: raise ValueError(f'duplicate JSON key: {k}')
            seen[k] = v
        return seen
    data = json.loads(Path(path).read_text(encoding='utf-8'), object_pairs_hook=unique)
    if not isinstance(data, dict): raise ValueError(f'{path}: expected JSON object')
    return data

def load_parity(path):
    data = read_json(path)
    if (set(data) != {'schema', 'source', 'commit', 'ades'} or data['schema'] != SCHEMA
            or not isinstance(data['source'], str) or not SOURCE_RE.fullmatch(data['source'])
            or not isinstance(data['commit'], str) or not COMMIT_RE.fullmatch(data['commit'])):
        raise ValueError(f'{path}: invalid parity header')
    ades = data['ades']
    if not isinstance(ades, list) or tuple(a.get('id') for a in ades if isinstance(a, dict)) != ADE_IDS:
        raise ValueError(f'{path}: ades must list {ADE_IDS} in order')
    for row in ades:
        if (set(row) != ADE_KEYS or row['source'] != data['source']
                or not all(isinstance(row[k], str) and row[k].strip() for k in ADE_KEYS)):
            raise ValueError(f'{path}: invalid ADE row {row.get("id")}')
    return data

def parse_frontmatter(text):
    lines = text.replace('\r\n', '\n').split('\n')
    if not lines or lines[0] != '---' or '---' not in lines[1:]:
        raise ValueError('missing --- frontmatter delimiters')
    end, fields, i = lines.index('---', 1), {}, 1
    while i < end:
        line, i = lines[i], i + 1
        if not line.strip() or line.lstrip().startswith('#') or line[0].isspace(): continue
        if ':' not in line: raise ValueError(f'malformed frontmatter line: {line}')
        key, raw = (part.strip() for part in line.split(':', 1))
        if key in fields: raise ValueError(f'duplicate frontmatter key: {key}')
        if raw in ('|', '|-', '>', '>-'):
            block = []
            while i < end and (not lines[i] or lines[i][0].isspace()): block.append(lines[i].strip()); i += 1
            fields[key] = ('\n' if raw[0] == '|' else ' ').join(p for p in block if p).strip()
        elif len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ('"', "'"):
            fields[key] = json.loads(raw) if raw[0] == '"' else raw[1:-1].replace("''", "'")
        else: fields[key] = raw
    return fields

def evaluate(checkout, parity):
    root, skills_root = Path(checkout).resolve(), Path(checkout).resolve() / 'skills'
    fail_all = {k: False for k in (*ADE_IDS, 'discovery')}
    if not skills_root.is_dir(): return fail_all, [f'{checkout}: missing skills/ directory']
    symlinks = sorted(p.name for p in skills_root.iterdir() if not p.name.startswith('.') and p.is_symlink())
    if symlinks: return fail_all, [f'{checkout}: symlinked entries under skills/: {symlinks}']
    folders = sorted(p.name for p in skills_root.iterdir() if p.is_dir() and not p.name.startswith('.'))
    if not folders: return fail_all, [f'{checkout}: no skill folders under skills/']
    expected_claude = [f'./skills/{f}' for f in folders]
    try:
        c_list = read_json(root / '.claude-plugin' / 'plugin.json').get('skills')
        if not isinstance(c_list, list) or not all(isinstance(x, str) for x in c_list) or len(c_list) != len(set(c_list)):
            c_errs = ['.claude-plugin/plugin.json: skills must be a list of unique strings']
        else:
            miss, extra = sorted(set(expected_claude) - set(c_list)), sorted(set(c_list) - set(expected_claude))
            c_errs = ([f'.claude-plugin/plugin.json: missing {miss}'] if miss else []) + ([f'.claude-plugin/plugin.json: unexpected {extra}'] if extra else [])
    except (OSError, UnicodeDecodeError, ValueError) as exc: c_errs = [f'.claude-plugin/plugin.json: {exc}']
    try:
        k_list = read_json(root / '.cursor-plugin' / 'plugin.json').get('skills')
        k_errs = [] if (isinstance(k_list, list) and './skills/install' in k_list and 'install' in folders) else ['.cursor-plugin/plugin.json: skills must include ./skills/install']
    except (OSError, UnicodeDecodeError, ValueError) as exc: k_errs = [f'.cursor-plugin/plugin.json: {exc}']
    oai_errs, fm_errs = [], []
    for f in folders:
        oai, md = skills_root / f / 'agents' / 'openai.yaml', skills_root / f / 'SKILL.md'
        try:
            if not oai.is_file() or oai.is_symlink() or not oai.read_text(encoding='utf-8').strip(): oai_errs.append(f'skills/{f}/agents/openai.yaml: missing or empty')
        except (OSError, UnicodeDecodeError) as exc: oai_errs.append(f'skills/{f}/agents/openai.yaml: {exc}')
        try:
            if not md.is_file() or md.is_symlink(): raise ValueError('missing')
            fm = parse_frontmatter(md.read_text(encoding='utf-8'))
        except (OSError, UnicodeDecodeError, ValueError) as exc: fm_errs.append(f'skills/{f}/SKILL.md: {exc}'); continue
        fn, desc = fm.get('name'), fm.get('description')
        if not isinstance(fn, str) or fn != f or len(fn) > 64 or '--' in fn or not NAME_RE.fullmatch(fn): fm_errs.append(f'skills/{f}/SKILL.md: invalid or mismatched name {fn!r}')
        if not isinstance(desc, str) or not desc.strip() or len(desc) > 1024: fm_errs.append(f'skills/{f}/SKILL.md: description must be 1..1024 characters (got {len(desc) if isinstance(desc, str) else 0})')
    return {'claude-code': not c_errs, 'cursor': not k_errs, 'codex': not oai_errs, 'opencode': not fm_errs, 'discovery': not fm_errs}, c_errs + k_errs + oai_errs + fm_errs

def render_matrix(parity, results, count):
    mark = lambda ok: '✓' if ok else '✗'
    head = ['# WizPlugins ADE Parity Matrix', '',
            f"Generated by `python3 -I ade/check.py` from `ade/parity.json` against `{parity['source']}` (`{parity['commit']}`, {count} skills).", '',
            '| ADE | Install folder | WizSkills manifest | Source | Manifest | skills.sh discovery |',
            '| --- | --- | --- | --- | --- | --- |']
    return '\n'.join(head + [f"| {r['name']} | `{r['install_folder']}` | `{r['manifest']}` | `{r['source']}` | {mark(results[r['id']])} | {mark(results['discovery'])} |" for r in parity['ades']]) + '\n'

def main(argv=None):
    ap = argparse.ArgumentParser(description='Offline ADE parity and skills.sh discovery gate.')
    ap.add_argument('checkout')
    ap.add_argument('--parity', default=str(Path(__file__).resolve().with_name('parity.json')))
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument('--write-matrix'); mode.add_argument('--check-matrix')
    args = ap.parse_args(argv)
    try: parity = load_parity(args.parity)
    except (OSError, UnicodeDecodeError, ValueError) as exc: print(f'ade-check: {exc}', file=sys.stderr); return 1
    results, errors = evaluate(args.checkout, parity)
    if errors: print('\n'.join(f'ade-check: {e}' for e in errors), file=sys.stderr); return 1
    count = sum(1 for p in (Path(args.checkout).resolve() / 'skills').iterdir() if p.is_dir() and not p.name.startswith('.'))
    matrix = render_matrix(parity, results, count)
    try:
        if args.write_matrix:
            target = Path(args.write_matrix)
            fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=f'.{target.name}.', suffix='.tmp')
            try:
                with os.fdopen(fd, 'w', encoding='utf-8') as out: out.write(matrix)
                os.replace(tmp, target)
            except Exception: os.unlink(tmp); raise
        elif args.check_matrix and Path(args.check_matrix).read_text(encoding='utf-8') != matrix:
            print(f'ade-check: {args.check_matrix} is out of date', file=sys.stderr); return 1
    except OSError as exc: print(f'ade-check: {exc}', file=sys.stderr); return 1
    print(f"ade-check: ok ({count} skills, {parity['source']})")
    return 0

if __name__ == '__main__': sys.exit(main())
