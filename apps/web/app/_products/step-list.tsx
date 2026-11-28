'use client';

import { useStage } from './stage-store';
import type { Step } from './products';

export default function StepList({ steps }: { steps: Step[] }) {
  const { preview, selected, previewStep, select } = useStage();
  const shown = preview ?? selected;

  return (
    <ol className="ps-steps">
      {steps.map((step, index) => (
        <li key={step.label}>
          <button
            type="button"
            className="ps-row"
            aria-current={index === shown ? 'step' : undefined}
            aria-controls="product-animation"
            onPointerMove={(event) => { if (event.pointerType === 'mouse') previewStep(index); }}
            onPointerLeave={() => previewStep(null)}
            onClick={() => select(index)}
          >
            <span className="ps-row-index tabular-nums" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
            <span>
              <strong>{step.label}</strong>
              <span className="ps-row-detail">{step.detail}</span>
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}
