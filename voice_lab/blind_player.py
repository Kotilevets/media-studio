"""Build the offline player from the public blind packet only.

Run python -m voice_lab.blind_player workspace/voice-lab/evaluation/blind
after evaluation prepare. Open blind/index.html locally. Once reviewed, place
the downloaded listen.tsv back in the same packet before evaluation report.
"""
from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import json
from pathlib import Path
import wave

FIELDS = ("pair", "text", "A", "B", "heard_by", "notes")
SIGNATURE = "<!doctype html>\n<!-- Media Studio blind listening page -->"


def packet(folder: Path):
    """Preserve the randomized order. Never embed someone else's answers."""
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError("Choose the blind packet directory")
    ballot = folder / "listen.tsv"
    if ballot.is_symlink() or not ballot.is_file():
        raise ValueError("Expected listen.tsv in the packet")
    pairs = []
    stamp = hashlib.sha256()
    with ballot.open(newline="", encoding="utf-8-sig") as stream:
        table = csv.DictReader(stream, delimiter="\t", strict=True)
        if table.fieldnames != list(FIELDS):
            raise ValueError("Unexpected listen.tsv columns")
        for index, row in enumerate(table, 1):
            pair = f"P{index:04d}"
            if (None in row or None in row.values() or row["pair"] != pair
                    or not row["text"].strip() or any(row[a] not in ("", "0", "1") for a in "AB")):
                raise ValueError(f"Invalid prompt order or fields at {pair}")
            pairs.append([pair, row["text"]])
            for arm in "AB":
                wav = folder / f"{pair}-{arm}.wav"
                if wav.is_symlink() or not wav.is_file():
                    raise ValueError(f"Missing local clip {wav.name}")
                with wave.open(str(wav), "rb") as reader:
                    if (reader.getnchannels(), reader.getframerate(), reader.getsampwidth()) != (1, 48000, 2):
                        raise ValueError(f"Unexpected clip format for {wav.name}")
                    frames = reader.getnframes()
                    if not frames or len(reader.readframes(frames)) != 2 * frames:
                        raise ValueError(f"Truncated or empty clip {wav.name}")
                with wav.open("rb") as data:
                    stamp.update(hashlib.file_digest(data, "sha256").digest())
    if not pairs:
        raise ValueError("Empty listen.tsv")
    stamp.update(json.dumps(pairs).encode())
    return {"id": stamp.hexdigest(), "pairs": pairs, "fields": FIELDS}


def generate(folder: Path) -> Path:
    folder = Path(folder)
    info = json.dumps(packet(folder), ensure_ascii=False).replace("<", "\\u003c")
    script = SCRIPT.replace("__PACKET__", info)
    policy = "sha256-" + base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
    page = SIGNATURE + HTML.replace("__HASH__", policy).replace("__SCRIPT__", script)
    target = folder / "index.html"
    if target.is_symlink() or (target.exists() and not target.read_text(encoding="utf-8").startswith(SIGNATURE)):
        raise ValueError("Refusing to overwrite an unrelated index.html")
    target.write_text(page, encoding="utf-8", newline="\n")
    return target


