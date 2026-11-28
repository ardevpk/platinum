'use client';

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { PauseIcon, PlayIcon } from '@phosphor-icons/react';
import StageMount from './stage3d/stage-mount';
import { useStage } from './stage-store';
import type { ProductSlug, Step } from './products';

const motionQuery = '(prefers-reduced-motion: reduce)';
const subscribeMotion = (change: () => void) => {
  const media = window.matchMedia(motionQuery);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
};

export default function ProductStage({ slug, name, steps, header }: {
  slug: ProductSlug; name: string; steps: Step[]; header: ReactNode;
}) {
  const { selected, preview, playback, select, toggle, advance } = useStage();
  const reduced = useSyncExternalStore(subscribeMotion, () => window.matchMedia(motionQuery).matches, () => true);
  const [visible, setVisible] = useState(false);
  const [keyboardReading, setKeyboardReading] = useState(false);
  const root = useRef<HTMLElement>(null);
  const captionId = useId();

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    let inView = !('IntersectionObserver' in window);
    const update = () => setVisible(inView && !document.hidden);
    const observer = inView ? null : new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      update();
    }, { threshold: .12 });
    observer?.observe(element);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  const shown = preview ?? selected;
  const playing = playback === 'playing';
  const running = !reduced && playing && visible && !keyboardReading && preview === null;

  return (
    <aside ref={root} id="product-animation" className="ps-stage" aria-label={`${name} walkthrough`}>
      {header}
      <StageMount slug={slug} step={shown} still={reduced} paused={playback === 'paused'} />

      <div className="ps-player">
        <div className="ps-caption">
          {steps.map((step, index) => (
            <div key={step.label} className="ps-caption-panel" data-shown={index === shown || undefined} aria-hidden={index !== shown}>
              <span className="ps-caption-title">{step.label}</span>
              <span id={`${captionId}-${index}`} className="ps-caption-text">{step.caption}</span>
            </div>
          ))}
        </div>
        <div className="ps-controls"
          onFocus={(event) => {
            if (event.target.matches(':focus-visible') && event.target !== event.currentTarget.lastElementChild) {
              setKeyboardReading(true);
            }
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget) || event.relatedTarget === event.currentTarget.lastElementChild) {
              setKeyboardReading(false);
            }
          }}
        >
          <ol className="ps-rail" aria-label="Walkthrough steps">
            {steps.map((step, index) => (
              <li key={step.label}>
                <button type="button" aria-label={step.label} aria-describedby={`${captionId}-${index}`}
                  aria-current={index === shown ? 'step' : undefined}
                  onClick={() => select(index)}>
                  <span className="ps-track" aria-hidden="true">
                    {index === selected && playback !== 'scroll' && !reduced && (
                      <span
                        className="ps-progress"
                        style={{ animationDuration: `${step.ms}ms`, animationPlayState: running ? 'running' : 'paused' }}
                        onAnimationEnd={() => { if (running) advance(); }}
                      />
                    )}
                  </span>
                  <span className="ps-rail-label" aria-hidden="true">{step.label}</span>
                </button>
              </li>
            ))}
          </ol>
          <button type="button" className="ps-toggle" aria-label={playing ? 'Pause walkthrough' : 'Play walkthrough'} onClick={toggle}>
            {playing ? <PauseIcon size={17} weight="fill" /> : <PlayIcon size={17} weight="fill" />}
          </button>
        </div>
      </div>
    </aside>
  );
}
