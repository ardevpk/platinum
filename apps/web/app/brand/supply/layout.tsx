import type { Metadata } from 'next';
import SupplyShell from './store';

export const metadata: Metadata = {
  title: { default: 'Supply', template: '%s — Platinum Supply' },
  description: 'PLATINUM Supply, drop 001: garments and objects printed from the Platinum image system.',
  robots: { index: false },
};

export default function SupplyLayout({ children }: { children: React.ReactNode }) {
  return <SupplyShell>{children}</SupplyShell>;
}
