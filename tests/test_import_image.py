import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('image_import', ROOT / 'scripts/import-image.py')
images = importlib.util.module_from_spec(spec)
spec.loader.exec_module(images)
PNG = b'\x89PNG\r\n\x1a\n'


class ImageValidationTests(unittest.TestCase):
    def test_signature_matches_renderer(self):
        self.assertEqual(images.image_extension(PNG + b'data'), 'png')
        self.assertEqual(images.image_extension(b'\xff\xd8\xff\xe0'), 'jpg')
        self.assertEqual(images.image_extension(b'RIFF\x12\x00\x00\x00WEBPVP8 '), 'webp')
        for data in (b'', b'PNG', b'\xff\xd8', b'RIFF1234WAVE', b'ABCD1234WEBP', b'<svg/>'):
            with self.subTest(data=data), self.assertRaises(ValueError):
                images.image_extension(data)

    def test_slug_matches_studio_before_accessing_the_source(self):
        for slug in ('', '.', '..', '../out', '/tmp', 'a/b', 'a\\b', '_demo', 'a.b', 'a\n', 'a' * 65):
            with self.subTest(slug=slug), self.assertRaisesRegex(ValueError, 'slug'):
                images.import_image(slug, Path('missing'))


@unittest.skipUnless(os.name == 'posix' and hasattr(os, 'O_NOFOLLOW'), 'Run filesystem tests in WSL/Linux')
class ImageImportTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / 'studio'
        self.root.mkdir()
        root_patch = patch.object(images, 'ROOT', self.root)
        root_patch.start()
        self.addCleanup(root_patch.stop)
        self.source = self.base / 'art with spaces.jpg'
        self.source.write_bytes(PNG + b'unchanged')
        self.output = self.root / 'workspace/videos/demo_1/assets/generated'

    def test_cli_prints_a_new_container_path_and_preserves_input_bytes(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            images.main(['demo_1', str(self.source)])
        path = json.loads(output.getvalue())['image_path']
        self.assertRegex(path, r'^/workspace/videos/demo_1/assets/generated/image-[0-9a-f]{24}\.png$')
        copy = self.root / path.lstrip('/')
        self.assertEqual(copy.read_bytes(), self.source.read_bytes())
        self.assertNotEqual(path, images.import_image('demo_1', self.source))
        self.assertEqual(len(list(self.output.iterdir())), 2)

    def test_invalid_images_create_no_workspace(self):
        for data in (b'', b'not a jpeg', PNG.ljust(images.MAX_BYTES + 1, b'0')):
            self.source.write_bytes(data)
            with self.assertRaises(ValueError):
                images.import_image('demo_1', self.source)
        self.assertFalse((self.root / 'workspace').exists())

    def test_accepts_exact_size_limit(self):
        with self.source.open('r+b') as image:
            image.truncate(images.MAX_BYTES)
        path = images.import_image('a' * 64, self.source)
        self.assertEqual((self.root / path[1:]).stat().st_size, images.MAX_BYTES)

    def test_refuses_source_links_and_non_regular_files(self):
        link = self.base / 'link.png'
        link.symlink_to(self.source)
        alias = self.base / 'alias'
        alias.symlink_to(self.base, target_is_directory=True)
        fifo = self.base / 'pipe'
        os.mkfifo(fifo)
        for source in (link, alias / self.source.name, fifo, self.root):
            with self.subTest(source=source), self.assertRaises((ValueError, OSError)):
                images.import_image('demo_1', source)
        self.assertFalse((self.root / 'workspace').exists())

    def test_refuses_links_in_each_destination_component(self):
        outside = self.base / 'outside'
        outside.mkdir()
        directory = self.root
        for part in self.output.relative_to(self.root).parts:
            directory = directory / part
            directory.symlink_to(outside, target_is_directory=True)
            with self.subTest(part=part), self.assertRaises(OSError):
                images.import_image('demo_1', self.source)
            directory.unlink()
            directory.mkdir()
        self.assertEqual(list(outside.iterdir()), [])

    def test_collision_never_replaces_files_or_follows_dangling_links(self):
        self.output.mkdir(parents=True)
        existing = self.output / 'image-fixed.png'
        existing.write_bytes(b'original')
        with patch.object(images.secrets, 'token_hex', return_value='fixed'):
            with self.assertRaises(FileExistsError):
                images.import_image('demo_1', self.source)
            self.assertEqual(existing.read_bytes(), b'original')
            existing.unlink()
            outside = self.base / 'absent'
            existing.symlink_to(outside)
            with self.assertRaises(FileExistsError):
                images.import_image('demo_1', self.source)
            self.assertTrue(existing.is_symlink())
            self.assertFalse(outside.exists())


if __name__ == '__main__':
    unittest.main()
