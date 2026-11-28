import { expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';
import { StageProvider, useStage } from '../app/_products/stage-store';

test('page scroll owns the walkthrough in both directions and takes over from manual playback', async () => {
  const window = new Window();
  const globals = { window, document: window.document, navigator: window.navigator,
    ResizeObserver: window.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]));
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const host = window.document.createElement('div');
  const root = createRoot(host);
  const height = window.innerHeight + 2000;
  Object.defineProperty(window.document.documentElement, 'scrollHeight', { value: height });
  let y = 900;
  Object.defineProperty(window, 'scrollY', { get: () => y });

  function Readout() {
    const { selected, playback, toggle } = useStage();
    return React.createElement('button', { onClick: toggle }, selected + ' ' + playback);
  }

  try {
    await act(async () => root.render(React.createElement(StageProvider, { count: 5 }, React.createElement(Readout))));
    expect(host.textContent).toBe('2 scroll');
    await act(async () => host.querySelector('button').click());
    expect(host.textContent).toBe('2 playing');
    for (const [offset, step] of [[1600, 4], [2010, 4], [1200, 3], [800, 2], [400, 1], [-1, 0]]) {
      y = offset;
      await act(async () => window.dispatchEvent(new window.Event('scroll')));
      expect(host.textContent).toBe(step + ' scroll');
    }
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    await window.happyDOM.abort();
  }
});
