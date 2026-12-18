# ADE Parity and skills.sh Discovery Gate

WizSkills (`openwizdev/WizSkills@v0.7.0`) remains the single source for all OpenWiz skills, manifests and marketplaces (openwizdev/OpenWiz#5977); this folder copies no skill content and adds no second marketplace.

- [`parity.json`](parity.json): installer folder (`contracts/install.v1.md`), WizSkills manifest and pinned tag for Claude Code, Cursor, Codex and OpenCode.
- [`check.py`](check.py): offline check for Claude Code's plugin list, Cursor's `install` entry, every skill's `agents/openai.yaml`, and every `SKILL.md` frontmatter (`https://agentskills.io/specification`).
- [`PARITY.md`](PARITY.md): generated ✓ / ✗ matrix verified by `.github/workflows/ade.yml`.

Primary source (`skills.sh` discovery): [`vercel-labs/skills@97dc068369c3`](https://github.com/vercel-labs/skills/blob/97dc068369c333513f644050f39315cb745d73d4/docs/creating-skills.md) (`src/skills/discovery.ts`, `src/sources/skills-sh.ts`). `skills.sh` automatically discovers `skills/<name>/SKILL.md` and `.claude-plugin/plugin.json` from YAML frontmatter (`name`, `description`); its optional `skills.sh.json` only lists `./`-relative subdirectories inside the same skill repo, so no discovery file belongs in `WizPlugins` and the `SKILL.md` frontmatter gate is the discovery check.

```sh
python3 -I ade/check.py /path/to/WizSkills --check-matrix ade/PARITY.md
python3 -I -B -m unittest discover -s ade -p 'test_*.py' -v
```
