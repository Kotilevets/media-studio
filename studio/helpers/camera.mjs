const clamp = (n, low, high) => Math.max(low, Math.min(n, high));
const wide = { left: 0, top: 0, size: 1 };

// Coordinates describe the normalized crop, not the zoom factor. Interpolating
// all three with the same easing keeps even corner-to-corner moves in bounds.
export function cameraFrames(actions = [], viewport = { width: 1920, height: 1080 }, duration) {
  const { width, height } = viewport;
  if (![width, height, duration].every(n => Number.isFinite(n) && n > 0)) throw new Error('Invalid smart camera viewport or duration');
  const targets = [];
  for (const action of actions.filter(a => ['click', 'hover', 'highlight'].includes(a.type) &&
      [a.t_sec, a.x, a.y].every(Number.isFinite) && a.t_sec >= 0 && a.t_sec < duration &&
      a.x >= 0 && a.x <= width && a.y >= 0 && a.y <= height).sort((a, b) => a.t_sec - b.t_sec)) {
    // Avoid whipping the camera between targets while a pointer is in transit.
    const last = targets.at(-1);
    if (last && action.t_sec - last.t_sec < .55) {
      if (last.type === 'hover' || action.type === 'click') targets[targets.length - 1] = action;
    } else targets.push(action);
    if (targets.length >= 40) break;
  }
  const frames = [];
  function add(time, crop) {
    if (frames.at(-1)?.time === time) frames.pop();
    frames.push({ time, ...crop });
  }
  add(0, wide);
  for (const [index, target] of targets.entries()) {
    const t = target.t_sec;
    const size = clamp(Math.max((Number(target.width) || 0) / width, (Number(target.height) || 0) / height) + .16, .72, 1);
    const crop = { size, left: clamp(target.x / width - size / 2, 0, 1 - size),
      top: clamp(target.y / height - size / 2, 0, 1 - size) };
    if (target.keep_visible) {
      // Keep both the selected area and the pointer inside the same 16:9 crop.
      const box = target.keep_visible;
      if (![box.x,box.y,box.width,box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0 ||
          box.x < 0 || box.y < 0 || box.x+box.width > width || box.y+box.height > height)
        throw new Error('Invalid keep_visible region');
      const left = Math.max(0, Math.min(box.x, target.x-(target.width||0)/2)-12)/width;
      const right = Math.min(width, Math.max(box.x+box.width, target.x+(target.width||0)/2)+12)/width;
      const top = Math.max(0, Math.min(box.y, target.y-(target.height||0)/2)-12)/height;
      const bottom = Math.min(height, Math.max(box.y+box.height, target.y+(target.height||0)/2)+12)/height;
      crop.size = Math.max(size, right-left, bottom-top);
      crop.left = clamp(target.x / width - crop.size/2, Math.max(0,right-crop.size), Math.min(1-crop.size,left));
      crop.top = clamp(target.y / height - crop.size/2, Math.max(0,bottom-crop.size), Math.min(1-crop.size,top));
    }
    const next = targets[index + 1]?.t_sec ?? Infinity;
    if (t - (targets[index - 1]?.t_sec ?? -Infinity) >= 2.2) add(Math.max(0, t - .55), wide);
    // Open already framed for a first syllable. No snap to a new crop on frame two.
    add(t < .25 ? 0 : t, crop);
    const hold = Math.min(t + 1, next - .45, duration);
    add(hold, crop);
    if (next - t >= 2.2 && duration - hold >= .45) add(hold + .45, wide);
  }
  return frames;
}

export function smartCameraFilter(actions, viewport, fps, full, duration) {
  const frames = cameraFrames(actions, viewport, duration);
  if (frames.length === 1) return full ? 'null' : 'scale=1728:972';
  const curve = name => {
    const parts = [frames[0][name].toFixed(7)];
    for (let i = 1; i < frames.length; i++) {
      const a = frames[i - 1], b = frames[i], delta = b[name] - a[name];
      if (Math.abs(delta) < 1e-7) continue;
      const elapsed = `clip((on/${fps}-${a.time.toFixed(5)})/${Math.max(.00001, b.time - a.time).toFixed(5)},0,1)`;
      parts.push(`(${(delta / 2).toFixed(8)})*(1-cos(PI*${elapsed}))`);
    }
    return parts.join('+');
  };
  return `zoompan=z='1/max(0.72,${curve('size')})':x='iw*(${curve('left')})':y='ih*(${curve('top')})':d=1:s=${full ? '1920x1080' : '1728x972'}:fps=${fps}`;
}
