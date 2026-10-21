import type { Metadata } from 'next';
import SupplyShell from './store';

export const metadata: Metadata = {
  title: { default: 'Supply', template: '%s — Platinum Supply' },
  description: 'PLATINUM Supply, drop 002 "Sandbox Program": garments and objects drawn from the Platinum compute unit, launch and swarm.',
  robots: { index: false },
};

export default function SupplyLayout({ children }: { children: React.ReactNode }) {
  return <SupplyShell>{children}</SupplyShell>;
}
