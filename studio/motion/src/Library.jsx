import React from 'react';
import { Easing, interpolate } from 'remotion';
import { Fit } from './Fit.jsx';
import { Graphics } from './Graphics.jsx';

const muted = '#bfcede';
const rule = '1px solid #dfeeff38';
const mono = '"DejaVu Sans Mono", monospace';
const head = { lineHeight: 1.08, fontWeight: 700, letterSpacing: '-0.04em' };
const body = { lineHeight: 1.23, color: muted };
const center = { display: 'flex', flexDirection: 'column', justifyContent: 'center' };
const number = i => String(i + 1).padStart(2, '0');
const rise = t => ({ opacity: .6 + .4 * t, transform: 'translateY(' + 16 * (1 - t) + 'px)' });
const easing = Easing.bezier(.16, 1, .3, 1);

function Editorial({ template, title, subtitle, expression, index, accent, enter, time }) {
  const chapter = template === 'chapter', quote = template === 'quote', formula = template === 'formula';
  const width = chapter ? 1040 : quote ? 1400 : 1600;
  const intro = enter();
  return <div style={{ position: 'absolute', top: 76, left: 120, width: 1680, height: 790,
    ...center, paddingLeft: quote ? 250 : 0, textAlign: formula ? 'center' : 'left' }}>
    {chapter && <svg width="620" height="760" viewBox="0 0 620 760" style={{ position: 'absolute', right: -40 }}>
      <g transform={'rotate(' + (time * 2.5) + ' 310 380)'} stroke={accent}>
        {Array.from({ length: 72 }, (_, i) => <line key={i} x1={310} x2={310} y1={79} y2={i % 6 ? 92 : 113}
          transform={'rotate(' + i * 5 + ' 310 380)'} strokeWidth={i % 6 ? 2 : 5}
          opacity={i < 72 * intro ? .85 : .2} />)}
      </g>
      <text x="310" y="457" textAnchor="middle" fill={accent} fontSize={214} fontWeight={700}
        style={{ fontVariantNumeric: 'tabular-nums' }}>{number(index - 1)}</text>
    </svg>}
    {quote && <div style={{ position: 'absolute', left: 0, top: 28, fontSize: 332,
      color: accent, fontFamily: 'Georgia, "DejaVu Serif", serif', ...rise(intro) }}>“</div>}
    {!quote && !formula && <div style={{ background: accent, width: 92 + intro * 176, height: 7, marginBottom: 42 }} />}
    <Fit width={width} maxHeight={template === 'definition' || formula ? 215 : 430}
      maxSize={formula ? 72 : chapter ? 122 : 115} style={{ ...head, ...rise(intro),
        ...(quote ? { fontFamily: 'Georgia, "DejaVu Serif", serif', fontWeight: 400 } : {}) }}>{title}</Fit>
    {formula && <Fit width={width} maxSize={150} maxHeight={280}
      style={{ fontFamily: '"DejaVu Sans", sans-serif', lineHeight: 1.24, color: accent,
        margin: '50px 0', ...rise(enter(2)) }}>{expression}</Fit>}
    {subtitle && <Fit width={width} maxSize={template === 'definition' ? 71 : 44}
      maxHeight={template === 'definition' ? 356 : 196}
      style={{ ...body, marginTop: formula ? 0 : 44, ...rise(enter(4)), color: quote ? accent : muted }}>
      {subtitle}</Fit>}
  </div>;
}

function Snippet({ template, lines, highlight, accent, enter, time }) {
  const terminal = template === 'terminal';
  const step = Math.min(77, 518 / lines.length);
  const size = Math.min(44, 2330 / Math.max(...lines.map(line => line.length)));
  return <div style={{ ...center, height: '100%', background: terminal ? '#050b13' : '#0a1220',
    borderTop: '3px solid ' + accent, borderBottom: rule, fontFamily: mono }}>
    {lines.map((line, i) => {
      const diff = template === 'diff' && /^[+-]/.test(line);
      const color = diff ? (line[0] === '+' ? '#74efba' : '#ffa5a1')
        : i + 1 === highlight || (terminal && line.startsWith('$')) ? accent : null;
      return <div key={i} style={{ display: 'flex', alignItems: 'center', height: step,
        ...rise(enter(i)), borderLeft: '5px solid ' + (color || 'transparent'),
        background: color && !terminal ? color + '15' : 'none' }}>
        {!terminal && <div style={{ textAlign: 'center', width: 114, color: '#91a5bd', fontSize: 28 }}>{number(i)}</div>}
        <Fit width={1500} maxHeight={step} maxSize={Math.floor(size)}
          style={{ marginLeft: terminal ? 56 : 0, lineHeight: 1.18, whiteSpace: 'pre', color: color || '#edf3fc' }}>{line}</Fit>
      </div>;
    })}
    {terminal && <div style={{ height: 8, width: size, marginLeft: 56, marginTop: 16,
      background: accent, opacity: .72 + .28 * Math.cos(time * 5) }} />}
  </div>;
}

