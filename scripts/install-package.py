"""Install/update source code while preserving workspace data and local settings."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import uuid

PRESERVE = {'.env', '.codex/config.toml', '.cursor/mcp.json', 'opencode.json', '.wslconfig.example'}
LINKS = {'CLAUDE.md': 'AGENTS.md', '.claude/skills': '../.agents/skills'}


def install(source: Path, target: Path):
    if target.is_symlink():
        raise ValueError('Installation target must be a real directory')
    source = source.resolve()
    target = target.resolve()
    if source == target or source.is_relative_to(target) or target.is_relative_to(source):
        raise ValueError('Source and installation target must be separate directories')
    if not (source / 'docker-compose.yml').is_file():
        raise ValueError('Package is missing docker-compose.yml')
    version = (source / 'VERSION').read_text().strip()
    if not version or any(character not in '0123456789.-' for character in version):
        raise ValueError('Invalid package version')
    target.mkdir(parents=True, exist_ok=True)
    backup_name = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S') + '-' + uuid.uuid4().hex[:8]
    backup_root = target / '.install-backups' / backup_name
    report = {'version': version, 'updated': [], 'preserved': [], 'backups': [], 'needs_review': []}

    def destination(relative):
        result = target / relative
        if not result.resolve().is_relative_to(target):
            raise ValueError(f'Existing symlink leaves installation directory: {relative}')
        return result

    def atomic_copy(origin, output):
        output.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary_name = tempfile.mkstemp(prefix='.install-', dir=output.parent)
        os.close(descriptor)
        temporary = Path(temporary_name)
        try:
            shutil.copy2(origin, temporary)
            os.replace(temporary, output)
        finally:
            temporary.unlink(missing_ok=True)

    for entry in sorted(source.rglob('*')):
        relative = entry.relative_to(source).as_posix()
        if entry.is_symlink():
            if relative not in LINKS or os.readlink(entry) != LINKS[relative]:
                raise ValueError(f'Unexpected package symlink: {relative}')
            continue
        output = destination(relative)
        if entry.is_dir():
            output.mkdir(parents=True, exist_ok=True)
            continue
        if not entry.is_file():
            raise ValueError(f'Unsupported package entry: {relative}')
        exists = output.exists()
        if exists and (relative in PRESERVE or relative.startswith(('workspace/', '.agents/skills/'))):
            report['preserved'].append(relative)
            if relative in PRESERVE and output.is_file() and entry.read_bytes() != output.read_bytes():
                incoming = destination(f'.install-incoming/{version}/{relative}')
                atomic_copy(entry, incoming)
            continue
        if exists:
            if not output.is_file() or output.is_symlink():
                raise ValueError(f'Refusing to replace a non-regular managed file: {relative}')
            if entry.read_bytes() == output.read_bytes():
                continue
            backup = destination((backup_root / relative).relative_to(target))
            backup.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            shutil.copy2(output, backup)
            backup.chmod(0o600)
            report['backups'].append(backup.relative_to(target).as_posix())
        atomic_copy(entry, output)
        report['updated'].append(relative)

    for relative, expected in LINKS.items():
        output = destination(relative)
        output.parent.mkdir(parents=True, exist_ok=True)
        if output.is_symlink():
            if os.readlink(output) == expected:
                continue
            report['needs_review'].append(relative)
            continue
        if output.exists():
            report['needs_review'].append(relative)
            continue
        os.symlink(expected, output, target_is_directory=relative == '.claude/skills')
    env = destination('.env')
    if not env.exists():
        atomic_copy(source / '.env.example', env)
        env.chmod(0o600)
    if backup_root.exists():
        backup_root.chmod(0o700)
    manifest = destination('.install-manifest.json')
    manifest.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--target', type=Path, required=True)
    arguments = parser.parse_args()
    result = install(arguments.source, arguments.target)
    print(json.dumps(result, indent=2))
    if result['needs_review']:
        raise SystemExit('Source updated; review the listed existing Claude links/directories before bootstrap.')
