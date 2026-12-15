"""Startup checks without GPU access, model downloads or running containers."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('hardware', ROOT / 'scripts/hardware.py')
hardware = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hardware)


class HardwareTests(unittest.TestCase):
    def test_cpu_does_not_probe_nvidia(self):
        with patch.object(hardware, 'probe_gpu') as probe:
            self.assertEqual(hardware.select_backend('cpu', ['nvidia']), 'cpu')
            probe.assert_not_called()

    def test_auto_on_plain_linux(self):
        with patch.object(hardware.shutil, 'which', return_value=None), \
                patch.object(Path, 'exists', return_value=False), \
                patch.object(hardware, 'probe_gpu') as probe:
            self.assertEqual(hardware.select_backend('auto', ['runc']), 'cpu')
            probe.assert_not_called()

    def test_auto_accepts_other_nvidia_models(self):
        with patch.object(hardware, 'probe_gpu', return_value='NVIDIA T4, 15360 MiB'):
            self.assertEqual(hardware.select_backend('auto', ['nvidia']), 'nvidia')

    def test_broken_driver_falls_back_only_in_auto(self):
        for result in ('', 'No devices were found'):
            with patch.object(hardware, 'probe_gpu', return_value=result):
                self.assertEqual(hardware.select_backend('auto', ['nvidia']), 'cpu')
                with self.assertRaisesRegex(RuntimeError, 'STUDIO_ACCELERATOR=cpu'):
                    hardware.select_backend('nvidia', ['nvidia'])

    def test_rejects_misspelled_setting(self):
        with self.assertRaisesRegex(ValueError, 'STUDIO_ACCELERATOR'):
            hardware.select_backend('nvida', [])

    def test_check_does_not_echo_environment(self):
        config = json.dumps({'x-studio-accelerator': 'nvidia', 'secret': 'private-test-marker'})
        output = io.StringIO()
        with patch.object(hardware, 'docker', side_effect=['v2', 'linux|amd64|2|4294967296|runc', config]), \
                contextlib.redirect_stderr(output):
            self.assertEqual(hardware.detect('cpu'), {'backend': 'cpu', 'requested': 'cpu'})
        self.assertIn('Low Docker RAM', output.getvalue())
        self.assertNotIn('private-test-marker', output.getvalue())

    def test_rejects_windows_container_engine(self):
        with patch.object(hardware, 'docker', side_effect=['v2', 'windows|amd64|8|8589934592|runc']):
            with self.assertRaisesRegex(RuntimeError, 'Linux x86-64'):
                hardware.detect()


@unittest.skipUnless(shutil.which('docker'), 'Docker Compose CLI required')
class ComposeTests(unittest.TestCase):
    def config(self, gpu=False):
        files = hardware.BASE + (hardware.GPU if gpu else [])
        env = dict(os.environ, STUDIO_CPUS='2', TTS_CPUS='1', TTS_MEMORY='6g',
                   STUDIO_GPU_TTS_DEVICE='auto', QWEN_TTS_MODEL='auto')
        output = subprocess.check_output(['docker', *files, '--env-file', '.env.example',
                                          'config', '--format', 'json'], cwd=ROOT, env=env)
        return json.loads(output)['services']

    def test_base_requires_no_gpu_or_cuda_image(self):
        services = self.config()
        for service in services.values():
            self.assertNotIn('deploy', service)
            self.assertNotIn('NVIDIA_DRIVER_CAPABILITIES', service['environment'])
        self.assertEqual(services['tts']['build']['dockerfile'], 'tts/Dockerfile.cpu')
        self.assertEqual(services['tts']['environment']['TTS_DEVICE'], 'cpu')
        self.assertEqual(int(services['tts']['mem_limit']), 6 * 2**30)
        self.assertEqual(float(services['studio']['cpus']), 2)

    def test_gpu_keeps_isolation_and_overrides_both_devices(self):
        cpu, gpu = self.config(), self.config(True)
        for name in ('tts', 'studio'):
            devices = gpu[name]['deploy']['resources']['reservations']['devices']
            self.assertEqual([d['driver'] for d in devices], ['nvidia'])
            self.assertEqual(cpu[name]['volumes'], gpu[name]['volumes'])
            self.assertTrue(all(p['host_ip'] == '127.0.0.1' for p in gpu[name]['ports']))
        self.assertEqual(gpu['studio']['environment']['V2_NO_CLOUD'], '1')
        self.assertEqual(gpu['tts']['build']['dockerfile'], 'tts/Dockerfile.tts')
        self.assertNotEqual(cpu['tts']['image'], gpu['tts']['image'])
        self.assertEqual(gpu['tts']['environment']['TTS_DEVICE'], 'auto')
