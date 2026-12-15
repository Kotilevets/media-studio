"""Unit tests use a fake model; they do not download weights or assert GPU quality."""
import asyncio
import importlib.util
import io
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch
import wave

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("studio_tts_test_module", ROOT / "tts/server.py")
server = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = server
spec.loader.exec_module(server)


class FakeModel:
    def __init__(self):
        self.prompt_calls = []
        self.active = 0
        self.peak_active = 0

    def create_voice_clone_prompt(self, **kwargs):
        self.prompt_calls.append(kwargs)
        return [object()]

    def generate_voice_clone(self, **kwargs):
        self.active += 1
        self.peak_active = max(self.active, self.peak_active)
        time.sleep(.025)
        self.active -= 1
        return [np.full(2400, .1, dtype=np.float32)], 24000


class TtsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.voices = Path(self.directory.name)
        with wave.open(str(self.voices / 'speaker.wav'), 'wb') as audio:
            audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(24000)
            audio.writeframes(b'\0\0' * 2400)
        self.model = FakeModel()
        self.manager = server.ModelManager(self.voices)
        self.manager.load = lambda: setattr(self.manager, 'model', self.model)
        self.manager_patch = patch.object(server, 'manager', self.manager)
        self.manager_patch.start()
        self.cuda_calls = []
        cuda = types.SimpleNamespace(is_available=lambda: True, is_initialized=lambda: True,
            empty_cache=lambda: self.cuda_calls.append('empty'), ipc_collect=lambda: self.cuda_calls.append('ipc'))
        self.torch_patch = patch.dict(sys.modules, {'torch': types.SimpleNamespace(cuda=cuda)})
        self.torch_patch.start()

    async def asyncTearDown(self):
        self.torch_patch.stop(); self.manager_patch.stop(); self.directory.cleanup()

    async def test_blank_transcript_falls_back_and_cache_changes_with_transcript(self):
        text = self.voices / 'speaker.txt'
        text.write_text('', encoding='utf-8')
        request = server.SpeechRequest(input='Проверка голоса')
        first = await server.speech(request)
        await server.speech(request)
        self.assertEqual(len(self.model.prompt_calls), 1)
        self.assertTrue(self.model.prompt_calls[0]['x_vector_only_mode'])
        with wave.open(io.BytesIO(first.body), 'rb') as audio:
            self.assertEqual((audio.getnchannels(), audio.getframerate(), audio.getnframes()), (1, 24000, 2400))
        text.write_text('Точная расшифровка.', encoding='utf-8')
        await server.speech(request)
        self.assertFalse(self.model.prompt_calls[-1]['x_vector_only_mode'])
        self.assertEqual(self.model.prompt_calls[-1]['ref_text'], 'Точная расшифровка.')

    async def test_generation_is_serial_and_unload_clears_prompts_and_lease(self):
        await asyncio.gather(*(server.speech(server.SpeechRequest(input='Один голос')) for _ in range(3)))
        self.assertEqual(self.model.peak_active, 1)
        lease = types.SimpleNamespace(close=lambda: self.cuda_calls.append('lease-closed'))
        self.manager.lease = lease
        result = await server.unload()
        self.assertFalse(result['model_loaded'])
        self.assertEqual(self.manager.voice_prompts, {})
        self.assertIsNone(self.manager.lease)
        self.assertEqual(self.cuda_calls, ['empty', 'ipc', 'lease-closed'])

    async def test_cancelled_client_does_not_release_lock_during_generation(self):
        started = threading.Event(); finish = threading.Event(); trace = []
        def synthesis(_request):
            started.set(); finish.wait(timeout=3); trace.append('generation-finished'); return b'wave'
        self.manager.synthesize = synthesis
        self.manager.unload_sync = lambda: trace.append('unloaded')
        request = asyncio.create_task(server.speech(server.SpeechRequest(input='Проверка')))
        await asyncio.to_thread(started.wait, 2)
        request.cancel()
        unload = asyncio.create_task(self.manager.unload())
        await asyncio.sleep(.02)
        request.cancel()  # A repeated cancellation must not abandon the worker thread.
        await asyncio.sleep(.01)
        self.assertFalse(unload.done())
        finish.set()
        with self.assertRaises(asyncio.CancelledError): await request
        await unload
        self.assertEqual(trace, ['generation-finished', 'unloaded'])

    async def test_invalid_voice_name_and_missing_audio_are_rejected_before_loading(self):
        with self.assertRaises(ValueError): self.manager.voice_files('../outside')
        with self.assertRaises(FileNotFoundError): self.manager.voice_files('missing')
        self.assertIsNone(self.manager.model)

    async def test_voice_content_change_invalidates_prompt_even_with_same_size_and_timestamp(self):
        request = server.SpeechRequest(input='Проверка')
        await server.speech(request)
        source = self.voices / 'speaker.wav'
        previous = source.stat()
        content = bytearray(source.read_bytes())
        content[-1] = 1
        source.write_bytes(content)
        os.utime(source, ns=(previous.st_atime_ns, previous.st_mtime_ns))
        await server.speech(request)
        self.assertEqual(len(self.model.prompt_calls), 2)


class ModelSourceTests(unittest.TestCase):
    """A cached model must load from its local snapshot, without a Hub request."""

    def fake_hub(self, cached):
        calls = []
        def snapshot_download(name, local_files_only=False):
            calls.append((name, local_files_only))
            if local_files_only and not cached: raise FileNotFoundError('not cached')
            return f'/cache/{name}/snapshot'
        return types.SimpleNamespace(snapshot_download=snapshot_download), calls

    def test_local_directory_is_used_as_is(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(server.resolve_model_source(directory), directory)

    def test_cached_model_resolves_without_network(self):
        hub, calls = self.fake_hub(cached=True)
        with patch.dict(sys.modules, {'huggingface_hub': hub}):
            self.assertEqual(server.resolve_model_source('org/model'), '/cache/org/model/snapshot')
        self.assertEqual(calls, [('org/model', True)])

    def test_missing_model_is_downloaded_once(self):
        hub, calls = self.fake_hub(cached=False)
        with patch.dict(sys.modules, {'huggingface_hub': hub}):
            self.assertEqual(server.resolve_model_source('org/model'), '/cache/org/model/snapshot')
        self.assertEqual(calls, [('org/model', True), ('org/model', False)])

    def test_refresh_skips_the_local_only_lookup(self):
        hub, calls = self.fake_hub(cached=True)
        with patch.dict(sys.modules, {'huggingface_hub': hub}):
            server.resolve_model_source('org/model', refresh=True)
        self.assertEqual(calls, [('org/model', False)])


if __name__ == '__main__': unittest.main()
