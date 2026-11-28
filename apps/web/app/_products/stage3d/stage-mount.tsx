'use client';

import dynamic from 'next/dynamic';
import WebGLOnly from '../../_landing/webgl-only';
import { Scene } from '../stage-scenes';
import type { ProductSlug } from '../products';

// Keep a complete illustration in place while Three.js loads and if the context is lost.
const StageCanvas = dynamic(() => import('./stage-canvas'), { ssr: false });

export default function StageMount({ slug, step, still, paused }: { slug: ProductSlug; step: number; still: boolean; paused: boolean }) {
  return (
    <div className="ps-art" aria-hidden="true">
      <Scene slug={slug} step={step} />
      <WebGLOnly>
        <StageCanvas slug={slug} step={step} still={still} paused={paused} />
      </WebGLOnly>
    </div>
  );
}
