// Platinum skin for Scalar. We keep Scalar's curated `default` theme (it owns
// the spacing, shadows, type scale that make it look good) and only repaint:
// the deep-black platinum surfaces, a purple accent, brighter text for contrast,
// and JetBrains Mono for code (prose stays on Scalar's Inter — forcing mono
// everywhere is what made it read like a flat terminal). Sharp-ish small radius
// nods to the landing without the harshness of pure 0.

export const PLATINUM_CSS = `
:root {
  --scalar-font-code: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  --scalar-radius: 3px;
  --scalar-radius-lg: 4px;
  --scalar-radius-xl: 6px;
}
.dark-mode {
  --scalar-background-1: #0b0b0e;
  --scalar-background-2: #111115;
  --scalar-background-3: #1a1a20;
  --scalar-background-accent: #a78bfa1f;
  --scalar-border-color: #26262d;

  --scalar-color-1: #f2f2f5;
  --scalar-color-2: #b6b6be;
  --scalar-color-3: #74747c;
  --scalar-color-accent: #b9a3ff;
  --scalar-color-disabled: #3c3c42;

  --scalar-button-1: #f4f4f7;
  --scalar-button-1-color: #0a0a0c;
  --scalar-button-1-hover: #ffffff;

  --scalar-sidebar-background-1: #0a0a0d;
  --scalar-sidebar-color-1: #d6d6dc;
  --scalar-sidebar-color-2: #8a8a92;
  --scalar-sidebar-border-color: #1b1b20;
  --scalar-sidebar-item-hover-background: #18181d;
  --scalar-sidebar-item-hover-color: #ffffff;
  --scalar-sidebar-item-active-background: #18181d;
  --scalar-sidebar-color-active: #ffffff;
  --scalar-sidebar-search-background: #111115;
  --scalar-sidebar-search-border-color: #26262d;
  --scalar-sidebar-search-color: #8a8a92;

  /* HTTP method + status accents */
  --scalar-color-green: #6fcf97;
  --scalar-color-red: #eb6f6f;
  --scalar-color-yellow: #e0c068;
  --scalar-color-blue: #6aa8f0;
  --scalar-color-orange: #e09b5a;
  --scalar-color-purple: #b9a3ff;
}

/* a little extra polish: purple active rail in the sidebar, tighter headings */
.dark-mode .t-doc__sidebar .sidebar-group-item__folder.active-item,
.dark-mode .t-doc__sidebar a.active-item {
  box-shadow: inset 2px 0 0 0 var(--scalar-color-accent);
}
.dark-mode h1, .dark-mode h2 { letter-spacing: -0.015em; }
`;
