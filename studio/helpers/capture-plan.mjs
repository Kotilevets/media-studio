import { slug } from './common.mjs';
import { cacheKey } from './artifact-cache.mjs';

export const wordSignature = timing => cacheKey(timing.scenes.map(scene =>
  [scene.id, (scene.words || []).map(word => word.start_sec)]));

// Words keep their scene-local times even when a partial capture rebases the scene.
export function stepTime(step, sceneMap) {
  if (step.at_word === undefined) return step.at_sec;
  if (step.at_sec !== undefined) throw new Error('Use either at_word or at_sec');
  if (!step.scene_id || !Number.isInteger(step.at_word) || step.at_word < 1) {
    throw new Error('at_word requires a scene_id and a one-based word index');
  }
  const scene = sceneMap.get(String(step.scene_id));
  const word = scene?.words?.[step.at_word - 1];
  if (!Number.isFinite(scene?.start_sec) || !Number.isFinite(word?.start_sec) ||
      word.start_sec < 0 || !(word.start_sec < scene.duration_sec)) {
    throw new Error(`Cannot resolve at_word ${step.at_word} in scene ${step.scene_id}. Check timings_json and the spoken word index`);
  }
  return scene.start_sec + word.start_sec;
}

export function privacyFilter(masks, viewport) {
  if (!Array.isArray(masks) || masks.length > 16) throw new Error('Expected up to 16 privacy_masks');
  return masks.map(({ x, y, width, height }) => {
    if (![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1 ||
        x + width > viewport.width || y + height > viewport.height) {
      throw new Error('Privacy mask must be a nonempty rectangle inside the capture viewport');
    }
    return `drawbox=x=${x}:y=${y}:w=${width}:h=${height}:color=0x0F172A:t=fill`;
  }).join(',');
}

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
