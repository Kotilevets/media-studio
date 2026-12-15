"""Single-worker, lazy Qwen3-TTS service. No model is loaded during startup."""
from __future__ import annotations

import asyncio
import contextlib
import gc
import hashlib
import io
import logging
import os
from pathlib import Path
import re
import subprocess
import time
import wave
from contextlib import asynccontextmanager
from dataclasses import dataclass
from functools import cached_property
from typing import Literal

import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
log = logging.getLogger("media-studio.tts")


class ConfigurationError(RuntimeError):
    """A requested speech device cannot be used with this image or host."""


@dataclass(frozen=True)
class SpeechRuntime:
    device: str
    dtype: str
    model: str
    cuda_available: bool


def resolve_runtime() -> SpeechRuntime:
    """Choose one backend for the service without loading or downloading a model."""
    import torch
    requested = os.getenv("TTS_DEVICE", "auto").strip().lower() or "auto"
    if requested not in ("auto", "cpu", "cuda"):
        raise ConfigurationError("TTS_DEVICE must be auto, cpu or cuda")
    available = torch.cuda.is_available()
    device, dtype, size = "cpu", "float32", "0.6B"
    if requested != "cpu":
        try:
            if not available:
                raise ConfigurationError("CUDA is unavailable in this container")
            gpu = torch.cuda.get_device_properties(0)
            # The small model still needs space for working tensors. An
            # explicit CUDA request lets the operator try a tighter budget.
            if requested == "auto" and gpu.total_memory < 3584 * 1024**2:
                raise ConfigurationError("Less than 3.5 GiB VRAM for local speech")
            # A working NVIDIA driver can still expose a newer GPU than the
            # pinned PyTorch kernels support. CUDA binaries work within the
            # same compute major version on equal or higher minor revisions.
            archs = torch.cuda.get_arch_list()
            if not any(f"sm_{gpu.major}{minor}" in archs for minor in range(gpu.minor + 1)):
                raise ConfigurationError(f"PyTorch has no kernels for CUDA device sm_{gpu.major}{gpu.minor}")
            device = "cuda"
            dtype = "bfloat16" if gpu.major >= 8 else "float16"
            if gpu.total_memory >= 7680 * 1024**2:
                size = "1.7B"
        except (RuntimeError, AssertionError) as error:
            if requested == "cuda":
                raise ConfigurationError(f"TTS_DEVICE=cuda failed: {error}. Use the CPU profile or check GPU support.") from error
            log.info("Using CPU speech synthesis: %s", error)
    model = os.getenv("QWEN_TTS_MODEL", "").strip()
    if not model or model.lower() == "auto":
        model = f"Qwen/Qwen3-TTS-12Hz-{size}-Base"
    return SpeechRuntime(device, dtype, model, available)


async def blocking(function, *args):
    """Keep the lock until a worker finishes, including client cancellation."""
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        raise


def resolve_model_source(name: str, refresh: bool = False) -> str:
    """Return a local snapshot directory for the configured model.

    transformers 4.57.3 (pinned by qwen-tts 0.1.1) asks the Hub API about a
    repository id every time a tokenizer is loaded, so even a fully cached
    model needed the network and failed offline. A local directory skips that
    request: after the first download a load makes no outbound connection.
    """
    if os.path.isdir(name):
        return name
    try:
        from huggingface_hub import snapshot_download
    except ImportError:
        return name
    if not refresh:
        try:
            return snapshot_download(name, local_files_only=True)
        except Exception:
            log.info("Model %s is not cached yet; downloading it", name)
    return snapshot_download(name)


class SpeechRequest(BaseModel):
    input: str = Field(min_length=1, max_length=2000)
    voice: str = Field(default="speaker", pattern=r"^[A-Za-z0-9_-]{1,64}$")
    language: str = Field(default="Russian", min_length=1, max_length=30)
    response_format: Literal["wav", "mp3"] = "wav"
    model: str | None = None


