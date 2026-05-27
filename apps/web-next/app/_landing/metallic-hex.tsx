'use client';

// Metallic hexagon — SVG-only stand-in for the eventual WebGL piece.
//
// Why SVG: ~600KB Three.js + a Turbopack compile of a real PBR scene is
// a memory tax we can't afford on landing-load. SVG with feSpecularLighting
// renders a believable beveled platinum face on the GPU for free.
//
// Effects layered (back to front):
//   1. Vignette glow behind the shape (purple-tinted, very faint).
//   2. Side facet (offset hex, dark) — gives axonometric extrusion depth.
//   3. Front facet — multi-stop platinum gradient, chamfered via stroke.
//   4. SVG specular lighting — a moving point-light highlights the bevel.
//   5. Grain overlay — micro-scratch texture for the "real metal" feel.
//   6. Optional mouse parallax — gentle ±3° tilt on cursor move.

import { useEffect, useRef } from 'react';

export default function MetallicHex() {
  const stageRef = useRef<HTMLDivElement>(null);

  // Subtle mouse parallax. Desktop only — touch devices skip.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    if (window.matchMedia('(hover: none)').matches) return;

    let raf = 0;
    let targetRx = 0, targetRy = 0;
    let rx = 0, ry = 0;

    const onMove = (e: MouseEvent) => {
      const r = stage.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top  + r.height / 2;
      // ±3° tilt depending on how far the cursor sits from the centre.
      targetRy = ((e.clientX - cx) / r.width)  *  6;
      targetRx = ((e.clientY - cy) / r.height) * -6;
    };
    const tick = () => {
      rx += (targetRx - rx) * 0.08;
      ry += (targetRy - ry) * 0.08;
      stage.style.setProperty('--pt-hex-rx', `${rx.toFixed(2)}deg`);
      stage.style.setProperty('--pt-hex-ry', `${ry.toFixed(2)}deg`);
      raf = requestAnimationFrame(tick);
    };

    window.addEventListener('mousemove', onMove);
    raf = requestAnimationFrame(tick);
    return () => { window.removeEventListener('mousemove', onMove); cancelAnimationFrame(raf); };
  }, []);

  return (
    <div ref={stageRef} className="pt-hex-stage pt-vignette" style={hexStageStyle as any}>
      <div className="pt-hex-tilt" style={hexTiltStyle as any}>
        <svg viewBox="0 0 400 400" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
          <defs>
            {/* main platinum gradient — sheen from top-left to bottom-right */}
            <linearGradient id="pt-metal-fill" x1="0.1" y1="0" x2="0.9" y2="1">
              <stop offset="0%"   stopColor="#fafafb" />
              <stop offset="22%"  stopColor="#d4d4d8" />
              <stop offset="48%"  stopColor="#7e7e84" />
              <stop offset="58%"  stopColor="#1f1f24" />
              <stop offset="74%"  stopColor="#7e7e84" />
              <stop offset="100%" stopColor="#e4e4e8" />
            </linearGradient>

            {/* darker fill for the offset "side" facet — fakes extrusion */}
            <linearGradient id="pt-side-fill" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%"   stopColor="#1a1a1e" />
              <stop offset="100%" stopColor="#08080a" />
            </linearGradient>

            {/* purple inner glow — single tiny moment of brand colour */}
            <radialGradient id="pt-purple-glow" cx="0.32" cy="0.34" r="0.55">
              <stop offset="0%"   stopColor="#a78bfa" stopOpacity="0.35" />
              <stop offset="60%"  stopColor="#a78bfa" stopOpacity="0" />
            </radialGradient>

            {/* specular lighting filter — gives a moving highlight along the
                bevel as the hex tilts. surfaceScale controls bevel depth. */}
            <filter id="pt-bevel" x="-5%" y="-5%" width="110%" height="110%">
              <feGaussianBlur in="SourceAlpha" stdDeviation="3" result="blur" />
              <feSpecularLighting in="blur" surfaceScale="6" specularConstant="0.9"
                                  specularExponent="22" lightingColor="#ffffff" result="spec">
                <fePointLight x="120" y="60" z="220">
                  <animate attributeName="x" values="100;260;100" dur="8s" repeatCount="indefinite" />
                </fePointLight>
              </feSpecularLighting>
              <feComposite in="spec" in2="SourceAlpha" operator="in" result="specClipped" />
              <feMerge>
                <feMergeNode in="SourceGraphic" />
                <feMergeNode in="specClipped" />
              </feMerge>
            </filter>

            {/* the brand hexagon path — flat-top orientation, ~150 unit radius
                centred at (200, 200). Defined once so all layers reference it. */}
            <polygon id="pt-hex-shape" points="
              200,60
              330,135
              330,265
              200,340
              70,265
              70,135
            " />
          </defs>

          {/* (2) side facet — offset down-right, darker */}
          <g transform="translate(14, 22)">
            <use href="#pt-hex-shape" fill="url(#pt-side-fill)" />
          </g>

          {/* (3) front facet with bevel filter applied */}
          <g filter="url(#pt-bevel)">
            <use href="#pt-hex-shape" fill="url(#pt-metal-fill)"
                 stroke="#fafafb" strokeOpacity="0.35" strokeWidth="0.75" />
          </g>

          {/* (3b) chamfer — a thin lighter inner stroke catches edge light */}
          <use href="#pt-hex-shape"
               fill="none" stroke="#ffffff" strokeOpacity="0.12" strokeWidth="1"
               transform="translate(0,0) scale(0.985)"
               style={{ transformOrigin: '200px 200px' }} />

          {/* (3c) purple inner glow — the one accent moment */}
          <use href="#pt-hex-shape" fill="url(#pt-purple-glow)" opacity="0.7" />

          {/* (4) brand mark — a recessed ⬢ in the centre, low contrast */}
          <text x="200" y="230" textAnchor="middle"
                fontFamily="ui-monospace, Menlo, monospace"
                fontSize="120" fill="#0a0a0c" fillOpacity="0.55"
                style={{ pointerEvents: 'none' }}>⬢</text>
        </svg>

        {/* (5) grain overlay — sits over the svg, mix-blend-mode overlay */}
        <div className="pt-grain" style={grainStyle as any} />
      </div>
    </div>
  );
}

const hexStageStyle = {
  position: 'relative',
  width: '100%',
  flex: '1 1 auto',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  perspective: '1200px',
  ['--pt-hex-rx' as any]: '0deg',
  ['--pt-hex-ry' as any]: '0deg',
} as const;

const hexTiltStyle = {
  position: 'relative',
  width: 'min(78%, 460px)',
  aspectRatio: '1 / 1',
  transform: 'rotateX(var(--pt-hex-rx)) rotateY(var(--pt-hex-ry))',
  transformStyle: 'preserve-3d',
  willChange: 'transform',
} as const;

const grainStyle = {
  position: 'absolute',
  inset: 0,
  zIndex: 2,
} as const;