function Process({ template, items, accent, enter, time }) {
  const roadmap = template === 'roadmap', flow = template === 'flow';
  const w = 1680 / items.length;
  const span = w - (flow ? 72 : 32);
  return <>
    {!flow && !roadmap && <div style={{ position: 'absolute', height: 4, top: 260, width: 1680 - w,
      left: w / 2, background: '#ffffff35' }}>
      <div style={{ width: enter(3) * 100 + '%', height: '100%', background: accent }} />
    </div>}
    {items.map(({ label, detail, at_sec }, i) => {
      const t = enter(i * 2);
      const timed = flow && at_sec !== undefined;
      const draw = timed ? interpolate(time, [at_sec, at_sec + .48], [0,1],
        { easing, extrapolateLeft:'clamp', extrapolateRight:'clamp' }) : 0;
      const active = timed && time >= at_sec && time < (items[i + 1]?.at_sec ?? Infinity);
      const y = roadmap ? 246 - (i + 1) * 210 / items.length : flow ? 85 : 282;
      return <div key={i} style={{ position: 'absolute', left: i * w, top: y, width: w, textAlign: flow ? 'left' : 'center' }}>
        {roadmap ? <div style={{ position: 'absolute', top: 0, width: w, height: 584 - y,
          background: 'linear-gradient(' + accent + '25, transparent)', borderTop: '6px solid ' + accent }} />
          : flow ? (i + 1 < items.length && <svg style={{ position: 'absolute', right: 12, top: 126 }}
            width="54" height="48" stroke={accent} strokeWidth="4" fill="none">
            <path d="M1 24 H45 M28 7 L45 24 L28 41" pathLength={1} strokeDasharray={1} strokeDashoffset={.52 * (1 - t)} />
          </svg>) : <div style={{ position: 'absolute', left: w / 2 - 15, top: -35, width: 30, height: 30,
            background: '#0f172a', borderRadius: '50%', border: '7px solid ' + accent }} />}
        {timed && <div style={{ width:span, height:6, background:'#ffffff20', position:'absolute', top:-10 }}>
          <div style={{width:draw*100+'%',height:'100%',background:accent}} />
        </div>}
        <div style={{ ...rise(t), marginLeft: flow ? 0 : 16, width: span, color:active ? accent : 'white' }}>
          {flow || roadmap ? <>
            <div style={{ color: accent, fontFamily: mono, fontSize: 37, margin: '25px 0' }}>{number(i)}</div>
            <Fit width={span} maxHeight={flow ? 165 : 112} maxSize={54} style={head}>{label}</Fit>
            {detail && <Fit width={span} maxHeight={flow ? 162 : 124} maxSize={36}
              style={{ ...body, marginTop: 20 }}>{detail}</Fit>}
          </> : <>
            <div style={{ position: 'absolute', width: span, top: -254, height: 178, display: 'flex', alignItems: 'end' }}>
              <Fit width={span} maxHeight={178} maxSize={67} style={{ ...head, color: accent }}>{label}</Fit>
            </div>
            {detail && <Fit width={span} maxHeight={220} maxSize={43}
              style={{ ...body, paddingTop: 35 }}>{detail}</Fit>}
          </>}
        </div>
      </div>;
    })}
  </>;
}

