// Platinum skin for Scalar. Keeps Scalar's curated `default` theme (spacing,
// type scale, shadows) and repaints it with the exact landing tokens from
// app/_landing/landing.css: deep-black platinum surfaces, hairline borders,
// off-white metallic text, purple used only as an accent — and the landing's
// signature sharp corners (radius 0, forced). Prose stays on Scalar's Inter;
// code is JetBrains Mono.

export const PLATINUM_CSS = `
:root {
  --scalar-font-code: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  --scalar-radius: 0px;
  --scalar-radius-lg: 0px;
  --scalar-radius-xl: 0px;
}
.dark-mode {
  /* surfaces — pt-950 / pt-900 / pt-850, hairline pt-800 */
  --scalar-background-1: #0a0a0c;
  --scalar-background-2: #0e0e11;
  --scalar-background-3: #16161a;
  --scalar-background-accent: #a78bfa1f;
  --scalar-border-color: #1e1e22;

  /* text — pt-100 / pt-300 / pt-600, purple accent */
  --scalar-color-1: #f4f4f7;
  --scalar-color-2: #c8c8ce;
  --scalar-color-3: #5e5e64;
  --scalar-color-accent: #a78bfa;
  --scalar-color-disabled: #3c3c42;

  /* off-white metallic primary button (pt-btn-primary) */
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

  /* HTTP method + status accents — kept muted to fit the palette */
  --scalar-color-green: #7ec99a;
  --scalar-color-red: #d98a8a;
  --scalar-color-yellow: #d6bd72;
  --scalar-color-blue: #8ab0e0;
  --scalar-color-orange: #d69a6a;
  --scalar-color-purple: #a78bfa;
}

/* sharp corners everywhere — the landing forces border-radius:0; do the same */
.scalar-app, .scalar-app *,
.scalar-api-reference, .scalar-api-reference *,
.scalar-api-client, .scalar-api-client * {
  border-radius: 0 !important;
}

/* purple active rail in the sidebar + tighter platinum headings */
.dark-mode .scalar-api-reference .sidebar a.active-item,
.dark-mode .scalar-api-reference .sidebar .active-item {
  box-shadow: inset 2px 0 0 0 var(--scalar-color-accent);
}
.dark-mode h1, .dark-mode h2 { letter-spacing: -0.015em; }
`;