HTML = r'''
<html lang="ru"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src '__HASH__'; style-src 'unsafe-inline'; media-src file:; base-uri 'none'; form-action 'none'; connect-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Голос Игоря · Слепое прослушивание</title>
<style>
*{box-sizing:border-box}
:root{color-scheme:dark;--muted:#a9bdd1;--sky:#7cd8ff;--mint:#92ebd3;--line:#354961}
body{margin:0;color:#f2f6fc;background:#0d1625;font:16px/1.5 Inter,"DejaVu Sans",sans-serif}
main{width:min(980px,94%);margin:0 auto 34px}
header,.row,nav{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}
header{padding:18px 0;border-bottom:1px solid var(--line);margin-bottom:20px}
header strong{display:flex;gap:10px;align-items:center}header svg{color:var(--mint)}
small,p,header span,.hint{color:var(--muted)}
h1{font-size:clamp(24px,4vw,36px);line-height:1.2;margin:16px 0 12px}
h2{font-size:18px;margin:0}p{margin:8px 0 15px}
button,input,textarea,select{font:inherit;color:inherit;padding:9px 14px;border:1px solid var(--line);border-radius:9px;background:#1a2c42}
button,select{cursor:pointer}button:disabled{opacity:.42;cursor:default}
button:not(:disabled):hover,select:hover{border-color:var(--sky)}
:focus-visible{outline:3px solid var(--sky);outline-offset:3px}
.primary{font-weight:bold;background:var(--mint);color:#08241e;border-color:transparent}
#intro{max-width:660px;margin:8vh auto}
#intro input{width:min(100%,360px)}
#intro label{display:block;color:var(--sky);margin:26px 0 7px}
#intro .row{justify-content:flex-start}
#intro small{display:block;margin-top:14px}
#progress{width:100%;height:8px;display:block;margin:10px 0 16px;accent-color:var(--mint)}
#prompt{font:clamp(21px,3.2vw,30px)/1.35 Georgia,serif;overflow-wrap:anywhere;margin:16px 0 20px}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.card{background:#15263a;border:1px solid var(--line);border-radius:16px;padding:clamp(12px,2.4vw,22px)}
.card h2{color:var(--sky);display:flex;align-items:center;gap:12px}
.card b{border-radius:10px;background:#21405c;padding:4px 11px;font-size:21px}
audio{width:100%;display:block;height:42px;margin:16px 0}
fieldset{border:none;margin:0;padding:0;display:flex;gap:10px;flex-wrap:wrap;min-width:0}
legend{font-weight:600;margin-bottom:9px}
.choice{cursor:pointer;flex:1;background:#20364f;border-radius:10px;padding:9px 10px;text-align:center;border:1px solid transparent}
.choice:has(:checked){background:#153f42;color:var(--mint);border-color:var(--mint)}
input[type=radio]{accent-color:var(--mint);margin:0 6px 0 0}
.clear{background:none;border:none;color:var(--muted);font-size:14px;padding:5px}
#notes{display:block;width:100%;background:#121f32;resize:vertical;min-height:50px;margin-top:5px}
.note{display:block;margin-top:16px;color:var(--muted);font-size:14px}
nav{margin:18px 0}
footer{padding-top:16px;border-top:1px solid var(--line)}
#storage,#notice,#who{overflow-wrap:anywhere}
#notice,.error{color:#ffd58c;margin-top:10px}
#who{color:var(--mint)}
#restore{max-width:100%;padding:7px;margin:8px 0;font-size:14px}
summary{cursor:pointer;color:var(--sky);margin-top:12px}
[hidden]{display:none!important}
@media(max-width:650px){.grid{grid-template-columns:1fr}header{gap:4px}nav button{flex:auto}
body{font-size:15px}#intro{margin:3vh 0}.card audio{margin:10px 0}#prompt{margin:10px 0}}
</style></head>
<body><main>
<header><strong><svg width="35" height="28" viewBox="0 0 35 28" aria-hidden="true"><path d="M2 12v4M8 7v14M14 2v24M20 6v16M26 10v8M32 12v4" stroke="currentColor" fill="none" stroke-width="3.5" stroke-linecap="round"/></svg>Media Studio</strong><span>Слепое прослушивание</span></header>
<section id="intro">
<h1>Узнаёте голос Игоря?</h1>
<p>В каждой паре одна фраза звучит дважды. Прослушайте обе записи и оцените каждую отдельно. Можно ответить «Да» или «Нет» для обеих записей. Если сомневаетесь, оставьте ответ пустым и вернитесь к нему позже.</p>
<label for="name">Ваше имя или псевдоним</label>
<div class="row"><input id="name" maxlength="80" autocomplete="off" placeholder="Имя слушателя" required><button class="primary" id="start">Начать или продолжить</button></div>
<small>Для продолжения в этом браузере введите то же имя. Ответы сохраняются на устройстве. После прослушивания скачайте файл с оценками.</small>
</section>
<section id="desk" hidden>
<div class="row"><span id="who"></span><button id="leave">Сменить слушателя</button></div>
<div class="row"><label for="jump">Пара <select id="jump"></select></label><span id="count" aria-live="polite"></span></div>
<progress id="progress" value="0" aria-label="Полностью оценены"></progress>
<div id="prompt" aria-live="polite"></div>
<div id="cards" class="grid"></div>
<template id="card">
<section class="card">
<h2><b></b> <span>Запись</span></h2>
<audio controls controlslist="nodownload" preload="metadata"></audio>
<div class="error" role="alert"></div>
<fieldset><legend>Похож на голос Игоря?</legend>
<label class="choice"><input type="radio" value="1">Да</label>
<label class="choice"><input type="radio" value="0">Нет</label>
<button class="clear" type="button">Снять</button></fieldset>
</section>
</template>
<label class="note">Заметка к паре · по желанию<textarea rows="1" id="notes" placeholder="Что вы услышали?"></textarea></label>
<nav><button id="back">← Назад</button><button id="pending">К незавершённой паре</button><button class="primary" id="next">Далее →</button></nav>
<footer>
<div class="row"><small id="storage" role="status"></small><button id="save">Скачать listen.tsv</button></div>
<small>Скачать можно в любой момент. Для итоговой оценки нужны оба ответа в каждой паре.</small>
<details><summary>Продолжить из файла</summary><p>Выберите свой файл listen.tsv из этого же набора. Его ответы заменят текущие после подтверждения.</p><input type="file" id="restore" accept=".tsv,text/tab-separated-values" aria-label="Загрузить ответы"></details>
</footer></section><div id="notice" role="status"></div>
<noscript>Для прослушивания включите JavaScript в браузере.</noscript>
</main><script>__SCRIPT__</script></body></html>'''

