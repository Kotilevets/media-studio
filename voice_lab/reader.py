"""Generate a local reading copy and a single-file, keyboard-driven prompter."""
import csv
import html
import re
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "workspace" / "voice-lab"
LABELS = {"neutral": "Спокойное объяснение", "presentation": "Выступление",
          "domain": "Профессиональная лексика", "expressive": "Живая интонация"}
INTRO = """ИГОРЬ   /   ЗАПИСЬ ГОЛОСА
300 фраз   ·   10 блоков по 30 фраз

Читайте только предложения. Не произносите номер, заголовок и знак +.
Знак + стоит перед ударной гласной. Например, з+амок и зам+ок.
Произносите «ё» отчётливо. Английские вставки читайте как на своей лекции.
DLP — ди эл пи, API — эй пи ай, JSON — джейсон, CSV — си эс ви.
Docker — докер, README — ридми, Python — пайтон.

Записывайте исходный WAV PCM, 48 кГц, 24 бита или 16 бит, желательно моно.
Отключите шумоподавление, усиление голоса, автогромкость и эффекты.
Сохраняйте расстояние до микрофона. Оставьте 3 секунды тишины в начале блока.
Между предложениями выдерживайте 1,5–2 секунды. Не делайте длинных пауз внутри.
Если оговорились, помолчите 2 секунды и повторите предложение целиком.
Завершайте блок тишиной. Сохраняйте файлы 01.wav, 02.wav и так далее до 10.wav.
Контрольные фразы запишите отдельно. Не включайте их в эти десять файлов.
"""
TEST_INTRO = """КОНТРОЛЬНАЯ ЗАПИСЬ   /   ОТДЕЛЬНО ОТ ОБУЧЕНИЯ

Прочитайте пятнадцать фраз в том же помещении и с тем же микрофоном.
Оставьте 2 секунды тишины между фразами. Номера и знак + не читайте.
Сохраните исходный WAV отдельно под именем control.wav. Не кладите его в incoming.
"""
PAGE = """<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Запись голоса • Игорь</title><style>
*{box-sizing:border-box}body{margin:0;background:#101b2c;color:#f4f1e7;font:17px/1.5 system-ui,sans-serif}
main{width:min(1100px,90%);margin:5vh auto}header,footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header{justify-content:space-between;font-weight:600;letter-spacing:.04em}
#label,mark{color:#8ce4c2;background:none}progress{width:100%;height:6px;accent-color:#8ce4c2;margin:20px 0}
#current{font:500 clamp(31px,4.2vw,62px)/1.31 Georgia,serif;min-height:36vh;margin:4vh 0}
#next{color:#b6c4d2;min-height:5em;font-size:1.15rem}button,select{background:#20344c;color:inherit;border:1px solid #53677d;
padding:12px 17px;border-radius:8px;font:inherit;cursor:pointer}#advance{background:#8ce4c2;color:#0c1a29}
details{margin-top:30px;color:#b6c4d2;white-space:pre-line}summary{cursor:pointer}select{max-width:100%}#all{display:none}
@media print{body{background:white;color:black;font:13pt/1.4 serif}main{display:none}#all{display:block;white-space:pre-wrap}}
</style><main><header><span id="label"></span><select id="jump" aria-label="Блок"></select></header>
<progress id="progress"></progress><article id="current" aria-live="polite"></article>
<p id="next"></p><footer><button id="back">← Назад</button><button id="advance">Далее →</button>
<span>Пробел — дальше · ← — повторить предыдущую фразу</span></footer>
<details><summary>Как записывать</summary>__INTRO__</details></main><div id="all">__PRINT__</div>
<script>
const rows=__ROWS__;
const by=id=>document.getElementById(id);
let i=0;
try{i=Math.min(rows.length-1,Math.max(0,Number(localStorage.getItem('voice300-index'))||0))}catch{}
for (let n=0;n<rows.length;n+=30){
const o=document.createElement('option');o.value=n;o.textContent=rows[n][2];by('jump').append(o)}
function show(n){
i=Math.max(0,Math.min(rows.length-1,n));const [id,line,title]=rows[i];
by('jump').value=Math.floor(i/30)*30;
by('label').textContent=(i<300?'ОСНОВНАЯ ЗАПИСЬ':'ОТДЕЛЬНЫЙ ФАЙЛ')+'  /  '+id;
by('progress').max=i<300?300:15;by('progress').value=i<300?i+1:i-299;
const view=by('current');view.replaceChildren();
for(const p of line.split(/(\\+.)/u)){if(!p)continue;
if(p.startsWith('+')){const m=document.createElement('mark');m.textContent=p.slice(1)+'́';view.append(m)}
else view.append(p)}
by('next').textContent=i===299?'Сохраните 10.wav. Контрольные фразы нужно записать в другой файл.':
i===314?'Готово. Сохраните control.wav отдельно.':i%30===29?'Конец блока. Сохраните запись и начните новый файл.':'Далее   /   '+rows[i+1][1];
by('advance').disabled=i===314;by('back').disabled=i===0;
try{localStorage.setItem('voice300-index',String(i))}catch{}}
by('back').onclick=()=>show(i-1);by('advance').onclick=()=>show(i+1);by('jump').onchange=e=>show(Number(e.target.value));
document.onkeydown=e=>{if(e.target.tagName==='SELECT'||e.repeat)return;
if(['ArrowRight','ArrowLeft',' '].includes(e.key)){e.preventDefault();show(i+(e.key==='ArrowLeft'?-1:1))}};show(i);
</script></html>"""


