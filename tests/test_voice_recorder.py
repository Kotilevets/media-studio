"""Offline checks for the prompt pack and the PCM path. No microphone access."""
import base64
import csv
import io
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import unittest
import wave

from voice_lab import recorder


class RecorderTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for folder, name, rows in (("recording", "recording", 300), ("evaluation", "test", 15)):
            (self.root / folder).mkdir()
            with (self.root / folder / f"{name}.tsv").open("w", encoding="utf-8", newline="") as out:
                data = csv.writer(out, delimiter="\t")
                data.writerow(("id", "text", "spoken"))
                for i in range(1, rows + 1):
                    data.writerow((f"T{i:02d}" if rows == 15 else f"{i:03d}",
                                   "Проверка </script>", "З+амок"))
        self.page = recorder.generate(self.root).read_text(encoding="utf-8")
        self.script = self.page.split("<script>")[1].split("</script>")[0]

    def test_isolated_prompt_blocks(self):
        groups = list(recorder.blocks(self.root))
        self.assertEqual(len(groups), 12)
        self.assertEqual(groups[0][0], "pilot.wav")
        self.assertEqual(groups[0][2], groups[1][2][:3])
        self.assertEqual([x[0] for x in groups[1:11]], [f"{i:02d}.wav" for i in range(1, 11)])
        self.assertEqual([len(x[2]) for x in groups[1:11]], [30]*10)
        self.assertEqual(groups[-1][0], "control.wav")
        self.assertEqual(groups[-1][2][-1], ["T15", "З+амок"])
        self.assertEqual(self.page.count("</script>"), 1)
        self.assertNotIn("MediaRecorder", self.script)
        self.assertNotIn("fetch(", self.script)
        self.assertNotIn("https:", self.page)
        for flag in ("noiseSuppression", "autoGainControl", "echoCancellation"):
            self.assertIn(flag + ":false", self.script)

    def test_missing_prompts(self):
        (self.root / "evaluation/test.tsv").write_text("id\ttext\tspoken\n", encoding="utf-8")
        with self.assertRaises(ValueError):
            recorder.generate(self.root)

    @unittest.skipUnless(shutil.which("node"), "Node required for simulated PCM input")
    def test_file_fallback_no_echo_and_module_error(self):
        codec = self.script[self.script.index("function captureModule()"):self.script.index("function showTake(")]
        mock = """
const location={protocol:"file:"},window={AudioWorkletNode:class {}};
const assert=require("node:assert/strict");
let calls=0;
const context={
  audioWorklet:{addModule:async ()=>{calls++;throw Error("AbortError")}},
  createScriptProcessor(...args){assert.deepEqual(args,[4096,1,1]);return {}}
};
(async()=>{
  assert.equal(await loadWorklet(context),false);
  assert.equal(calls,0);
  location.protocol="https:";
  assert.equal(await loadWorklet(context),false);
  assert.equal(calls,1);
  const saved=[];
  const capture=localNode(context,chunk=>saved.push(chunk));
  const signal=Float32Array.from([-2,-.25,0,.25,2]);
  const output=signal.slice();
  capture.onaudioprocess({inputBuffer:{getChannelData:()=>signal},outputBuffer:{getChannelData:()=>output}});
  signal.fill(0);
  assert.deepEqual([...output],[0,0,0,0,0]);
  assert.equal(saved[0].peak,1);
  const buf=await toWave([saved[0].bytes],5,48000).arrayBuffer();
  console.log(Buffer.from(buf).toString('base64'));
})().catch(err=>{console.error(err);process.exitCode=1});
"""
        raw = subprocess.run(["node", "-"], input=(codec + mock).encode(),
                             capture_output=True, check=True).stdout
        with wave.open(io.BytesIO(base64.b64decode(raw)), "rb") as wav:
            self.assertEqual(wav.getparams()[:5], (1, 2, 48000, 5, "NONE"))
            self.assertEqual(struct.unpack("<5h", wav.readframes(5)), (-32768, -8192, 0, 8192, 32767))

    @unittest.skipUnless(shutil.which("node"), "Node required for simulated PCM input")
    def test_worklet_and_wave(self):
        subprocess.run(["node", "--check", "-"], input=self.script.encode(), check=True,
                       capture_output=True)
        codec = self.script[self.script.index("function captureModule()"):self.script.index("function showTake(")]
        mock = """
let Worklet;
const chunks=[];
let done=false;
class AudioWorkletProcessor {
  constructor() {this.port={postMessage(q){if(q.done)done=true;else chunks.push(q.bytes)}}}
}
function registerProcessor(_,ctor){Worklet=ctor}
captureModule();
const proc=new Worklet();
proc.process([[new Float32Array(4096)]]);
proc.process([[Float32Array.from([-2,-1,-0.5,0,0.5,1,2])]]);
proc.port.onmessage({data:"stop"});
if(!done||chunks.length!==2||proc.process([]))throw Error("flush failed");
toWave(chunks,4103,48000).arrayBuffer().then(b=>console.log(Buffer.from(b).toString('base64')));
"""
        raw = subprocess.run(["node", "-"], input=(codec + mock).encode(),
                             capture_output=True, check=True).stdout
        with wave.open(io.BytesIO(base64.b64decode(raw)), "rb") as wav:
            self.assertEqual(wav.getparams()[:5], (1, 2, 48000, 4103, "NONE"))
            wav.setpos(4096)
            self.assertEqual(struct.unpack("<7h", wav.readframes(7)),
                             (-32768, -32768, -16384, 0, 16384, 32767, 32767))
