import type { Metadata, Viewport } from "next";
import Script from "next/script";
import "./globals.css";
import { Nav } from "@/components/Nav";
import { PageFrame } from "@/components/PageFrame";
import { AskProvider } from "@/components/AskDialog";


/*
 * R22-03: no `title` in the metadata. Next re-applies a metadata title after
 * hydration and after every client navigation, which overwrote the page's
 * own tab title (`Journal · Trading Scene`) and the chart's live one
 * (`SOLUSDT 59.74 ▼ −0.93%`). The server still sends the product name (the
 * `<title>` below); `PageFrame` and the active chart pane own it from there.
 */
export const metadata: Metadata = {
  description: "Trading Scene — charting, screening, alerts, research and paper trading across crypto, US equities and FX",
  // The manifest is what makes "Add to Home Screen" produce a standalone app —
  // on iOS that installation is a hard prerequisite for Web Push.
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    title: "Trading Scene",
    statusBarStyle: "black-translucent",
  },
  /*
   * R24: ONE mark everywhere. `?v=` is a cache key: browsers keep a favicon per
   * site long after the file changes, which is how an old candle icon outlived
   * the TS mark. `/favicon.ico` (app/favicon.ico, the same drawing rasterised)
   * answers the browser's own implicit request, which used to 404 and leave
   * that stale cached icon in the tab.
   */
  icons: {
    icon: [{ url: "/icon.svg?v=r24", type: "image/svg+xml" }, { url: "/favicon.ico?v=r24", sizes: "16x16 32x32 48x48 64x64" }],
    apple: "/apple-touch-icon.png?v=r24",
  },
};

/** Render at device width; allow pinch-zoom up to 5x for chart inspection. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  // Must match `bg` in tailwind.config.ts, or mobile Safari paints its chrome
  // a different near-black and the page appears to start with a seam.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f3f3f2" },
    { media: "(prefers-color-scheme: dark)", color: "#0c0c0c" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <title>Trading Scene</title>
      </head>
      <body>
        <Script src="/theme-init.js" strategy="beforeInteractive" />
        {/*
          TVP8: the product's own confirmation and text entry, mounted once so
          no page has to reach for `window.confirm` — see `AskDialog`.
        */}
        <AskProvider>
        <div className="flex h-[100dvh] flex-col">
          {/* Visible only when focused; see .skip-link in globals.css. */}
          <a href="#main" className="skip-link">Skip to content</a>
          <Nav />
          {/*
            A flex column, not a block.

            The chart workspace fills this element, and it used to do that with
            `h-full` — a percentage height, which resolves against the parent's
            SPECIFIED height. `main` is a flex item with `flex-1`, so its
            specified height is `auto` and the percentage fell back to the
            workspace's own content height: 890px inside a 900px `main`, a 10px
            band of page ground across the bottom of the workspace that grew or
            shrank with whatever was in the bottom panel. Making this a column
            lets the workspace say `flex-1` and actually mean it. Every other
            page's root is a single block that stretches to full width either
            way, so nothing else changes.

            `overflow-x-hidden` for the same reason `body` has it. This element
            is its own scroll container, and one pixel of sub-pixel rounding in
            a 52 + 1042 + 294 + 52 workspace row was enough to give it a
            horizontal scrollbar — which, at the 10px scrollbar this product
            styles, silently took 10px of height off the chart at every
            viewport. Wide tables and toolbars scroll in their own containers;
            the page never does.
          */}
          <PageFrame>{children}</PageFrame>
        </div>
        </AskProvider>
      </body>
    </html>
  );
}
