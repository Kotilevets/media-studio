import React, { useLayoutEffect, useRef } from 'react';
import { AbsoluteFill, Composition, Img, registerRoot, useCurrentFrame, useVideoConfig } from 'remotion';
import { Orbit } from './Orbit.jsx';

const defaults = { fps: 30, frames: 150, template: 'title', title: 'Media Studio', subtitle: '', accent: '#38bdf8' };
const numbers = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const ease = t => 1 - (1 - Math.min(1, Math.max(0, t))) ** 4;

// Use the browser's real system font metrics. This also handles long unbroken words
// and Cyrillic fallback fonts without measuring the text again on each frame.
function Fit({ children, width, maxSize, maxHeight, style }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const node = ref.current;
    // At mount the Remotion viewport can still be narrower than the video.
    // Measure against the known composition column, never its parent's
    // transient width. A zero-width box would reduce every line to 1px.
    let low = 18, high = maxSize;
    while (low < high) {
      const size = Math.ceil((low + high) / 2);
      node.style.fontSize = size + 'px';
      if (node.scrollHeight <= maxHeight && node.scrollWidth <= node.clientWidth) low = size;
      else high = size - 1;
    }
    node.style.fontSize = low + 'px';
  }, [children, width, maxHeight, maxSize]);
  return <div ref={ref} style={{ width, overflowWrap: 'anywhere', textWrap: 'balance', ...style }}>{children}</div>;
}

function Headline({ title, subtitle, accent, intro, compact = false }) {
  return (
    <div style={{ transform: `translateY(${(1 - intro) * (compact ? 8 : 22)}px)` }}>
      <div style={{ width: 52 + 84 * intro, height: 7, marginBottom: compact ? 19 : 38, background: accent }} />
      <Fit width={compact ? 1680 : 860} maxSize={compact ? 82 : 142} maxHeight={compact ? 116 : 440}
        style={{ fontWeight: 700, lineHeight: 1.07, letterSpacing: '-0.045em' }}>{title}</Fit>
      {subtitle && <Fit width={compact ? 1680 : 860} maxSize={compact ? 38 : 45} maxHeight={compact ? 89 : 216}
        style={{ marginTop: compact ? 14 : 32, color: '#c4cedc', lineHeight: 1.28, letterSpacing: '-0.012em',
          opacity: 0.62 + 0.38 * intro }}>{subtitle}</Fit>}
    </div>
  );
}

// Swept Bézier contours keep the photo-free title moving during the narration.
function Contours({ accent, time }) {
  return (
    <svg viewBox="0 0 1240 1080" width="1240" height="1080" style={{ position: 'absolute', right: 0,
      maskImage: 'linear-gradient(90deg, transparent 9%, black 38%)' }}>
      <defs>
        <linearGradient id="silk" x1="0" x2="1" y1="0.2" y2="0.8">
          <stop offset="0" stopColor={accent} stopOpacity="0" />
          <stop offset="0.34" stopColor={accent} />
          <stop offset="0.59" stopColor="#e0f2fe" />
          <stop offset="0.83" stopColor={accent} />
          <stop offset="1" stopColor="#6366f1" stopOpacity="0.65" />
        </linearGradient>
      </defs>
      <g fill="none" stroke="url(#silk)" strokeWidth="1.7">
        {Array.from({ length: 68 }, (_, i) => {
          const t = i / 67;
          const drift = 65 * Math.sin(time * 0.6 + 4 * t);
          return <path key={i} opacity={0.28 + 0.65 * t}
            d={`M 105 ${1140 - 480 * t}
                C 680 ${1000 - 220 * t}, ${470 + drift} ${165 - t * 350}, ${846 + drift} ${210 + 280 * t}
                S ${1140 - 260 * t} ${1070 - 290 * t}, 1340 ${380 - 540 * t}`} />;
        })}
      </g>
    </svg>
  );
}