function Network({ items, accent, links, enter, time }) {
  const points = items.map((_, i) => {
    const theta = i * 2 * Math.PI / items.length - Math.PI / 2;
    return [390 + 248 * Math.cos(theta), 292 + 248 * Math.sin(theta)];
  });
  const row = Math.min(172, 584 / items.length);
  return <>
    <svg width="774" height="584" style={{ position: 'absolute' }}>
      <circle cx="390" cy="292" r="248" fill="none" stroke="#ffffff36" strokeWidth="2"
        strokeDasharray="3 12" strokeDashoffset={time * 10}/>
      {links.map(({ from, to }, i) => <line key={i} x1={points[from][0]} y1={points[from][1]}
        x2={points[to][0]} y2={points[to][1]} stroke={accent} strokeWidth="4" strokeOpacity={.78}
        pathLength="1" strokeDasharray="1" strokeDashoffset={.65 * (1 - enter(i))} />)}
      {points.map(([x, y], i) => <g key={i}>
        <circle cx={x} cy={y} r={34 + enter(i) * 6} fill="#101c2a" stroke={accent} strokeWidth="3" />
        <text x={x} y={y + 10} textAnchor="middle" fill="#ffffff" fontSize="30" fontWeight="650">{number(i)}</text>
      </g>)}
    </svg>
    <div style={{ ...center, height: 584, marginLeft: 774 }}>
      {items.map(({ label, detail }, i) => <div key={i} style={{ display: 'flex', alignItems: 'center',
        height: row, borderTop: rule, ...rise(enter(i)) }}>
        <div style={{ color: accent, width: 78, fontSize: 34, fontFamily: mono }}>{number(i)}</div>
        <Fit width={detail ? 340 : 800} maxSize={43} maxHeight={row - 6} style={head}>{label}</Fit>
        {detail && <Fit width={453} maxSize={32} maxHeight={row - 6} style={{ ...body, marginLeft: 30 }}>{detail}</Fit>}
      </div>)}
    </div>
  </>;
}

// Directed connectors use separate tracks to keep labels unobstructed,
// even when services exchange messages in both directions.
function Architecture({ items, links, accent, enter }) {
  const row = 584 / items.length;
  const port = (node, i) => (node + .5) * row + (i - (links.length - 1) / 2) * 6;
  return <>
    <svg width="1680" height="584" style={{ position: 'absolute' }}>
      <defs><marker id="arrow" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
        <path d="M0 0 L6 3 L0 6 Z" fill={accent} /></marker></defs>
      {links.map(({ from, to }, i) => {
        const x = 1190 + 460 * (i + 1) / links.length;
        const a = port(from, i), b = port(to, i);
        return <g key={i} opacity={.5 + .5 * enter(i)}>
          <circle cx="1160" cy={a} r="5" fill={accent} />
          <path d={'M1160 ' + a + ' H' + x + ' V' + b + ' H1160'} strokeLinejoin="round"
            markerEnd="url(#arrow)" stroke={accent} strokeWidth="3" fill="none" />
        </g>;
      })}
    </svg>
    {items.map(({ label, detail }, i) => <div key={i} style={{ width: 1140, height: row,
      display: 'flex', alignItems: 'center', borderBottom: rule, background: i % 2 ? 'none' : '#ffffff07' }}>
      <div style={{ color: accent, fontSize: 33, marginLeft: 28, width: 78, fontFamily: mono }}>{number(i)}</div>
      <Fit width={detail ? 370 : 970} maxHeight={row - 22} maxSize={52} style={{ ...head, ...rise(enter(i)) }}>{label}</Fit>
      {detail && <Fit width={592} maxHeight={row - 18} maxSize={36}
        style={{ ...body, ...rise(enter(i)), marginLeft: 40 }}>{detail}</Fit>}
    </div>)}
  </>;
}

const diagrams = { flow: Process, timeline: Process, roadmap: Process, network: Network, architecture: Architecture,
  code: Snippet, diff: Snippet, terminal: Snippet };

export function Library(props) {
  const { title, template, subtitle, accent, time, progress } = props;
  // Stagger by 55 ms, capped for dense charts. Compress the entrance on
  // short clips so the final geometry holds for at least half the shot.
  const enter = (i = 0) => {
    const delay = Math.min(i * .055, .44);
    return interpolate(Math.max(time, progress * 2.2), [delay, delay + .63], [0, 1],
      { easing, extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  };
  if (['quote', 'chapter', 'definition', 'formula'].includes(template)) return <Editorial {...props} enter={enter} />;
  const View = diagrams[template] ?? Graphics;
  return <div style={{ position: 'absolute', left: 120, top: 66, width: 1680 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 20, marginBottom: 22 }}>
      <div style={{ height: 6, background: accent, width: 58 + 104 * enter() }} />
      <div style={{ height: 1, background: '#ffffff33', flex: 1 }} />
    </div>
    <Fit width={1680} maxHeight={102} maxSize={82} style={{ ...head, ...rise(enter()) }}>{title}</Fit>
    {subtitle && <Fit width={1680} maxHeight={79} maxSize={37}
      style={{ ...body, marginTop: 12, ...rise(enter(1)) }}>{subtitle}</Fit>}
    <div style={{ position: 'absolute', width: 1680, height: 584, top: 233 }}>
      <View {...props} enter={enter} />
    </div>
  </div>;
}
