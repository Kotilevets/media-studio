"""Test the F5 trainer on a synthetic 15-second batch without changing weights."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import tempfile

from . import training as t


def check(batch=None):
    if batch is not None and batch < 1:
        raise ValueError("Batch must be positive")
    card = t.gpu_check("f5")
    size = batch or t.schedule("f5", card["free_mib"], 285)["batch"]
    os.environ.update(ACCELERATE_MIXED_PRECISION=card["precision"], WANDB_MODE="disabled",
                      HF_HOME=str(t.LAB / "cache/huggingface"), HF_HUB_OFFLINE="1",
                      HF_HUB_DISABLE_TELEMETRY="1", DO_NOT_TRACK="1")
    from huggingface_hub import hf_hub_download
    from f5_tts.model import CFM, DiT, Trainer
    from f5_tts.model.utils import get_tokenizer
    import torch

    if t.distribution("f5-tts").version != "1.2.0":
        raise ValueError("Expected f5-tts==1.2.0")
    t.verify_files(Path(t.distribution("f5-tts").locate_file("f5_tts")), t.F5_SOURCE)
    paths = {}
    for name, digest in t.F5_HASHES.items():
        path = Path(hf_hub_download(t.F5_REPO, name, revision=t.F5_REV, local_files_only=True))
        if t.sha(path) != digest:
            raise ValueError("Public model hash mismatch")
        paths[name] = path
    ckpt, vocab_file = paths[t.F5_WEIGHTS], paths[t.F5_VOCAB]
    t.check_f5(ckpt, vocab_file)
    vocab, count = get_tokenizer(str(vocab_file), "custom")
    # Match the exact pinned finetune_cli.py F5TTS_v1_Base configuration.
    torch.manual_seed(17)
    model = CFM(transformer=DiT(dim=1024, depth=22, heads=16, ff_mult=2, text_dim=512,
                                conv_layers=4, text_num_embeds=count, mel_dim=100),
                mel_spec_kwargs=dict(n_fft=1024, hop_length=256, win_length=1024,
                                     n_mel_channels=100, target_sample_rate=24000, mel_spec_type="vocos"),
                vocab_char_map=vocab)
    with tempfile.TemporaryDirectory(dir=t.LAB) as scratch:
        (Path(scratch) / "pretrained_model.safetensors").symlink_to(ckpt.resolve())
        trainer = Trainer(model, epochs=30, learning_rate=1e-5, checkpoint_path=scratch,
                          batch_size_per_gpu=size, logger=None, log_samples=False)
        if trainer.load_checkpoint() != 0:
            raise ValueError("Expected initial weights without optimizer state")
        precision = trainer.accelerator.mixed_precision
        if precision != card["precision"]:
            raise ValueError("Accelerate did not select the expected compute precision")
        device = trainer.accelerator.device
        # Reserve the two FP32 AdamW moments without performing an optimizer update.
        params = sum(p.numel() for p in trainer.model.parameters() if p.requires_grad)
        moments = torch.empty(2 * params, device=device, dtype=torch.float32)
        frames = 1 + (15 * 24000) // 256
        with torch.enable_grad():
            spectrogram = torch.randn((size, frames, 100), device=device)
            tokens = torch.randint(0, count, (size, 185), device=device)
            loss, _, _ = trainer.model(spectrogram, text=tokens)
            if not torch.isfinite(loss).item():
                raise RuntimeError("Non-finite synthetic loss")
            loss.backward()
            grads = [p.grad for p in trainer.model.parameters() if p.grad is not None]
            norm = torch.linalg.vector_norm(torch.stack([torch.linalg.vector_norm(g) for g in grads]))
            if not torch.isfinite(norm).item() or norm.item() == 0:
                raise RuntimeError("Invalid synthetic gradients")
        torch.cuda.synchronize()
        return dict(gpu=card["name"], gpu_index=card["index"], precision=precision,
                    arch=torch.cuda.get_device_capability(), batch=size, frames=frames,
                    free_at_start_mib=card["free_mib"], reserved_peak_mib=round(torch.cuda.max_memory_reserved()/2**20),
                    adamw_allowance_mib=round(moments.nbytes/2**20), finite_gradients=True,
                    trainable_parameters=params, optimizer_updates=0)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batch", type=int)
    print(json.dumps(check(parser.parse_args().batch)))
