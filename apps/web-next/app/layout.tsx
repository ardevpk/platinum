import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Inter } from "next/font/google";
import "./globals.css";

const jetbrains = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["300", "400", "500", "600"],
  variable: "--font-jetbrains",
  display: "swap",
});

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-inter",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Platinum — hardware-isolated sandboxes for AI agents",
  description:
    "Bare-metal sandbox cloud for AI agents. Cloud Hypervisor microVM per sandbox. 14ms warm-start. E2B + Daytona drop-in. Apache 2.0, self-hostable.",
  icons: {
    icon:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Ctext y='20' font-size='20' font-family='monospace' fill='%23a78bfa'%3E%E2%AC%A2%3C/text%3E%3C/svg%3E",
    apple:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' fill='%230a0a0a'/%3E%3Ctext y='19' x='2' font-size='20' font-family='monospace' fill='%23a78bfa'%3E%E2%AC%A2%3C/text%3E%3C/svg%3E",
  },
  openGraph: {
    title: "Platinum — hardware-isolated sandboxes",
    description:
      "One Cloud Hypervisor microVM per sandbox. KVM-backed. 14ms warm-start. Drop-in for the E2B and Daytona SDKs.",
    type: "website",
    url: "https://platinum.com/",
    images: ["/aec-cover.png"],
  },
  twitter: {
    card: "summary_large_image",
    title: "Platinum — hardware-isolated sandboxes for AI agents",
    description: "Apache 2.0 · self-hostable · 14ms warm-start",
    images: ["/aec-cover.png"],
  },
};

export const viewport: Viewport = {
  themeColor: "#0a0a0a",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${jetbrains.variable} ${inter.variable}`}>
      <body className="min-h-screen">{children}</body>
    </html>
  );
}