function TitleArt({ accent, image, time, progress }) {
  if (!image) return <Contours accent={accent} time={time} />;
  if (!/^data:image\/(png|jpeg|webp);base64,/i.test(image)) {
    throw new Error('Title image must be an embedded PNG, JPEG or WebP.');
  }
  return (
    <AbsoluteFill style={{ left: 780, width: 1140, maskImage: 'linear-gradient(90deg, transparent, black 44%)' }}>
      <Img src={image} style={{ width: '100%', height: '100%', objectFit: 'cover',
        transform: `scale(${1.02 + 0.08 * progress})` }} />
      <AbsoluteFill style={{ background: 'linear-gradient(0deg, #080d17 0%, transparent 28%)' }} />
    </AbsoluteFill>
  );
}

function Chart({ data, intro, accent, ...props }) {
  const peak = Math.max(...data.map(row => row.value));
  const rowHeight = Math.min(145, 570 / data.length);
  const thickness = Math.min(58, rowHeight * 0.4);
  const offset = Math.max(0, 4 - data.length) * 47;
  return (
    <div style={{ position: 'absolute', left: 120, width: 1680, top: 60 + offset }}>
      <Headline {...props} accent={accent} intro={intro} compact />
      <div style={{ position: 'absolute', top: 265, width: '100%' }}>
        {data.map(({ label, value }, i) => (
          <div key={i} style={{ display: 'grid', gridTemplateColumns: '455px 1fr 315px', alignItems: 'center',
            gap: 30, height: rowHeight, borderTop: '1px solid #ffffff22' }}>
            <Fit width={455} maxSize={38} maxHeight={rowHeight - 14} style={{ lineHeight: 1.18, fontWeight: 500 }}>{label}</Fit>
            <div style={{ height: thickness, background: '#ffffff0d', borderRadius: 4 }}>
              <div style={{ height: '100%', width: `${peak ? value / peak * (60 + 40 * intro) : 0}%`,
                background: `linear-gradient(95deg, ${accent}a8, ${accent})`, borderRadius: 4 }} />
            </div>
            <Fit width={315} maxSize={48} maxHeight={60} style={{ fontWeight: 650, fontVariantNumeric: 'tabular-nums',
              whiteSpace: 'nowrap', textAlign: 'right', lineHeight: 1.15, letterSpacing: '-0.025em' }}>
              {value > 0 && value < 0.005 ? '<0.01' : numbers.format(value).replaceAll(',', '\u2009')}
            </Fit>
          </div>
        ))}
      </div>
    </div>
  );
}

function StudioScene({ template, title, subtitle, accent, image, data }) {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const progress = durationInFrames === 1 ? 1 : frame / (durationInFrames - 1);
  const time = frame / fps;
  const intro = ease(Math.max(time / 1.1, progress * 2));
  // Even dark brand colours need to remain visible against the midnight ground.
  const ink = accent || defaults.accent;
  const rgb = ink.slice(1).match(/../g).map(pair => parseInt(pair, 16));
  const color = rgb[0] * 0.21 + rgb[1] * 0.72 + rgb[2] * 0.07 < 90
    ? '#' + rgb.map(c => Math.round(100 + c * 0.6).toString(16)).join('') : ink;
  const copy = { title, subtitle, accent: color, intro };
  return (
    <AbsoluteFill style={{ overflow: 'hidden', color: '#f9f9f8',
      fontFamily: 'Inter, "Segoe UI", "DejaVu Sans", sans-serif',
      background: `radial-gradient(ellipse at 76% 44%, ${color}28, transparent 46%), linear-gradient(125deg,#0f172a,#070b13 70%)` }}>
      {template === 'chart' ? <Chart {...copy} data={data} /> : <>
        {template === 'orbit' ? <Orbit accent={color} time={time} /> :
          <TitleArt accent={color} image={image} time={time} progress={progress} />}
        <div style={{ position: 'absolute', left: 120, top: 42, height: 830, width: 860,
          display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
          <Headline {...copy} />
        </div>
      </>}
    </AbsoluteFill>
  );
}

function Root() {
  return <Composition id="StudioScene" component={StudioScene} width={1920} height={1080}
    fps={defaults.fps} durationInFrames={defaults.frames} defaultProps={defaults}
    calculateMetadata={({ props }) => ({ fps: props.fps, durationInFrames: props.frames })} />;
}

registerRoot(Root);
