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
from typing import Literal

import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
log = logging.getLogger("media-studio.tts")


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
        # The lease remains held while weights/prompts occupy VRAM, even between requests.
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
                    raise TimeoutError("GPU is reserved by another media task")
                time.sleep(0.2)

    def load(self):
        if self.model is not None:
            return
        import torch
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA unavailable: check Windows NVIDIA driver and Docker WSL2 GPU support")
        self.acquire_lease()
        try:
            from qwen_tts import Qwen3TTSModel
            name = os.getenv("QWEN_TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-Base")
            options = dict(device_map="cuda:0", dtype=torch.bfloat16,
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
    import torch
    return {
        "status": "ok", "version": "1.1.0", "model_loaded": manager.model is not None,
        "cuda_available": torch.cuda.is_available(),
        "model": os.getenv("QWEN_TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-Base"),
        "voices": sorted(p.name for p in manager.voices.glob("*") if p.suffix in {".wav", ".txt"}),
        "cached_prompts": sorted(manager.voice_prompts),
        "generation": {"max_new_tokens": int(os.getenv("TTS_MAX_NEW_TOKENS", "2048")), "attention": "sdpa", "dtype": "bfloat16"},
    }


@app.post("/v1/audio/speech")
async def speech(request: SpeechRequest):
    async with manager.lock:
        try:
            data = await blocking(manager.synthesize, request)
        except (ValueError, FileNotFoundError) as error:
            raise HTTPException(400, str(error)) from error
        except Exception as error:
            log.exception("TTS synthesis failed")
            await blocking(manager.unload_sync)
            raise HTTPException(503, "TTS failed; check service logs, CUDA and model size (0.6B is configurable)") from error
    return Response(data, media_type="audio/wav" if request.response_format == "wav" else "audio/mpeg")


@app.post("/v1/unload")
async def unload():
    await manager.unload()
    return {"status": "unloaded", "model_loaded": False, "cached_prompts": []}
