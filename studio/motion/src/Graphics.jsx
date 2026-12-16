import React from 'react';
import { Fit } from './Fit.jsx';

const text = { lineHeight: 1.14, fontWeight: 530, letterSpacing: '-0.02em' };
const muted = '#bfcede';
const rule = '1px solid #dfeeff38';
const valueStyle = { ...text, fontWeight: 700, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.035em' };
const center = { display: 'flex', flexDirection: 'column', justifyContent: 'center' };
// Keep supplied precision, including small nonzero values.
const format = value => String(value).replace('.', ',').replace('-', '−');
const fade = t => ({ opacity: .53 + .47 * t, transform: 'translateY(' + 12 * (1 - t) + 'px)' });
const withUnit = (value, unit) => format(value) + (unit ? '\u2009' + unit : '');

function Metric({ data, unit, accent, enter, time }) {
  const count = data.length;
  const w = 1680 / count;
  return <div style={{ display: 'flex', height: '100%' }}>
    {data.map(({ value, label }, i) => <div key={i} style={{ ...center, position: 'relative', width: w,
      paddingLeft: i ? 64 : 0, borderLeft: i ? rule : 'none' }}>
      {count === 1 && <svg width="1680" height="584" style={{ position: 'absolute' }}>
        {Array.from({ length: 16 }, (_, n) => <circle key={n} r={128 + n * 32}
          cx={1510 + 24 * Math.sin(time * .62)} cy={292} fill="none" stroke={accent}
          strokeWidth="2" opacity={.32 - n * .02} />)}
      </svg>}
      <Fit width={w - 96} maxSize={count === 1 ? 264 : 166} maxHeight={300}
        style={{ ...valueStyle, ...fade(enter(i * 3)), whiteSpace: 'nowrap', color: i ? '#fff' : accent }}>
        {withUnit(value, unit)}</Fit>
      <Fit width={w - 96} maxHeight={156} maxSize={58} style={{ ...text, ...fade(enter(2 + i * 3)), marginTop: 26 }}>{label}</Fit>
    </div>)}
  </div>;
}

function Selection({ template, data, unit, accent, enter }) {
  const funnel = template === 'funnel';
  const step = 584 / data.length, total = data[0].value;
  return data.map(({ value, label }, i) => {
    const t = enter(i * 2);
    const width = total ? 980 * (value / total) : 0;
    const excluded = i ? data[i - 1].value - value : 0;
    const y = i * step;
    if (funnel) return <div key={i} style={{ display: 'flex', position: 'absolute', top: y, alignItems: 'center',
      height: step, width: 1680, borderBottom: rule, ...fade(t) }}>
      <div style={{ width: 980, display: 'flex', justifyContent: 'center' }}>
        <div style={{ width, height: step * .71, background: 'linear-gradient(95deg,' + accent + '99,' + accent + ')' }} />
      </div>
      <Fit width={350} maxSize={41} maxHeight={step - 14} style={{ ...text, marginLeft: 52 }}>{label}</Fit>
      <Fit width={274} maxSize={58} maxHeight={step - 14} style={{ ...valueStyle, marginLeft: 24, textAlign: 'right' }}>
        {withUnit(value, unit)}</Fit>
    </div>;
    return <React.Fragment key={i}>
      {i > 0 && <div style={{ position: 'absolute', top: y - 28, left: 1032, width: 648, display: 'flex',
        alignItems: 'center', opacity: .5 + .5 * t }}>
        <div style={{ width: 112, borderTop: '3px solid ' + accent }} />
        <Fit width={500} maxSize={37} maxHeight={56} style={{ ...text, marginLeft: 28, color: muted }}>
          {'Исключено\u2002' + format(excluded)}</Fit>
      </div>}
      <div style={{ position: 'absolute', left: 0, top: y + step * .09, display: 'flex', alignItems: 'center',
        height: step * .82, width: 1072, background: i === data.length - 1 ? accent + '25' : '#ffffff0d',
        borderLeft: '5px solid ' + accent, opacity: .55 + .45 * t }}>
        <Fit width={648} maxSize={47} maxHeight={step * .76} style={{ ...text, marginLeft: 42 }}>{label}</Fit>
        <Fit width={278} maxSize={62} maxHeight={step * .76}
          style={{ ...valueStyle, marginLeft: 32, color: accent, textAlign: 'right' }}>{format(value)}</Fit>
      </div>
      {i > 0 && <svg width="52" height="54" style={{ position: 'absolute', top: y - 27, left: 1006 }}>
        <path d="M26 0 V51 M15 40 L26 51 L37 40" fill="none" stroke={accent} strokeWidth="3" />
      </svg>}
    </React.Fragment>;
  });
}

function Table({ template, rows, columns, cells, accent, enter }) {
  const values = cells.flat();
  const heat = template === 'heatmap';
  const min = heat ? Math.min(...values) : 0, max = heat ? Math.max(...values) : 0;
  const width = 1312 / columns.length, height = 480 / rows.length;
  return <>
    <div style={{ display: 'flex', marginLeft: 368, alignItems: 'center', height: 104 }}>
      {columns.map((name, i) => <Fit key={i} width={width - 20} maxSize={38} maxHeight={96}
        style={{ ...text, textAlign: 'center', color: muted, margin: '0 10px' }}>{name}</Fit>)}
    </div>
    {rows.map((label, r) => <div key={r} style={{ display: 'flex', height, alignItems: 'center',
      borderTop: heat ? 'none' : rule, ...fade(enter(r)) }}>
      <Fit width={334} maxHeight={height - 12} maxSize={42} style={{ ...text, marginRight: 34 }}>{label}</Fit>
      {cells[r].map((cell, c) => {
        const density = max === min ? .5 : (cell - min) / (max - min);
        const color = heat ? accent + Math.round(16 + 86 * density).toString(16) : (c % 2 ? '#ffffff08' : 'transparent');
        return <div key={c} style={{ ...center, alignItems: 'center', width: width - 6, height: height - 6,
          margin: 3, background: color, boxShadow: heat ? 'inset 0 0 0 1px #ffffff18' : undefined }}>
          <Fit width={width - 28} maxSize={heat ? 56 : 41} maxHeight={height - 16}
            style={{ ...(typeof cell === 'number' ? valueStyle : text), textAlign: 'center',
              textShadow: heat ? '0 1px 5px #061426aa' : 'none' }}>{typeof cell === 'number' ? format(cell) : cell}</Fit>
        </div>;
      })}
    </div>)}
  </>;
}

function extent(values) {
  const min = Math.min(...values), max = Math.max(...values);
  if (min !== max) return [min, max];
  // Flat series and coincident points must retain the same coordinate.
  const pad = Math.abs(min) || 1;
  return [min - pad, max + pad];
}

function Plot({ template, data, axes, accent, enter }) {
  const line = template === 'line';
  const [x0, x1] = extent(data.map((p, i) => line ? i : p.x));
  const [y0, y1] = extent(data.map(p => p.value));
  const points = data.map((p, i) => [
    190 + 666 * (((line ? i : p.x) - x0) / (x1 - x0)),
    436 - 344 * ((p.value - y0) / (y1 - y0)),
  ]);
  const row = Math.min(120, 512 / data.length);
  return <>
    <Fit width={900} maxHeight={55} maxSize={36} style={{ ...text, color: muted }}>{axes[1]}</Fit>
    <svg width="942" height="584" style={{ position: 'absolute', left: 0, top: 0 }}>
      {[0, 1, 2, 3, 4].map(i => <line key={i} x1={148} x2={901} y1={92 + i * 86} y2={92 + i * 86}
        stroke="#ffffff36" strokeWidth="2" />)}
      {line && <polyline points={points.map(pair => pair.join(',')).join(' ')} stroke={accent}
        fill="none" strokeWidth="6" strokeLinejoin="round" pathLength={1} strokeDasharray="1" strokeDashoffset={.76 * (1 - enter(2))} />}
      {points.map(([x, y], i) => <g key={i}>
        <circle cx={x} cy={y} r={15 + 8 * enter(i)} fill="#0b172a" stroke={accent} strokeWidth="3" />
        <text x={x} y={y + 9} fontWeight="650" fontSize="26" textAnchor="middle" fill="#ffffff">{i + 1}</text>
      </g>)}
    </svg>
    {[y1, y0].map((end, i) => <div key={i} style={{ position: 'absolute', top: 92 + i * 344 - 35,
      height: 70, ...center }}><Fit width={146} maxSize={29} maxHeight={70} style={text}>{format(end)}</Fit></div>)}
    {[x0, x1].map((end, i) => <div key={i} style={{ position: 'absolute', top: 480,
      left: i ? 512 : 130 }}><Fit width={382} maxSize={29} maxHeight={54}
      style={{ ...text, textAlign: i ? 'right' : 'left' }}>{line ? data[end].label : format(end)}</Fit></div>)}
    <div style={{ position: 'absolute', top: 546, left: 150 }}>
      <Fit width={746} maxHeight={38} maxSize={32} style={{ ...text, textAlign: 'center', color: muted }}>{axes[0]}</Fit>
    </div>
    <div style={{ ...center, height: 584, position: 'absolute', left: 986, top: 0 }}>
      {data.map(({ label, x, value }, i) => <div key={i} style={{ display: 'flex', alignItems: 'center', height: row,
        borderTop: rule, ...fade(enter(i)) }}>
        <div style={{ ...valueStyle, width: 55, fontSize: 33, color: accent }}>{i + 1}</div>
        <Fit width={355} maxSize={37} maxHeight={row - 6} style={text}>{label}</Fit>
        <Fit width={262} maxSize={35} maxHeight={row - 6} style={{ ...valueStyle, textAlign: 'right', marginLeft: 20 }}>
          {line ? format(value) : format(x) + ' / ' + format(value)}</Fit>
      </div>)}
    </div>
  </>;
}

const views = { kpi: Metric, comparison: Metric, prisma: Selection, funnel: Selection,
  heatmap: Table, matrix: Table, line: Plot, scatter: Plot };

export function Graphics(props) {
  const Chart = views[props.template];
  return <Chart {...props} />;
}
