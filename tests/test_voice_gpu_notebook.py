"""Run the standalone Jupyter preflight with no imports of CUDA or real model code."""
from contextlib import nullcontext, redirect_stdout
import io
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch


path = Path(__file__).resolve().parents[1] / "voice_lab/GPU-check.ipynb"
notebook = json.loads(path.read_text(encoding="utf-8"))
cell = next(c for c in notebook["cells"] if c["id"] == "check-gpu")
preflight = compile("".join(cell["source"]), str(path), "exec")


class NotebookTests(unittest.TestCase):
    def setUp(self):
        self.smi = SimpleNamespace(stdout="0, V100, 32768, 32185, 575.57.08\n1, A100, 40960, 30000, 575.57.08\n")
        self.device = MagicMock()
        self.device.device.side_effect = lambda _: nullcontext()
        self.device.is_available.return_value = True
        self.device.device_count.return_value = 1
        self.device.get_device_name.return_value = "V100"
        self.device.get_device_capability.return_value = (7, 0)
        # Some PyTorch builds count emulation as BF16 support.
        self.device.is_bf16_supported.return_value = True
        self.device.mem_get_info.return_value = (32185 * 2**20, 32768 * 2**20)
        self.torch = MagicMock()
        self.torch.cuda = self.device
        self.torch.__version__ = "2.8.0+cu128"
        self.torch.version.cuda = "12.8"
        self.torch.ones.return_value.__matmul__.return_value.sum.return_value.item.return_value = 512
        self.torch.isfinite.return_value.all.return_value.item.return_value = True
        self.flash = MagicMock()
        self.flash.__version__ = "2.8.3"

    def run_cell(self, *, have_smi=True):
        stream = io.StringIO()
        with patch("shutil.which", return_value="mock" if have_smi else None), \
                patch("subprocess.run", return_value=self.smi) as smi, \
                patch.dict(sys.modules, torch=self.torch, flash_attn=self.flash), redirect_stdout(stream):
            exec(preflight, {})
        smi.assert_called_once()
        self.assertEqual(smi.call_args.args[0][0], "nvidia-smi")
        return json.loads(stream.getvalue())

    def test_v100_uses_fp16_even_if_bf16_emulation_is_reported(self):
        result = self.run_cell()
        self.assertFalse(result["training_verified"])
        self.assertEqual(len(result["nvidia"]), 2)
        card, = result["cuda_devices"]
        self.assertFalse(card["native_bf16"])
        self.assertEqual(card["f5_precision"], "fp16")
        self.assertEqual(card["f5_initial_batch"], 8)
        self.assertNotIn("qwen_initial_batch", card)
        self.assertFalse(card["flash_attention_2_tested"])
        self.flash.flash_attn_func.assert_not_called()
        self.torch.ones.assert_called_once_with((8, 8), device="cuda:0", dtype=self.torch.float16)

    def test_only_visible_cuda_device_gets_a_plan_using_its_free_memory(self):
        self.device.get_device_name.return_value = "A100"
        self.device.get_device_capability.return_value = (8, 0)
        for free, f5, qwen in [(32000, 8, 4), (22528, 4, 2), (14336, 2, 1), (14335, 1, 1)]:
            with self.subTest(free=free):
                self.device.mem_get_info.return_value = (free * 2**20, 40960 * 2**20)
                card, = self.run_cell()["cuda_devices"]
                self.assertEqual(card["gpu"], "A100")
                self.assertEqual(card["f5_precision"], "bf16")
                self.assertTrue(card["flash_attention_2_ok"])
                self.assertEqual((card["f5_initial_batch"], card["qwen_initial_batch"]), (f5, qwen))

    def test_unavailable_or_failing_flash_suppresses_qwen_plan(self):
        self.device.get_device_capability.return_value = (8, 0)
        self.flash.flash_attn_func.side_effect = RuntimeError("unsupported")
        card, = self.run_cell()["cuda_devices"]
        self.assertFalse(card["flash_attention_2_ok"])
        self.assertNotIn("qwen_initial_batch", card)
        self.flash = None
        card, = self.run_cell()["cuda_devices"]
        self.assertIsNone(card["flash_attention_2_ok"])
        self.assertNotIn("qwen_initial_batch", card)
        self.assertEqual(card["f5_initial_batch"], 8)

    def test_missing_cuda_or_driver_stops_execution(self):
        with self.assertRaisesRegex(RuntimeError, "nvidia-smi"):
            self.run_cell(have_smi=False)
        self.device.is_available.return_value = False
        with self.assertRaisesRegex(RuntimeError, "CUDA"):
            self.run_cell()
        self.device.is_available.return_value = True
        self.torch.ones.side_effect = RuntimeError("incompatible architecture")
        with self.assertRaisesRegex(RuntimeError, "CUDA"):
            self.run_cell()
        self.torch = None
        with self.assertRaisesRegex(RuntimeError, "PyTorch"):
            self.run_cell()


if __name__ == "__main__":
    unittest.main()
