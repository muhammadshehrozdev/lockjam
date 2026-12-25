import type { Metadata, Viewport } from "next";
import { Overpass, Overpass_Mono } from "next/font/google";
import "./globals.css";

const overpass = Overpass({ subsets: ["latin"], variable: "--font-overpass" });
const overpassMono = Overpass_Mono({ subsets: ["latin"], variable: "--font-overpass-mono" });

const title = "LockJam: see the traffic jam your migration causes";
const description =
  "Paste a Postgres migration and watch what it does to live traffic: which requests get stuck, for how long, and how to avoid it. Runs entirely in your browser.";
const host = process.env.VERCEL_PROJECT_PRODUCTION_URL;

export const metadata: Metadata = {
  metadataBase: new URL(host ? `https://${host}` : "http://localhost:3000"),
  title,
  description,
  openGraph: { title, description, type: "website" },
  twitter: { card: "summary_large_image", title, description },
};

export const viewport: Viewport = { themeColor: "#ffc917" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${overpass.variable} ${overpassMono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
