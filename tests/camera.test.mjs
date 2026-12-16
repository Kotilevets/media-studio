import test from 'node:test';
import assert from 'node:assert/strict';
import { cameraFrames, smartCameraFilter } from '../studio/helpers/camera.mjs';
import { stepTime, selectCaptureScenes, privacyFilter, wordSignature } from '../studio/helpers/capture-plan.mjs';

const viewport = { width: 1280, height: 720 };
const timing = { scenes: [
  { id: 'one', start_sec: 0, duration_sec: 2, pause_after_sec: .5 },
  { id: 'two', start_sec: 2.5, duration_sec: 2, words: [
    { text: 'Открываем', start_sec: .25, end_sec: .75 }, { text: 'список', start_sec: .9, end_sec: 1.4 },
  ] },
] };
const step = { type: 'click', scene_id: 'two', at_word: 2 };

test('one-based spoken word anchors move with a partial recapture', () => {
  const scenes = new Map(timing.scenes.map(s => [s.id, s]));
  assert.equal(stepTime(step, scenes), 3.4);
  const partial = selectCaptureScenes({ steps: [step] }, { scene_ids: ['two'] }, timing);
  assert.equal(stepTime(partial.steps[0], new Map([['two', partial.timing.scenes[0]]])), .9);
  assert.equal(stepTime({ at_sec: .8 }, scenes), .8);
  for (const invalid of [{ at_sec: 1 }, { at_word: 0 }, { at_word: 3 }, { at_word: .5 }, { scene_id: 'one' }, { scene_id: undefined }]) {
    assert.throws(() => stepTime({ ...step, ...invalid }, scenes), /at_word/);
  }
  const moved = structuredClone(timing);
  moved.scenes[1].words[1].start_sec += .2;
  assert.notEqual(wordSignature(moved), wordSignature(timing));
});

test('opaque viewport masks reject clipping, bad coordinates and filter injection', () => {
  const mask = { x: 8, y: 30, width: 250, height: 24 };
  assert.equal(privacyFilter([], viewport), '');
  assert.equal(privacyFilter([mask], viewport), 'drawbox=x=8:y=30:w=250:h=24:color=0x0F172A:t=fill');
  for (const invalid of [{ x: -1 }, { y: .5 }, { x: '1:color=white' }, { width: 0 }, { height: 700 }, { width: 1280 }]) {
    assert.throws(() => privacyFilter([{ ...mask, ...invalid }], viewport));
  }
  assert.throws(() => privacyFilter(Array(17).fill(mask), viewport));
});

test('smart camera eases across opposite viewport edges with bounded crop and no snap', () => {
  const actions = [
    { type: 'click', t_sec: 1, x: 0, y: 0 },
    { type: 'hover', t_sec: 1.15, x: 550, y: 20 },
    { type: 'highlight', t_sec: 2, x: 1280, y: 720 },
    { type: 'click', t_sec: 4.5, x: 650, y: 360, width: 1000, height: 360 },
    { type: 'click', t_sec: 5.7, x: 5000, y: 90 },
  ];
  const frames = cameraFrames(actions, viewport, 7);
  assert.equal(frames[0].size, 1);
  assert.equal(frames.at(-1).size, 1);
  assert.equal(frames.find(f => f.time === 1).left, 0);
  assert.equal(frames.find(f => f.time === 2).left, 1 - .72);
  assert.ok(frames.find(f => f.time === 4.5).size >= 1000 / 1280);
  assert.ok(!frames.some(f => f.time === 1.15 || f.time === 5.7));
  for (const [i, frame] of frames.entries()) {
    assert.ok(frame.time >= 0 && frame.time <= 7 && (!i || frame.time > frames[i - 1].time));
    for (const k of ['left', 'top']) assert.ok(frame[k] >= 0 && frame[k] + frame.size <= 1);
  }
  assert.match(smartCameraFilter(actions, viewport, 60, true, 7), /cos.*1920x1080:fps=60$/);
  assert.equal(smartCameraFilter([], viewport, 30, false, 1), 'scale=1728:972');
  assert.throws(() => cameraFrames(actions, { width: 0, height: 0 }, 7));
});

test('smart framing preserves the important region on opposite clicks', () => {
  const box = {x:164, y:47, width:1592, height:743};
  const shots = [510,1480].map((x,i)=>({type:'click',x,y:415,t_sec:1+i,keep_visible:box}));
  const frames = cameraFrames(shots, {width:1920,height:1080}, 4);
  assert.ok(frames.some(f=>f.size<1));
  for (const frame of frames) {
    assert.ok(frame.left*1920<=box.x && frame.top*1080<=box.y);
    assert.ok((frame.left+frame.size)*1920>=box.x+box.width);
    assert.ok((frame.top+frame.size)*1080>=box.y+box.height);
  }
  assert.throws(()=>cameraFrames([{...shots[0],keep_visible:{...box,x:-1}}],undefined,4),/keep_visible/);
});
