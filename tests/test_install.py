import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('media_studio_install', ROOT / 'scripts/install-package.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name)
        self.source = self.base / 'source'
        self.target = self.base / 'installed'
        self.source.mkdir()
        for name, content in {'VERSION': '1.1.0', 'docker-compose.yml': 'new compose', '.env.example': 'STUDIO_MCP_TOKEN=\n',
                              'AGENTS.md': 'new rules', 'studio-mcp/server.mjs': 'new server',
                              'workspace/brand/brand.md': 'template brand', 'opencode.json': 'template config',
                              '.agents/skills/.gitkeep': ''}.items():
            path = self.source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        # Existing ordinary Claude files are preserved and reported; avoids
        # needing Windows file-symlink privileges in these installation tests.
        self.target.mkdir()
        (self.target / '.claude').mkdir()
        (self.target / 'CLAUDE.md').write_text('custom Claude rules')
        (self.target / '.claude/skills').mkdir()

    def tearDown(self):
        self.temp.cleanup()

    def test_upgrade_backs_up_changed_code_and_preserves_voice_settings_and_brand(self):
        for name, content in {'.env': 'SECRET=do-not-overwrite', 'workspace/brand/brand.md': 'my brand',
                              'workspace/brand/voice/speaker.wav': 'my private voice', 'studio-mcp/server.mjs': 'old server',
                              'opencode.json': 'my config'}.items():
            path = self.target / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        report = installer.install(self.source, self.target)
        self.assertEqual((self.target / 'studio-mcp/server.mjs').read_text(), 'new server')
        self.assertEqual((self.target / '.env').read_text(), 'SECRET=do-not-overwrite')
        self.assertEqual((self.target / 'workspace/brand/voice/speaker.wav').read_text(), 'my private voice')
        self.assertEqual((self.target / 'workspace/brand/brand.md').read_text(), 'my brand')
        self.assertEqual((self.target / 'opencode.json').read_text(), 'my config')
        self.assertTrue(any((self.target / item).read_text() == 'old server' for item in report['backups']))
        self.assertEqual((self.target / '.install-incoming/1.1.0/opencode.json').read_text(), 'template config')

    def test_reinstall_is_idempotent_and_does_not_create_new_code_backups(self):
        installer.install(self.source, self.target)
        report = installer.install(self.source, self.target)
        self.assertEqual(report['updated'], [])
        self.assertEqual(report['backups'], [])
        self.assertEqual((self.target / 'CLAUDE.md').read_text(), 'custom Claude rules')
        self.assertEqual(set(report['needs_review']), {'CLAUDE.md', '.claude/skills'})

    def test_nested_source_target_is_rejected_before_copying(self):
        with self.assertRaises(ValueError):
            installer.install(self.source, self.source / 'nested')


if __name__ == '__main__':
    unittest.main()
