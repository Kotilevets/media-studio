# Training Igor’s presentation voice

Run from the repository root on the separate Linux training machine. Keep
recordings, exports, checkpoints and logs out of Git. The laptop runs inference.
Use one idle GPU per job. Run Qwen in parallel only on hardware supporting
native BF16 and FlashAttention 2. Otherwise wait for the F5 listening test
before committing resources to the secondary track.

## JupyterHub on Tesla V100

The server checked on 15 December 2026 exposed two Tesla V100-SXM2-32GB
devices (Volta, SM 7.0) and 64 GiB of RAM to a Python 3.11 kernel. Run
[the GPU check](GPU-check.ipynb) again after any server or kernel change.
Use FP16 for F5 on this host. The pinned [PyTorch 2.8 build supports
Volta](https://dev-discuss.pytorch.org/t/cuda-toolkit-version-and-architecture-support-update-maxwell-and-pascal-architecture-support-removed-in-cuda-12-8-and-12-9-builds/3128).
Keep the final laptop inference in BF16. The official Qwen trainer requires
a different GPU generation even if the second V100 is idle.

In the JupyterLab terminal, activate the dedicated environment before using
the commands below. This leaves the default notebook kernel unchanged.

```bash
cd ~/media-studio-voice-f5
source .venv/bin/activate
python -m pip check
```

The fresh-install instructions below are for preparing another machine.
Only move approved data to a destination authorized to hold private voice
recordings. Keep the originals and evaluation set in the local archive.

## Prepare the training host

Use Python 3.11, FFmpeg with shared libraries, an NVIDIA driver and CUDA
PyTorch. Copy the complete finalized dataset into
`workspace/voice-lab/datasets/v001/` over a private connection. Keep its
manifest and original paths intact. The trainer resolves each approved clip
within this copy. The recording archive stays separate.

Allow about 60 GiB free for a default F5 run plus dependencies and caches.
Five Qwen epochs need roughly another 20 GiB for saved models alone. Longer
runs and more frequent saves need more space. These are planning estimates.

The following example assumes a driver compatible with CUDA 12.8. Adapt the
[PyTorch installation](https://pytorch.org/get-started/previous-versions/)
to the host. Keep Torch and torchaudio matched and observe the
[TorchCodec compatibility table](https://github.com/meta-pytorch/torchcodec#installing-torchcodec).
Use separate environments for the training tracks.

```bash
nvidia-smi
python3.11 -m venv ~/venvs/igor-f5
source ~/venvs/igor-f5/bin/activate
python -m pip install --upgrade "pip>=25,<27"
python -m pip install torch==2.8.0 torchaudio==2.8.0 --only-binary=:all: --index-url https://pypi.org/simple
python -m pip install -r voice_lab/training-requirements-f5.txt -r voice_lab/dataset-requirements.txt
python -m pip check
```

These [PyPI wheels](https://pypi.org/project/torch/2.8.0/) target Linux
x86_64 with CUDA 12.8. With the pinned F5 checkpoint and vocabulary already
in `workspace/voice-lab/cache/huggingface`, run
`python -m voice_lab.f5_smoke` to test the detected batch. The check loads
the upstream trainer, evaluates a synthetic batch at the 15-second length
limit and computes gradients. It reserves space for two FP32 AdamW moments
without stepping the optimizer or writing any weights. Reported peak memory
is the PyTorch allocator peak. Actual training must still be monitored.
For a smaller test pass an explicit value such as `--batch 4`.

If NVIDIA or a functioning CUDA kernel is unavailable, stop and ask the
owner which CUDA host to use. The CLI respects `CUDA_VISIBLE_DEVICES`
indices or full GPU UUIDs and selects the visible GPU with most free VRAM.
Use one visible UUID per process for parallel jobs. Check free memory again
before execution. The CLI recomputes the plan each time.

## Primary track

```bash
DATA=workspace/voice-lab/datasets/v001
python -m voice_lab.training f5 --dataset "$DATA" --run-id igor-f5-v1
python -m voice_lab.training f5 --dataset "$DATA" --run-id igor-f5-v1 --execute
```

The first invocation checks the GPU and data, prints the schedule and exits.
Only `--execute` retrieves model files and trains. Each run ID must be new.
The [model card](https://huggingface.co/Misha24-10/F5-TTS_RUSSIAN)
lists **CC BY-NC 4.0**. Review permitted uses before commercial deployment.
The card’s model list stops at v2. The newer
[v4 winter file tree](https://huggingface.co/Misha24-10/F5-TTS_RUSSIAN/tree/ea166adeae4c80ec5ee423a671e2bdb83906cf84/F5TTS_v1_Base_v4_winter)
contains `model_212000.safetensors`. The corresponding
[vocabulary](https://huggingface.co/Misha24-10/F5-TTS_RUSSIAN/blob/ea166adeae4c80ec5ee423a671e2bdb83906cf84/F5TTS_v1_Base/vocab.txt)
contains 2,545 entries including `+`, `ё` and `Ё`. Both files are pinned
by revision and SHA-256. Before training, the launcher checks the text
embedding shape and 22 transformer blocks. The trainer checks the full state
dict on load. A mismatch stops the run.

The [1.2.0 training guide](https://github.com/SWivid/F5-TTS/blob/e37d1844d5f9d0aa3e8f83bdea4ca84728afe3ac/src/f5_tts/train/README.md)
requires an absolute-path CSV with `audio_file|text`. The launcher verifies
the installed guide and training script hashes against the [PyPI wheel](https://pypi.org/project/f5-tts/1.2.0/).
It invokes [prepare_csv_wavs.py](https://github.com/SWivid/F5-TTS/blob/e37d1844d5f9d0aa3e8f83bdea4ca84728afe3ac/src/f5_tts/train/datasets/prepare_csv_wavs.py)
in a private copy of that package. This isolates its package-relative
`data/` and `ckpts/` paths. The script’s `--pretrain` switch creates a
new vocabulary, so the launcher omits it and supplies the Russian file.
It checks every prepared row for missing clips, unknown tokens and lost
stress marks. The [fine-tuning CLI](https://github.com/SWivid/F5-TTS/blob/e37d1844d5f9d0aa3e8f83bdea4ca84728afe3ac/src/f5_tts/train/finetune_cli.py)
receives `--finetune --pretrain <checkpoint> --exp_name F5TTS_v1_Base`
and `--tokenizer custom --tokenizer_path <vocab.txt>`.

Defaults are 30 epochs at 1e-5 with a save every 5 epochs. Use
`--epochs 20` to `--epochs 50` and `--save-every 5` to `--save-every 10`.

For a learning-rate comparison, use a fresh run ID per arm and set
`--f5-lr` to a finite positive value. The default is `1e-5`. For example,
hold `--epochs 20 --save-every 10 --batch 8` constant on a suitable GPU
and compare `--f5-lr 7e-6` with `--f5-lr 1.25e-5`. The chosen value is in
`manifest.json` under `plan.lr`. Confirm that the training split, base
checkpoint, and tokenizer hashes match across runs. Keep synthesis settings
identical when comparing checkpoints.
With one GPU and accumulation 1, each epoch has
`ceil(training clips / sample batch)` updates. Warmup is 5% of updates
rounded to the nearest integer and bounded to 1–500.

## Secondary track

The [official SFT implementation](https://github.com/QwenLM/Qwen3-TTS/blob/022e286b98fbec7e1e916cb940cdf532cd9f488e/finetuning/sft_12hz.py)
requires bf16 and FlashAttention 2. Check [GPU, CUDA toolkit and compiler
support](https://github.com/Dao-AILab/flash-attention#installation-and-features)
before starting. Install SoX and libsndfile as system packages.

```bash
python3.11 -m venv ~/venvs/igor-qwen
source ~/venvs/igor-qwen/bin/activate
python -m pip install torch==2.8.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu128
python -m pip install -r voice_lab/training-requirements-qwen.txt
MAX_JOBS=4 python -m pip install flash-attn==2.8.3.post2 --no-build-isolation
python -m pip check
DATA=workspace/voice-lab/datasets/v001
python -m voice_lab.training qwen --dataset "$DATA" --run-id igor-qwen-v1
python -m voice_lab.training qwen --dataset "$DATA" --run-id igor-qwen-v1 --execute
```

The launcher fetches the [official fine-tuning files](https://github.com/QwenLM/Qwen3-TTS/tree/022e286b98fbec7e1e916cb940cdf532cd9f488e/finetuning)
at a fixed commit and verifies each hash before execution. It resolves
`Qwen/Qwen3-TTS-Tokenizer-12Hz` and `Qwen/Qwen3-TTS-12Hz-1.7B-Base` to
local snapshots. The save routine copies the base directory and opens
`config.json` on disk, so a remote model ID alone would fail during saving.
The preparation script fixes tokenization batches at 32 internally. The launcher
sets its in-process `BATCH_INFER_NUM` to twice the SFT batch, capped at 8.
Both steps see training rows only. Every row uses the same fixed reference.

SFT defaults to 5 epochs, learning rate 2e-5 and speaker `igor`. Use
`--epochs` between 3 and 10. The trainer saves a custom-voice model after
every epoch. Directory numbering starts at zero.

## GPU sizing and results

| Free VRAM reported by NVIDIA | F5 samples | Qwen samples |
|---|---:|---:|
| At least 32,000 MiB | 8 | 4 |
| At least 22,528 MiB | 4 | 2 |
| At least 14,336 MiB | 2 | 1 |
| Less | 1 | 1 |

These are starting points. Sequence length, optimizer state and memory
fragmentation affect the peak. Even batch 1 may exceed available VRAM,
especially for full 1.7B SFT on a 16 GB card. For an out-of-memory error,
try a smaller `--batch` with a new run ID or use a larger GPU. Ask the owner
before switching models or reducing the corpus.

Each `workspace/voice-lab/runs/<run-id>/manifest.json` records the selected
GPU, configuration, model revisions and split fingerprint. A run marked
`started` is incomplete. After `trained`, evaluate every candidate.

* F5 exports `models/epoch-005.safetensors` and subsequent EMA candidates.
  Pair them with the run’s `vocab.txt`. Full training states stay in
  `ckpts/igor/`. Copy the compact candidates to the laptop for evaluation.
* Qwen exports `models/checkpoint-epoch-0/` and subsequent full directories.
  Use the entire selected directory with `generate_custom_voice` and speaker
  `igor`.

Keep the fixed reference and validation clips with the dataset. Copy the
run manifest with the candidates. It binds reference audio and transcript
hashes to the run. Follow [laptop inference](INFERENCE.md) for the held-out
samples and blind comparison before choosing a model.
