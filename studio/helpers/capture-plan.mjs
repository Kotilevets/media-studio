import { slug } from './common.mjs';

export function selectCaptureScenes(previous, request, timing) {
  if (!timing?.scenes?.length) throw new Error('Partial capture requires scene timings from tts_generate');
  const selected = new Set(request.scene_ids || []);
  if (!selected.size || selected.size !== request.scene_ids.length) throw new Error('Empty or duplicate scene_ids');
  for (const id of selected) {
    slug(id);
    if (!timing.scenes.some(scene => scene.id === id)) throw new Error(`Unknown capture scene ${id}`);
  }
  const positions = timing.scenes.map((scene, index) => selected.has(scene.id) ? index : -1).filter(index => index >= 0);
  if (positions.at(-1) - positions[0] + 1 !== positions.length) throw new Error('Capture contiguous scene_ids, or request separate captures');
  const source = request.steps || previous?.steps || [];
  let cursor = 0;
  const scenes = timing.scenes.filter(scene => selected.has(scene.id)).map(scene => {
    const item = { ...scene, start_sec: cursor, end_sec: cursor + scene.duration_sec };
    cursor += scene.duration_sec + (scene.pause_after_sec || 0);
    return item;
  });
  const steps = source.filter(step => selected.has(step.scene_id) || (request.steps && !step.scene_id && selected.size === 1))
    .map(step => {
      const id = step.scene_id || request.scene_ids[0], next = { ...step, scene_id: id };
      if (!request.steps && step.at_sec !== undefined) {
        const oldStart = previous?.timing_starts?.[id] ?? timing.scenes.find(scene => scene.id === id).start_sec;
        const newStart = scenes.find(scene => scene.id === id).start_sec;
        next.at_sec = Math.max(0, step.at_sec - oldStart + newStart);
      }
      return next;
    });
  if (!steps.length) throw new Error('No capture steps match scene_ids');
  const original = previous?.steps || [];
  const first = original.findIndex(step => selected.has(step.scene_id));
  if (request.setup_steps === undefined && first < 0) throw new Error('Provide setup_steps to recreate UI state for this scene');
  let nextSteps = previous?.steps;
  if (request.steps && previous) {
    const emitted = new Set();
    nextSteps = original.flatMap(step => {
      if (!selected.has(step.scene_id)) return [step];
      if (emitted.has(step.scene_id)) return [];
      emitted.add(step.scene_id);
      const oldStart = previous?.timing_starts?.[step.scene_id] ?? timing.scenes.find(scene => scene.id === step.scene_id).start_sec;
      const newStart = scenes.find(scene => scene.id === step.scene_id).start_sec;
      return steps.filter(item => item.scene_id === step.scene_id).map(item => ({ ...item,
        ...(item.at_sec === undefined ? {} : { at_sec: item.at_sec - newStart + oldStart }) }));
    });
    if (emitted.size !== selected.size) throw new Error('Use a full capture plan to insert new scene actions');
  }
  return { steps, setup_steps: request.setup_steps ?? [...(previous?.setup_steps || []), ...original.slice(0, first)],
    timing: { ...timing, scenes, total_duration_sec: cursor }, next_steps: nextSteps };
}
