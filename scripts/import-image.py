"""Copy a local image into a Media Studio video's private assets directory."""
from __future__ import annotations

import argparse
from contextlib import contextmanager, ExitStack, suppress
import json
import os
from pathlib import Path
import re
import secrets
import stat


ROOT = Path(__file__).resolve().parents[1]
MAX_BYTES = 8 * 1024 * 1024


def image_extension(data: bytes) -> str:
    # Match the signatures accepted by studio/helpers/motion.mjs.
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'png'
    if data.startswith(b'\xff\xd8\xff'):
        return 'jpg'
    if data.startswith(b'RIFF') and data[8:12] == b'WEBP':
        return 'webp'
    raise ValueError('Expected a PNG, JPEG or WebP signature')


@contextmanager
def directory_fd(path: Path, create=()):
    # Hold a descriptor for each step so a renamed parent cannot redirect the
    # next open through a symlink. Only create components chosen by this script.
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    with ExitStack() as stack:
        def enter(name, parent=None):
            fd = os.open(name, flags, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd

        current = enter(path.anchor or '.')
        for part in path.parts[1:] if path.anchor else path.parts:
            current = enter(part, current)
        for part in create:
            with suppress(FileExistsError):
                os.mkdir(part, mode=0o700, dir_fd=current)
            current = enter(part, current)
        yield current


def read_image(source: Path) -> bytes:
    with directory_fd(source.parent) as parent:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
        fd = os.open(source.name, flags, dir_fd=parent)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError('Source must be a regular file')
            if info.st_size > MAX_BYTES:
                raise ValueError('Image exceeds 8 MiB')
            data = stream.read(MAX_BYTES + 1)
            if len(data) != info.st_size:
                raise ValueError('Image size changed during import')
            return data


def import_image(slug: str, source: Path) -> str:
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', slug):
        raise ValueError('Invalid Media Studio project slug')
    if os.name != 'posix' or not hasattr(os, 'O_NOFOLLOW'):
        raise ValueError('Run this command inside WSL or Linux')
    data = read_image(source)
    extension = image_extension(data)
    filename = f'image-{secrets.token_hex(12)}.{extension}'
    parts = ('workspace', 'videos', slug, 'assets', 'generated')
    with directory_fd(ROOT, create=parts) as target:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        fd = os.open(filename, flags, mode=0o600, dir_fd=target)
        try:
            with os.fdopen(fd, 'wb') as stream:
                stream.write(data)
        except BaseException:
            with suppress(FileNotFoundError):
                os.unlink(filename, dir_fd=target)
            raise
    return '/' + '/'.join((*parts, filename))


def main(argv=None):
    parser = argparse.ArgumentParser(
        description='Copy a local PNG, JPEG or WebP (up to 8 MiB) into a video project. '
                    'Print its container image_path as JSON. Run in WSL or Linux.')
    parser.add_argument('project_slug', help='Video project identifier, e.g. first-demo')
    parser.add_argument('image', type=Path, help='Local file, e.g. /mnt/c/Art/cover.png (no symlinks)')
    args = parser.parse_args(argv)
    try:
        result = import_image(args.project_slug, args.image)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    print(json.dumps({'image_path': result}))


if __name__ == '__main__':
    main()