class ModelManager:
    def __init__(self, voices: Path | None = None):
        self.voices = (voices or Path(os.getenv("VOICES_DIR", "/voices"))).resolve()
        self.model = None
        self.voice_prompts: dict = {}
        self.lock = asyncio.Lock()
        self.last_used = time.monotonic()
        self.idle_seconds = int(os.getenv("MODEL_IDLE_UNLOAD_SEC", "180"))
        self.lease = None

    @cached_property
    def runtime(self):
        return resolve_runtime()

    def voice_files(self, name: str):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):
            raise ValueError("Invalid voice name")
        audio = (self.voices / f"{name}.wav").resolve()
        transcript = (self.voices / f"{name}.txt").resolve()
        if not audio.is_relative_to(self.voices) or not transcript.is_relative_to(self.voices):
            raise ValueError("Voice symlink leaves /voices")
        if not audio.is_file():
            raise FileNotFoundError(f"Missing voice reference: {name}.wav")
        text = transcript.read_text(encoding="utf-8-sig").strip() if transcript.is_file() else ""
        fingerprint = (hashlib.sha256(audio.read_bytes()).hexdigest(), text)
        return audio, text, fingerprint

    def acquire_lease(self):
        # Keep the lease on both CPU and CUDA while weights/prompts are resident.
        import fcntl
        lease_path = Path(os.getenv("GPU_LOCK_FILE", "/gpu-lock/heavy.lock"))
        lease_path.parent.mkdir(parents=True, exist_ok=True)
        handle = lease_path.open("a+")
        deadline = time.monotonic() + int(os.getenv("GPU_WAIT_SEC", "300"))
        while True:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.lease = handle
                return
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    handle.close()
                    raise TimeoutError("Another media task holds the shared resource lock")
                time.sleep(0.2)

    def load(self):
        if self.model is not None:
            return
        import torch
        runtime = self.runtime
        self.acquire_lease()
        try:
            from qwen_tts import Qwen3TTSModel
            name = runtime.model
            options = dict(device_map="cuda:0" if runtime.device == "cuda" else "cpu",
                           dtype=getattr(torch, runtime.dtype),
                           attn_implementation="sdpa", low_cpu_mem_usage=True)
            try:
                self.model = Qwen3TTSModel.from_pretrained(resolve_model_source(name), **options)
            except OSError:
                # A missing or truncated cached file: complete the snapshot once.
                if os.path.isdir(name):
                    raise
                log.warning("Cached snapshot of %s is incomplete; refreshing it from the Hub", name)
                self.model = Qwen3TTSModel.from_pretrained(resolve_model_source(name, refresh=True), **options)
        except BaseException:
            self.unload_sync()
            raise

    def synthesize(self, request: SpeechRequest) -> bytes:
        audio, text, fingerprint = self.voice_files(request.voice)
        self.load()
        cached = self.voice_prompts.get(request.voice)
        if cached is None or cached[0] != fingerprint:
            prompt = self.model.create_voice_clone_prompt(
                ref_audio=str(audio), ref_text=text or None,
                x_vector_only_mode=not bool(text),
            )
            self.voice_prompts[request.voice] = (fingerprint, prompt)
        prompt = self.voice_prompts[request.voice][1]
        wavs, sample_rate = self.model.generate_voice_clone(
            text=request.input, language=request.language, voice_clone_prompt=prompt,
            max_new_tokens=int(os.getenv("TTS_MAX_NEW_TOKENS", "2048")),
        )
        samples = np.asarray(wavs[0], dtype=np.float32).reshape(-1)
        if not samples.size or not np.isfinite(samples).all():
            raise RuntimeError("Model returned empty or non-finite audio")
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(int(sample_rate))
            output.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
        result = buffer.getvalue()
        if request.response_format == "mp3":
            converted = subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", "pipe:0",
                 "-f", "mp3", "-codec:a", "libmp3lame", "-b:a", "128k", "pipe:1"],
                input=result, capture_output=True, timeout=60, check=True,
            )
            result = converted.stdout
        self.last_used = time.monotonic()
        return result

    def unload_sync(self):
        self.voice_prompts.clear()
        self.model = None
        gc.collect()
        try:
            import torch
            if torch.cuda.is_available() and torch.cuda.is_initialized():
                torch.cuda.empty_cache()
                torch.cuda.ipc_collect()
        finally:
            if self.lease is not None:
                self.lease.close()  # Closing the fd releases flock across containers.
                self.lease = None

    async def unload(self):
        async with self.lock:
            await blocking(self.unload_sync)

    async def watchdog(self):
        while True:
            await asyncio.sleep(30)
            async with self.lock:
                if self.model is not None and time.monotonic() - self.last_used >= self.idle_seconds:
                    await blocking(self.unload_sync)


manager = ModelManager()


@asynccontextmanager
async def lifespan(_app):
    watchdog = asyncio.create_task(manager.watchdog())
    try:
        yield
    finally:
        watchdog.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await watchdog
        await manager.unload()


app = FastAPI(title="media-studio TTS", lifespan=lifespan)


@app.get("/health")
async def health():
    try:
        runtime = manager.runtime
    except ConfigurationError as error:
        raise HTTPException(503, str(error)) from error
    return {
        "status": "ok", "version": "2.0.0", "model_loaded": manager.model is not None,
        "cuda_available": runtime.cuda_available, "device": runtime.device,
        "model": runtime.model,
        "voices": sorted(p.name for p in manager.voices.glob("*") if p.suffix in {".wav", ".txt"}),
        "cached_prompts": sorted(manager.voice_prompts),
        "generation": {"max_new_tokens": int(os.getenv("TTS_MAX_NEW_TOKENS", "2048")),
                       "attention": "sdpa", "device": runtime.device, "dtype": runtime.dtype},
    }


@app.post("/v1/audio/speech")
async def speech(request: SpeechRequest):
    async with manager.lock:
        try:
            data = await blocking(manager.synthesize, request)
        except (ValueError, FileNotFoundError) as error:
            raise HTTPException(400, str(error)) from error
        except ConfigurationError as error:
            raise HTTPException(503, str(error)) from error
        except Exception as error:
            log.exception("TTS synthesis failed")
            await blocking(manager.unload_sync)
            raise HTTPException(503, "TTS failed. Check service logs, available memory and QWEN_TTS_MODEL.") from error
    return Response(data, media_type="audio/wav" if request.response_format == "wav" else "audio/mpeg")


@app.post("/v1/unload")
async def unload():
    await manager.unload()
    return {"status": "unloaded", "model_loaded": False, "cached_prompts": []}
