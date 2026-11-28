import type { ProductSlug } from './products';

// The orthographic frame is identical to the live stage at any aspect ratio.
export function Scene({ slug, step }: { slug: ProductSlug; step: number }) {
  return (
    <svg className="ps-fallback" viewBox="0 0 906 636" aria-hidden="true">
      <image href={`/product-art/${slug}-${step}.webp`} width="906" height="636" />
    </svg>
  );
}
