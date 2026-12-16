"""Build the standalone PCM recorder from private local prompts."""
import json
from pathlib import Path

from .reader import ROOT, table


def blocks(root):
    prompts = table(root / "recording/recording.tsv")
    controls = table(root / "evaluation/test.tsv")
    if [r["id"] for r in prompts] != [f"{i:03d}" for i in range(1, 301)]:
        raise ValueError("Expected recording prompts 001 through 300")
    if [r["id"] for r in controls] != [f"T{i:02d}" for i in range(1, 16)]:
        raise ValueError("Expected control prompts T01 through T15")
    lines = [[r["id"], r["text"].strip()] for r in prompts]
    tests = [[r["id"], r["spoken"].strip()] for r in controls]
    if not all(text for _, text in lines + tests):
        raise ValueError("Cannot record an empty prompt")
    yield ["pilot.wav", "Проба · 3 фразы", lines[:3]]
    for n in range(10):
        group = lines[n*30:(n+1)*30]
        yield [f"{n+1:02d}.wav", f"Блок {n+1:02d} · {group[0][0]}–{group[-1][0]}", group]
    yield ["control.wav", "Контроль · 15 фраз", tests]


def generate(root=ROOT):
    data = json.dumps(list(blocks(root)), ensure_ascii=False).replace("<", "\\u003c")
    template = Path(__file__).with_name("recorder.html").read_text(encoding="utf-8")
    target = root / "recording/Запись-WAV.html"
    target.write_text(template.replace("__BLOCKS__", data), encoding="utf-8")
    return target


if __name__ == "__main__":
    print(generate())