SCRIPT = r"""
'use strict';
const packet=__PACKET__;
const pairs=packet.pairs;
function blank(){return pairs.map(()=>({A:'',B:'',notes:''}))}
function valid(a){return a===''||a==='0'||a==='1'}
function complete(a){return a.A!==''&&a.B!==''}
function checked(rows){
  if(!Array.isArray(rows)||rows.length!==pairs.length||!rows.every(r=>
    r&&valid(r.A)&&valid(r.B)&&typeof r.notes==='string'))throw Error('Неверные ответы.');
  return rows;
}
function encode(rows,who){
  if(!who.trim())throw Error('Введите имя.');
  const quote=s=>/["\r\n\t]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;
  const data=checked(rows).map((r,i)=>[...pairs[i],r.A,r.B,(r.A||r.B)?who:'',r.notes]);
  return [packet.fields,...data].map(line=>line.map(quote).join('\t')).join('\n')+'\n';
}
function decode(text,who){
  const bad=()=>{throw Error('Проверьте набор, порядок фраз, имя слушателя и формат файла.')};
  const table=[];
  let row=[],field='',quoted=false,closed=false;
  text=text.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
  if(!text.endsWith('\n'))text+='\n';
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){
      if(c!=='"')field+=c;
      else if(text[i+1]==='"'){field+='"';i++}
      else{quoted=false;closed=true}
    }else if(c==='\t'||c==='\n'){
      row.push(field);field='';closed=false;
      if(c==='\n'){table.push(row);row=[]}
    }else if(closed)bad();
    else if(c==='"'&&!field)quoted=true;
    else field+=c;
  }
  if(quoted||table.length!==pairs.length+1||JSON.stringify(table.shift())!==JSON.stringify(packet.fields))bad();
  return checked(table.map((line,i)=>{
    const [key,prompt,A,B,listener,notes]=line;
    if(line.length!==6||key!==pairs[i][0]||prompt!==pairs[i][1].replace(/\r\n/g,'\n')
      ||(listener&&listener!==who)||((A||B)&&!listener))bad();
    return {A,B,notes};
  }));
}
function nextOpen(rows,i){
  for(let step=1;step<=rows.length;step++){
    const n=(i+step)%rows.length;
    if(!complete(rows[n]))return n;
  }
  return -1;
}
const el=id=>document.getElementById(id);
let who='',key='',rows=[],index=0;
const cards={};
function stop(){for(const card of Object.values(cards))card.audio.pause()}
function save(){
  try{
    localStorage.setItem(key,JSON.stringify({rows,index}));
    el('storage').textContent='Прогресс сохранён в этом браузере.';
  }catch{
    el('storage').textContent='Браузер не сохраняет ответы. Скачайте TSV перед выходом.';
  }
}
function refresh(){
  const n=rows.filter(complete).length;
  el('progress').value=n;
  el('count').textContent='Оценено '+n+' из '+pairs.length;
  el('pending').disabled=n===pairs.length;
  el('jump').options[index].textContent=(index+1)+(complete(rows[index])?'  ✓':'');
  el('save').classList.toggle('primary',n===pairs.length);
}
function display(n){
  stop();index=n;
  el('notice').textContent='';
  el('jump').value=String(n);
  el('prompt').textContent=pairs[n][1];
  el('notes').value=rows[n].notes;
  el('back').disabled=n===0;
  el('next').disabled=n===pairs.length-1;
  for(const [arm,card] of Object.entries(cards)){
    card.error.textContent='';
    card.audio.src=pairs[n][0]+'-'+arm+'.wav';
    for(const input of card.radios)input.checked=input.value===rows[n][arm];
  }
  refresh();save();
}
function begin(){
  who=el('name').value.trim();
  if(!who){el('notice').textContent='Введите имя или псевдоним.';el('name').focus();return}
  key='voice-lab/ballot/'+packet.id+'/'+who;
  let previous=null;
  try{previous=localStorage.getItem(key)}catch{}
  rows=blank();index=0;
  if(previous){
    try{
      const data=JSON.parse(previous);
      rows=checked(data.rows);
      index=Number.isInteger(data.index)&&data.index>=0&&data.index<rows.length?data.index:0;
    }catch{
      if(!confirm('Сохранённые ответы повреждены. Начать заново?'))return;
    }
  }
  el('who').textContent=who;
  el('intro').hidden=true;el('desk').hidden=false;
  for(let i=0;i<rows.length;i++)el('jump').options[i].textContent=(i+1)+(complete(rows[i])?'  ✓':'');
  display(index);
}
for(const arm of 'AB'){
  const node=el('card').content.firstElementChild.cloneNode(true);
  node.querySelector('b').textContent=arm;
  const card=cards[arm]={audio:node.querySelector('audio'),error:node.querySelector('.error'),radios:node.querySelectorAll('input')};
  card.audio.setAttribute('aria-label','Прослушать запись '+arm);
  card.audio.onplay=()=>{for(const other of Object.values(cards))if(other!==card)other.audio.pause()};
  card.audio.onerror=()=>{card.error.textContent='Не удалось открыть WAV. Проверьте файлы рядом со страницей.'};
  node.querySelector('fieldset').setAttribute('aria-label','Похож на голос Игоря? Запись '+arm);
  for(const radio of card.radios){
    radio.name=arm;
    radio.onchange=()=>{rows[index][arm]=radio.value;refresh();save()};
  }
  node.querySelector('button').onclick=()=>{
    rows[index][arm]='';for(const input of card.radios)input.checked=false;
    refresh();save();
  };
  el('cards').append(node);
}
el('progress').max=pairs.length;
pairs.forEach((p,i)=>el('jump').add(new Option(String(i+1),String(i))));
el('jump').onchange=()=>display(Number(el('jump').value));
el('next').onclick=()=>display(index+1);
el('back').onclick=()=>display(index-1);
el('pending').onclick=()=>{const n=nextOpen(rows,index);if(n!==-1)display(n)};
el('start').onclick=begin;
el('name').onkeydown=e=>{if(e.key==='Enter')begin()};
el('notes').oninput=()=>{rows[index].notes=el('notes').value;save()};
el('leave').onclick=()=>{
  stop();who='';key='';rows=[];el('notice').textContent='';
  el('desk').hidden=true;el('intro').hidden=false;
  el('name').value='';el('name').focus();
};
el('save').onclick=()=>{
  const text=encode(rows,who);
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([text],{type:'text/tab-separated-values;charset=utf-8'}));
  a.download='listen.tsv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  el('notice').textContent='Сохраните файл listen.tsv для оценки. Осталось пар без полной оценки — '+rows.filter(r=>!complete(r)).length+'.';
};
el('restore').onchange=async e=>{
  const file=e.target.files[0],session=key;
  e.target.value='';if(!file)return;
  try{
    const text=await file.text();if(key!==session)return;
    const incoming=decode(text,who);
    if(!confirm('Заменить текущие ответы данными из файла?'))return;
    rows=incoming;
    rows.forEach((r,i)=>el('jump').options[i].textContent=(i+1)+(complete(r)?'  ✓':''));
    display(Math.max(0,nextOpen(rows,-1)));
  }catch(err){el('notice').textContent=err.message}
};
"""
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="Local blind packet directory containing listen.tsv")
    try:
        print(generate(parser.parse_args().folder))
    except (OSError, EOFError, ValueError, csv.Error, wave.Error) as error:
        parser.exit(1, f"Could not prepare blind player: {error}\n")
