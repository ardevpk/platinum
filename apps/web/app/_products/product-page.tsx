import '../_landing/landing.css';
import './products.css';
import type { Metadata } from 'next';
import LandingNav from '../_landing/landing-nav';
import ThemeToggle from '../_landing/theme-toggle';
import BrandMenu from '@/components/brand-menu';
import { highlight } from '../_landing/highlight';
import { hasPosts } from '@/lib/blog-source';
import { OG_PRODUCTS, ogProductImage } from '@/lib/og-copy';
import { PRODUCTS, START } from '@/lib/site-nav';
import { VOXELS } from '../design-system/voxels';
import ProductStage from './product-stage';
import ProductCode from './product-code';
import StepList from './step-list';
import { StageProvider } from './stage-store';
import { PRODUCT_PAGES, type ProductSlug } from './products';

export function productMetadata(slug: ProductSlug): Metadata {
  const og = OG_PRODUCTS.find((p) => p.slug === slug)!;
  const title = `Platinum ${og.name}`;
  return {
    title,
    description: og.line,
    alternates: { canonical: `/${slug}` },
    openGraph: { title, description: og.line, images: [ogProductImage(og)] },
    twitter: { card: 'summary_large_image', title, description: og.line, images: [ogProductImage(og).url] },
  };
}

export default async function ProductPage({ slug }: { slug: ProductSlug }) {
  const product = PRODUCT_PAGES[slug];
  const { name, headline, lede, steps, code, stats, features, docs, docsLabel } = product;
  const html = await highlight(code.text, code.lang);

  return (
    <div className="landing-root pt-site ps-page">
      <a href="#main" className="pt-site-skip">Skip to content</a>
      <LandingNav blog={hasPosts} current product={slug} />
      <StageProvider count={steps.length}>
        <main className="ps-layout">
          <section id="main" className="ps-hero ps-column" tabIndex={-1}>
            <p className="ps-product-name">{name}</p>
            <h1>{headline}</h1>
            <p className="ps-lede">{lede}</p>
            <div className="ps-actions">
              <a href={START.href} className="pt-btn-primary">{START.label}</a>
              <a href={docs} className="ps-text-link">{docsLabel}</a>
            </div>
          </section>

          <ProductStage slug={slug} name={name} steps={steps} header={
            <div className="ps-stage-header"><BrandMenu style={{ color: 'var(--pt-100)' }} /></div>
          } />

          <div className="ps-content ps-column">
            <section id="quickstart" className="ps-quickstart" aria-label={`${name} quickstart`}>
              <ProductCode html={html} text={code.text} label={code.label} />
            </section>

            <section id="how" className="ps-section">
              <h2>How it works</h2>
              <StepList steps={steps} />
            </section>

            <section id="numbers" className="ps-section">
              <h2>{product.measurementHeading}</h2>
              <dl className="ps-stats">
                {stats.map((stat) => (
                  <div key={stat.what} className="ps-stat">
                    <dt>{stat.what}</dt>
                    <dd>
                      <span className="ps-stat-value tabular-nums">{stat.value}</span>
                      <details className="ps-receipt">
                        <summary>{stat.where}</summary>
                        <p>{stat.method}</p>
                      </details>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>

            <section id="features" className="ps-section">
              <h2>{product.featuresHeading}</h2>
              <dl className="ps-features">
                {features.map(({ title, body }) => (
                  <div key={title}>
                    <dt>{title}</dt>
                    <dd>{body}</dd>
                  </div>
                ))}
              </dl>
            </section>

            <section id="platform" className="ps-section">
              <h2>Other Platinum products</h2>
              <ul className="ps-related">
                {PRODUCTS.filter((item) => item.id !== slug).map((item) => (
                  <li key={item.id}>
                    <a href={item.href}>
                      <span className="ps-related-art pt-nf-art" aria-hidden="true">{VOXELS.find((v) => v.id === item.art)?.art}</span>
                      <span><strong>{item.label}</strong><span>{item.line}</span></span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>

            <section id="start" className="ps-section ps-start">
              <h2>Get started with {name.toLowerCase()}</h2>
              <div className="ps-actions">
                <a href={START.href} className="pt-btn-primary">{START.label}</a>
                <a href="/contact" className="ps-text-link">Contact sales</a>
              </div>
            </section>

            <footer className="ps-footer">
              <div><a href="/privacy">Privacy</a><a href="/terms">Terms</a></div>
              <ThemeToggle />
            </footer>
          </div>
        </main>
      </StageProvider>
    </div>
  );
}