def table(path):
    with path.open(encoding="utf-8-sig") as src:
        return list(csv.DictReader(src, delimiter="\t"))


def generate(root=ROOT):
    import json
    folder = root / "recording"
    lines = table(folder / "recording.tsv")
    tests = table(root / "evaluation/test.tsv")
    assert [r["id"] for r in lines] == [f"{i:03d}" for i in range(1, 301)]
    assert [r["id"] for r in tests] == [f"T{i:02d}" for i in range(1, 16)]
    assert Counter(r["category"] for r in lines) == dict(zip(LABELS, [120, 90, 60, 30]))
    assert len({r["text"] for r in lines+tests}) == 315
    joined = " ".join(r["text"] for r in lines)
    assert not re.search(r"\d|\+(?![ауоыиэяюёе])", joined)
    assert set("абвгдеёжзийклмнопрстуфхцчшщъыьэюя") <= set(joined.lower())
    words = len(re.findall(r"\b[\w-]+\b", joined.replace("+", "")))
    entries, reading = [], [INTRO]
    for i, row in enumerate(lines):
        if i % 30 == 0:
            categories = dict.fromkeys(LABELS[r["category"]] for r in lines[i:i+30])
            title = f"{i//30+1:02d}.wav   /   " + " и ".join(categories)
            reading.append("\n" + title + "\n")
        reading.append(row["id"]+"    "+row["text"])
        entries.append([row["id"], row["text"], title])
    control = [TEST_INTRO]
    for r in tests:
        control.append(r["id"]+"    "+r["spoken"])
        entries.append([r["id"], r["spoken"], "control.wav   /   Контрольные фразы"])
    for file, body in (("Игорь-300.txt", reading), ("Контроль-15.txt", control)):
        (folder/file).write_text("\n\n".join(body)+"\n", encoding="utf-8-sig")
    page = PAGE.replace("__INTRO__",html.escape(INTRO+"\n"+TEST_INTRO))
    page = page.replace("__PRINT__",html.escape("\n\n".join(reading+control)))
    (folder/"Суфлёр.html").write_text(page.replace("__ROWS__",json.dumps(entries,ensure_ascii=False).replace("<","\\u003c")),encoding="utf-8")
    print(f"300 sentences, {words} words, {words/140:.1f}–{words/105:.1f} minutes without breaks, 15 test lines")


if __name__ == "__main__":
    generate()
