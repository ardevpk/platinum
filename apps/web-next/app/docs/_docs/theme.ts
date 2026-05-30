// Platinum theme for Scalar — maps Scalar's CSS variables onto the same
// palette + mono type + sharp edges as the landing (apps/web-next/app/_landing
// /landing.css). Passed via `customCss`; `theme: 'none'` so only this controls
// appearance. JetBrains Mono comes from Scalar's default-fonts CDN
// (withDefaultFonts: true) so we don't ship a webfont here.

export const PLATINUM_CSS = `
:root {
  --scalar-font: 'JetBrains Mono', ui-monospace, Menlo, monospace;
  --scalar-font-code: 'JetBrains Mono', ui-monospace, Menlo, monospace;
  --scalar-radius: 0px;
  --scalar-radius-lg: 0px;
  --scalar-radius-xl: 0px;
  --scalar-border-width: 1px;
}
.dark-mode {
  --scalar-background-1: #0a0a0c;
  --scalar-background-2: #0e0e11;
  --scalar-background-3: #16161a;
  --scalar-background-accent: #a78bfa1f;
  --scalar-border-color: #1e1e22;

  --scalar-color-1: #e8e8ec;
  --scalar-color-2: #a8a8af;
  --scalar-color-3: #5e5e64;
  --scalar-color-accent: #a78bfa;
  --scalar-color-disabled: #3c3c42;

  --scalar-button-1: #f4f4f7;
  --scalar-button-1-color: #0a0a0c;
  --scalar-button-1-hover: #ffffff;

  --scalar-sidebar-background-1: #0a0a0c;
  --scalar-sidebar-color-1: #c8c8ce;
  --scalar-sidebar-color-2: #86868d;
  --scalar-sidebar-border-color: #1e1e22;
  --scalar-sidebar-item-hover-background: #16161a;
  --scalar-sidebar-item-hover-color: #f4f4f7;
  --scalar-sidebar-item-active-background: #16161a;
  --scalar-sidebar-color-active: #f4f4f7;
  --scalar-sidebar-search-background: #0e0e11;
  --scalar-sidebar-search-border-color: #1e1e22;
  --scalar-sidebar-search-color: #86868d;

  /* HTTP method + status accents — keep them legible on the deep bg */
  --scalar-color-green: #7ee0a8;
  --scalar-color-red: #f08a8a;
  --scalar-color-yellow: #e8c97e;
  --scalar-color-blue: #8ab4f0;
  --scalar-color-orange: #e8a87e;
  --scalar-color-purple: #a78bfa;
}
/* sharp, hairline wordmark block to echo the landing */
.dark-mode .scalar-api-reference { letter-spacing: -0.01em; }
`;
