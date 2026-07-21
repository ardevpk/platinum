// THE Platinum logo — the landing-header mark, extracted as the one shared
// component. Flat square + PLATINUM in JetBrains Mono, 12px, 0.22em tracking,
// weight 400. Used by the landing, docs, dashboard, admin, cli-auth, and
// legal pages — never hand-roll a wordmark again; import this. The square
// rides the existing .logo-mark class (globals.css) so every surface's
// light-theme flip keeps working; text inherits the surrounding color.

export default function PtLogo({ suffix }: { suffix?: string }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
      <span className="logo-mark" aria-hidden style={{ width: 12, height: 12, flexShrink: 0 }} />
      <span
        style={{
          fontFamily: "var(--font-jetbrains), var(--font-mono), 'JetBrains Mono', ui-monospace, Menlo, monospace",
          fontSize: 12,
          letterSpacing: '0.22em',
          fontWeight: 400,
          lineHeight: 1,
          color: 'inherit',
          whiteSpace: 'nowrap',
        }}
      >
        PLATINUM{suffix ? ` ${suffix}` : ''}
      </span>
    </span>
  );
}
