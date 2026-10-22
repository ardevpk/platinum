// Hero A's backdrop: the violet grain field with a lattice of face-centred
// marks drawn over it, most of them dim, a scattered few lit — the fleet as a
// field of identical cells. Pure SVG over a grain plate; no WebGL.

import Plate from '../../_kit/plate';

const COLS = 14, ROWS = 9, STEP = 56, SIDE = 18;

// deterministic "lit" cells so server and client agree
const lit = (c: number, r: number) => ((c * 73 + r * 151) % 13) === 0;

export default function MarkField() {
  const k = SIDE / 6, o = (SIDE - k) / 2;
  return (
    <div className="mf" aria-hidden>
      <div className="mf-grain"><Plate gen="grain" seed={21} accent="#8b7bff" animate={false} /></div>
      <svg className="mf-marks" viewBox={`0 0 ${COLS * STEP} ${ROWS * STEP}`} preserveAspectRatio="xMidYMid slice">
        {Array.from({ length: COLS * ROWS }, (_, i) => {
          const c = i % COLS, r = Math.floor(i / COLS);
          const x = c * STEP + (STEP - SIDE) / 2, y = r * STEP + (STEP - SIDE) / 2;
          const on = lit(c, r);
          return (
            <path key={i} fillRule="evenodd" fill={on ? '#8b7bff' : '#e8e8ec'} opacity={on ? 0.95 : 0.2}
              d={`M${x} ${y}h${SIDE}v${SIDE}h-${SIDE}Z M${x + o} ${y + o}v${k}h${k}v-${k}Z`} />
          );
        })}
      </svg>
    </div>
  );
}
