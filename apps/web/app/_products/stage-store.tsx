'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

type Playback = 'scroll' | 'playing' | 'paused';
type StageState = {
  selected: number;
  preview: number | null;
  playback: Playback;
  select: (step: number) => void;
  previewStep: (step: number | null) => void;
  toggle: () => void;
  advance: () => void;
};

const StageContext = createContext<StageState | null>(null);

export function StageProvider({ count, children }: { count: number; children: ReactNode }) {
  const [state, setState] = useState<{ selected: number; playback: Playback }>({ selected: 0, playback: 'scroll' });
  const [preview, previewStep] = useState<number | null>(null);

  useEffect(() => {
    let lastY = window.scrollY;
    function sync(scrolled: boolean) {
      const range = document.documentElement.scrollHeight - window.innerHeight;
      const progress = range > 0 ? window.scrollY / range : 0;
      const selected = Math.max(0, Math.min(count - 1, Math.floor(progress * count)));
      setState(current => {
        if (!scrolled && current.playback !== 'scroll') return current;
        if (current.playback === 'scroll' && current.selected === selected) return current;
        return { selected, playback: 'scroll' };
      });
      if (scrolled) previewStep(null);
    }
    function onScroll() {
      if (window.scrollY === lastY) return;
      lastY = window.scrollY;
      sync(true);
    }
    const observer = new ResizeObserver(() => sync(false));
    observer.observe(document.documentElement);
    const onResize = () => sync(false);
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    sync(false);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
    };
  }, [count]);

  return (
    <StageContext.Provider value={{
      ...state, preview, previewStep,
      select(selected) {
        setState({ selected, playback: 'paused' });
        previewStep(null);
      },
      toggle() {
        setState(current => ({ ...current, playback: current.playback === 'playing' ? 'paused' : 'playing' }));
      },
      advance() {
        setState(current => current.playback === 'playing'
          ? { ...current, selected: (current.selected + 1) % count } : current);
      },
    }}>
      {children}
    </StageContext.Provider>
  );
}

export function useStage() {
  const stage = useContext(StageContext);
  if (!stage) throw new Error('Product animation requires a StageProvider');
  return stage;
}
