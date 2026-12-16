"""Offline Russian word timestamps. Called only inside the bridge's media lease."""
from pathlib import Path


def align(path: Path) -> list[dict]:
    from faster_whisper import WhisperModel
    import torch

    model = Path(__file__).resolve().parents[1] / "workspace/voice-lab/models/faster-whisper-large-v3"
    if not (model / "model.bin").is_file():
        raise RuntimeError("Local faster-whisper-large-v3 model is missing")
    cuda = torch.cuda.is_available()
    asr = WhisperModel(str(model), device="cuda" if cuda else "cpu",
                       compute_type="float16" if cuda else "int8", local_files_only=True)
    segments, _ = asr.transcribe(str(path), language="ru", word_timestamps=True,
                                 condition_on_previous_text=False, beam_size=3)
    return [{"text": word.word.strip(), "start_sec": word.start, "end_sec": word.end}
            for segment in segments for word in (segment.words or []) if word.word.strip()]
