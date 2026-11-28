'use client';

import { useEffect, useRef } from 'react';
import { createStage } from './scenes';
import type { ProductSlug } from '../products';

type Inputs = { step: number; still: boolean; paused: boolean };

export default function StageCanvas({ slug, step, still, paused }: Inputs & { slug: ProductSlug }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const input = useRef({ step, still, paused });
  const wakeRef = useRef<() => void>(() => {});

  useEffect(() => {
    input.current = { step, still, paused };
    wakeRef.current();
  }, [step, still, paused]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const canvas = document.createElement('canvas');
    const stage = createStage(canvas, slug);
    mount.append(canvas);
    let visible = true, lost = false, frozen = false;
    let frame = 0, last = 0;
    let previous = input.current;
    // Seat the initially presented part as the visitor arrives.
    stage.rig.pose(input.current.still || input.current.paused ? input.current.step : -1, 0, true);

    function wake() {
      if (!frame && visible && !document.hidden && !lost) frame = requestAnimationFrame(draw);
    }
    function stop() {
      cancelAnimationFrame(frame);
      frame = last = 0;
    }
    function draw(now: number) {
      frame = 0;
      const dt = last ? Math.min((now - last) / 1000, .075) : 1 / 60;
      const current = input.current;
      if (current.step !== previous.step || !current.paused) frozen = false;
      else if (!previous.paused && current.paused) frozen = true;
      previous = current;
      const moving = (!frozen || current.still) && stage.rig.pose(current.step, dt, current.still);
      stage.render();
      canvas.dataset.drawn = '';
      last = moving ? now : 0;
      if (moving) wake();
    }
    function resize() {
      if (!mount) return;
      stage.resize(Math.max(1, mount.clientWidth), Math.max(1, mount.clientHeight), Math.min(devicePixelRatio, 2));
      wake();
    }
    function lose(event: Event) {
      event.preventDefault();
      lost = true;
      delete canvas.dataset.drawn;
      stop();
    }
    function restore() { lost = false; wake(); }
    function visibility() { if (document.hidden) stop(); else wake(); }

    wakeRef.current = wake;
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) wake(); else stop();
    });
    io.observe(mount);
    document.addEventListener('visibilitychange', visibility);
    canvas.addEventListener('webglcontextlost', lose);
    canvas.addEventListener('webglcontextrestored', restore);
    resize();
    return () => {
      stop();
      wakeRef.current = () => {};
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', visibility);
      canvas.removeEventListener('webglcontextlost', lose);
      canvas.removeEventListener('webglcontextrestored', restore);
      stage.dispose();
      canvas.remove();
    };
  }, [slug]);

  return <div ref={mountRef} className="ps-canvas" />;
}
