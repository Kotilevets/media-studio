import path from 'node:path';
import { projectDir, readJson, slug } from './common.mjs';
import { atomicJson } from './artifact-cache.mjs';
import { motionProps } from './motion.mjs';

function choose(graphic, intent) {
  if (graphic.template) return graphic.template;
  if (graphic.expression) return 'formula';
  if (graphic.lines) return intent === 'changes' ? 'diff' : 'code';
  if (graphic.cells) return 'matrix';
  if (graphic.items) return graphic.links ? 'network' : intent === 'history' ? 'timeline' : 'flow';
  if (graphic.data) {
    if (graphic.data.length === 1) return 'kpi';
    if (graphic.data.some(d => d.x !== undefined)) return 'scatter';
    if (intent === 'selection') return 'prisma';
    if (intent === 'compare' && graphic.data.length === 2) return 'comparison';
    if (intent === 'trend') return 'line';
    return 'chart';
  }
  if (graphic.index) return 'chapter';
  return intent === 'quote' ? 'quote' : intent === 'explain' && graphic.subtitle ? 'definition' : 'title';
}

// The script supplies every factual label and value. No data inferred from prose.
export function directScenes(timing, shots) {
  const seen = new Set();
  for (const shot of shots) {
    slug(shot.id);
    if (seen.has(shot.id) || !timing.scenes.some(s => s.id === shot.id)) throw new Error('Duplicate or unknown shot '+shot.id);
    seen.add(shot.id);
  }
  const warnings = [], sources = {}, cues = [];
  const scenes = timing.scenes.map(t => {
    const shot = shots.find(s => s.id === t.id);
    if (!shot) throw new Error('Missing shot for '+t.id);
    const base = {id:t.id, layout:'full', caption_style:t.words?.length ? 'words' : 'plain'};
    if (t.alignment?.estimated) warnings.push({id:t.id, reason:'Check interpolated word timing', count:t.alignment.estimated});
    if (shot.intent === 'demo') {
      if (shot.graphic) throw new Error('Use only the captured UI for '+t.id);
      if (!shot.source_video) throw new Error('Supply a capture_ui scene clip for '+t.id);
      cues.push({id:t.id,kind:'demo_ui',start_sec:t.start_sec,end_sec:t.end_sec});
      return {...base, mode:'demo_ui', camera:'smart', source_video:shot.source_video, actions_json:shot.actions_json};
    }
    if (!shot.graphic || shot.source_video || shot.actions_json) throw new Error('Supply a graphic for '+t.id);
    const graphic = shot.graphic;
    const template = choose(graphic,shot.intent);
    if ((graphic.data || graphic.cells || template === 'quote') && !shot.source?.trim()) throw new Error('Cite the verified source for '+t.id);
    if (shot.source) sources[t.id] = shot.source;
    const motion = motionProps({...graphic,template});
    const count = (motion.items || motion.data || motion.lines || []).length;
    if (count && t.duration_sec < 0.55*count+1) warnings.push({id:t.id,reason:'Short reading time for '+count+' entries'});
    cues.push({id:t.id,kind:template,start_sec:t.start_sec,end_sec:t.end_sec});
    return {...base,mode:'remotion',motion};
  });
  return {scenes,cues,warnings,sources};
}

export async function planVideo({project_slug, shots}) {
  const directory = await projectDir(project_slug);
  const timing = await readJson(path.join(directory,'timings.json'));
  const {scenes,...notes} = directScenes(timing,shots);
  const render = {project_slug,scenes,fps:timing.fps,pause_ms:timing.pause_ms,burn_subtitles:true};
  const plan = {render,...notes};
  return {...plan, plan_path:await atomicJson(path.join(directory,'storyboard.json'),plan)};
}
