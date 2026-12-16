import path from 'node:path';
import {gpuRun, readJson} from './common.mjs';
import {optionalJson, atomicJson, fileHash} from './artifact-cache.mjs';

const includes = (s,t) => t>=s.start_sec && t<s.end_sec+(s.pause_after_sec||0);
export function reviewTimes(duration,count,scenes=[],options={},events=[]) {
  if (options.timestamps_sec) {
    if (options.scene_ids || options.timestamps_sec.some(t=>!(t>=0 && t<duration)))
      throw new Error('Use timestamps inside the video without scene_ids');
    return options.timestamps_sec;
  }
  const last=Math.max(0,duration-0.1);
  const selected = options.scene_ids ? options.scene_ids.map(id=>{
    const s=scenes.find(s=>s.id===id);
    if (!s) throw new Error('No matching scene '+id+' in the current render');
    return s;
  }) : scenes;
  if (options.scene_ids && new Set(options.scene_ids).size !== options.scene_ids.length)
    throw new Error('Duplicate scene ID');
  if (!selected.length || !(options.quality_check || options.scene_ids)) {
    return Array.from({length:count},(_,i)=>count===1 ? duration/2 : i*last/(count-1));
  }
  // Include one interior frame per chosen shot before adding actions and cut points.
  const slots=Math.max(count,options.scene_ids?.length || 0), times=[];
  function add(s,t) {
    const end=Math.min(duration,s.end_sec);
    const time=Math.max(s.start_sec,Math.min(end - Math.min(.05,(end-s.start_sec)/2),t));
    if (times.length<slots && !times.some(x=>Math.abs(x-time)<0.025)) times.push(time);
  }
  const sampled=selected.length<=slots ? selected : Array.from({length:slots},(_,i)=>
    selected[slots===1 ? 0 : Math.round(i*(selected.length-1)/(slots-1))]);
  for(const s of sampled) add(s,(s.start_sec+s.end_sec)/2);
  for(const event of events) for (const s of sampled) {
    if (s.start_sec < (event.end_sec ?? event.start_sec+0.05) && s.end_sec > event.start_sec)
      add(s,Math.max(s.start_sec,event.start_sec)+0.05);
  }
  for(const s of sampled) for(const a of s.actions || []) {
    if (['click','hover','highlight'].includes(a.type) && Number.isFinite(a.t_sec))
      add(s,s.start_sec+a.t_sec+0.23);
  }
  for(const s of sampled) add(s,s.start_sec+0.04);
  for(const s of sampled) add(s,s.end_sec-0.08);
  for(let i=1;i<slots && times.length<slots;i++) for(const s of sampled)
    add(s,s.start_sec+(s.end_sec-s.start_sec)*i/slots);
  return times.sort((a,b)=>a-b);
}

export function signalReport(log,media,scenes) {
  const events=[];
  function mark(kind,start,end) {
    if (!Number.isFinite(start) || end<=start) return;
    const hits=scenes.filter(s=>s.end_sec>start && s.start_sec<end && !(kind==='silence' && s.silent));
    if (kind==='silence' && scenes.length && !hits.length) return;
    events.push({kind,start_sec:start,end_sec:end,scene_ids:hits.map(s=>s.id)});
  }
  const open = {};
  for (const [,kind,edge,raw] of log.matchAll(/(black|freeze|silence)_(start|end)\s*[:=]\s*([-+.\deE]+)/g)) {
    const t=Math.min(media.duration,Math.max(0,Number(raw)));
    if(edge==='start') open[kind]=t;
    else { mark(kind,open[kind],t); delete open[kind]; }
  }
  for(const [kind,t] of Object.entries(open)) mark(kind,t,media.duration);
  const video=media.streams.find(s=>s.codec_type==='video'), audio=media.streams.find(s=>s.codec_type==='audio');
  const summary=log.split('Summary:').at(-1);
  const integrated=Number(summary.match(/I:\s+(-?[\d.]+)\s+LUFS/)?.[1]);
  const peak=Number(summary.match(/Peak:\s+(-?[\d.]+)\s+dBFS/)?.[1]);
  const drift=Math.abs(Number(video?.duration)-Number(audio?.duration));
  const warnings=[];
  if (!audio && (!scenes.length || !scenes.every(s=>s.silent))) warnings.push('missing_audio');
  if (drift>0.08) warnings.push('av_duration_mismatch');
  if (peak>-1) warnings.push('true_peak_above_minus_1');
  if (integrated > -14 || (integrated < -16.5 && scenes.some(s=>!s.silent))) warnings.push('check_loudness');
  return {integrated_lufs:Number.isFinite(integrated)?integrated:null, true_peak_dbtp:Number.isFinite(peak)?peak:null,
    av_delta_sec:Number.isFinite(drift)?drift:null, warnings, events,
    review_scene_ids:[...new Set(events.flatMap(e=>e.scene_ids))],
    visual_review:'required',listening_review:'required'};
}

export async function inspectVideo(file,media,options,directory) {
  const root=path.dirname(file);
  let scenes=[], quality;
  if(options.quality_check || options.scene_ids) {
    const render=await optionalJson(path.join(root,'render-result.json'));
    if (render?.file_path===file && render.sha256 && render.sha256===await fileHash(file)) {
      const timing=await readJson(path.join(root,'render-timings.json'));
      const state=await readJson(path.join(root,'.render-state.json'));
      scenes=timing.scenes.map(scene=>{
        const original=state.scenes.find(s=>s.id===scene.id);
        return {...scene,silent:original?.silent,actions:original?.mode==='demo_ui' ? original.actions?.actions : []};
      });
    }
  }
  if(options.quality_check) {
    const audio=media.streams.some(s=>s.codec_type==='audio');
    const {stderr}=await gpuRun('ffmpeg',['-nostdin','-hide_banner','-nostats','-i',file,
      '-vf','scale=480:-2,blackdetect=d=0.12:pix_th=0.06,freezedetect=n=-55dB:d=2.5',
      ...(audio ? ['-af','silencedetect=noise=-44dB:d=1.4,ebur128=peak=true:framelog=verbose'] : []),
      '-f','null','-']);
    quality=signalReport(stderr,media,scenes);
    quality.sha256=await fileHash(file);
    quality.report_path=await atomicJson(path.join(directory,'quality.json'),quality);
  }
  const times=reviewTimes(media.duration,options.frame_count,scenes,options,quality?.events);
  return {quality,samples:times.map(t_sec=>({t_sec,scene_id:scenes.find(s=>includes(s,t_sec))?.id}))};
}
