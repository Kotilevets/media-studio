"""Synthetic public blind packets only. No private audio or network access."""
import base64
import csv
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import wave

from voice_lab import blind_player as player
from voice_lab import evaluation


def synthetic(path, value):
    with wave.open(str(path), "wb") as w:
        w.setparams((1, 2, 48000, 0, "NONE", ""))
        w.writeframes(bytes([value, 0]) * 400)


class BlindPlayerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root / "blind"
        self.folder.mkdir()
        self.rows = [
            ["P0001", 'Текст «А» "</script>"', "", "", "", ""],
            ["P0002", "Новая фраза", "", "", "", ""],
        ]
        for n, row in enumerate(self.rows):
            for i, arm in enumerate("AB"):
                synthetic(self.folder / f"{row[0]}-{arm}.wav", n * 2 + i + 1)
        self.tsv = self.folder / "listen.tsv"
        self.write_rows()

    def write_rows(self):
        with self.tsv.open("w", encoding="utf-8-sig", newline="") as stream:
            out = csv.writer(stream, delimiter="\t")
            out.writerow(player.FIELDS)
            out.writerows(self.rows)

    def test_only_public_prompts_and_local_media(self):
        self.rows[0][2:] = ["1", "0", "EARLIER_LISTENER", "PRIVATE_COMMENT"]
        self.write_rows()
        (self.root / "blind-key.json").write_text("PRIVATE_MAPPING", encoding="ascii")
        before = self.tsv.read_bytes()
        page = player.generate(self.folder).read_text(encoding="utf-8")
        self.assertEqual(self.tsv.read_bytes(), before)
        self.assertEqual(page.count("</script>"), 1)
        code = page.split("<script>")[1].split("</script>")[0]
        stamp = base64.b64encode(hashlib.sha256(code.encode()).digest()).decode()
        self.assertIn(f"script-src 'sha256-{stamp}'", page)
        self.assertIn("connect-src 'none'", page)
        self.assertIn("media-src file:", page)
        for word in ("blind-key", "EARLIER_LISTENER", "PRIVATE_COMMENT", "PRIVATE_MAPPING",
                     "fetch(", "https:", "http:", "innerHTML", str(self.root)):
            self.assertNotIn(word, page)
        self.assertEqual(player.generate(self.folder).read_text(encoding="utf-8"), page)

    def test_order_fields_and_missing_clip(self):
        for rows in ([], self.rows[::-1], self.rows[:1] * 2, [["P0001", "A", "yes", "", "", ""]],
                     [["P0001", " ", "", "", "", ""]], [["P0001", "A"]]):
            with self.subTest(rows=rows):
                self.rows = rows
                self.write_rows()
                with self.assertRaises(ValueError):
                    player.generate(self.folder)
        self.rows = [["P0001", "A", "", "", "", ""]]
        self.write_rows()
        (self.folder / "P0001-B.wav").unlink()
        with self.assertRaisesRegex(ValueError, "P0001-B"):
            player.generate(self.folder)

    def test_new_packet_never_reuses_saved_votes(self):
        previous = player.packet(self.folder)["id"]
        synthetic(self.folder / "P0001-A.wav", 9)
        self.assertNotEqual(player.packet(self.folder)["id"], previous)
        old = self.folder / "index.html"
        old.write_text("unrelated", encoding="ascii")
        with self.assertRaisesRegex(ValueError, "overwrite"):
            player.generate(self.folder)
        self.assertEqual(old.read_text(), "unrelated")

    @unittest.skipUnless(shutil.which("node"), "Node required to execute the offline ballot codec")
    def test_download_round_trip_and_evaluator_scoring(self):
        page = player.generate(self.folder).read_text(encoding="utf-8")
        js = page.split("<script>")[1].split("</script>")[0]
        # Parse the full script and exercise the exact TSV codec run by the browser.
        js = js.replace("const el=id=>", "if(false){const el=id=>", 1) + r"""
}
const assert=require("node:assert/strict");
const rows=blank(),who="Слушатель";
rows[0]={A:"1",B:"0",notes:'Тест\t"первый"\nстрока'};
rows[1].B="1";
const partial=encode(rows,who);
assert.deepEqual(decode(partial,who),rows);
assert.equal(nextOpen(rows,0),1);
assert.throws(()=>decode(partial,"Другой"));
assert.throws(()=>encode(rows,"  "));
assert.throws(()=>decode(partial.replace("P0002","P0001"),who));
assert.throws(()=>decode(partial.replace("Новая фраза","Изменена"),who));
assert.throws(()=>decode(partial.replace("\t1\t0\t","\t2\t0\t"),who));
rows[1].A="1";
assert.equal(nextOpen(rows,0),-1);
const result=encode(rows,who);
assert.deepEqual(decode(result,who),rows);
console.log(JSON.stringify([partial,result]));
"""
        output = subprocess.run(["node", "-"], input=js, capture_output=True, check=True, encoding="utf-8")
        partial, complete = json.loads(output.stdout)
        pack, samples, assignments = {}, {}, {}
        (self.root / "real").mkdir()
        for i, (pair, text, *_) in enumerate(self.rows, 1):
            tag = f"T{i:02}"
            synthetic(self.root / "real" / f"{tag}.wav", i + 6)
            pack[tag] = {"text": text}
            samples[tag] = {"checkpoint": "demo", "id": tag}
            assignments[pair] = dict(sample=tag, generated="B",
                                     hashes={a: evaluation.digest(self.folder / f"{pair}-{a}.wav") for a in "AB"})
        evaluation.write_json(self.root / "blind-key.json", {
            "batch": "test", "real": evaluation.real_hashes(self.root, pack), "pairs": assignments})
        self.tsv.write_text(partial, encoding="utf-8", newline="\n")
        _, _, votes = evaluation.evidence(self.root, pack, samples, "test")
        self.assertEqual(votes["demo"], {"T01": (0, 1)})
        self.tsv.write_text(complete, encoding="utf-8", newline="\n")
        _, _, votes = evaluation.evidence(self.root, pack, samples, "test")
        self.assertEqual(votes["demo"], {"T01": (0, 1), "T02": (1, 1)})
        self.assertEqual(evaluation.read_table(self.tsv, "pair")["P0001"]["notes"], 'Тест\t"первый"\nстрока')


if __name__ == "__main__":
    unittest.main()
