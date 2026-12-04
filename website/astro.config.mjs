// @ts-check
import { defineConfig, passthroughImageService } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  site: "https://rereel.dev",
  image: { service: passthroughImageService() },
  integrations: [
    starlight({
      title: "rereel",
      description:
        "Video-as-Code toolkit for Remotion & AI agents. Keep tiny JSON + lockfiles in Git, re-render only the chunk you changed, mix audio cleanly with FFmpeg, and cut silence/retakes non-destructively.",
      favicon: "/favicon.svg",
      logo: { src: "./src/assets/logo.svg", alt: "rereel" },
      customCss: ["./src/styles/custom.css"],
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/mathrunet/rereel" },
        { icon: "heart", label: "Sponsor", href: "https://github.com/sponsors/mathrunet" },
      ],
      editLink: { baseUrl: "https://github.com/mathrunet/rereel/edit/main/website/" },
      lastUpdated: false,
      head: [
        { tag: "meta", attrs: { property: "og:image", content: "https://rereel.dev/og.png" } },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
      ],
      sidebar: [
        { label: "Getting Started", items: [{ autogenerate: { directory: "getting-started" } }] },
        { label: "Concepts", items: [{ autogenerate: { directory: "concepts" } }] },
        { label: "Guides", items: [{ autogenerate: { directory: "guides" } }] },
        {
          label: "Reference",
          items: [
            { label: "CLI", items: [{ autogenerate: { directory: "reference/cli" } }] },
            { slug: "reference/files" },
            { slug: "reference/storage" },
            { slug: "reference/api" },
            { slug: "reference/exit-codes" },
          ],
        },
        {
          label: "Project",
          items: [{ slug: "faq" }, { slug: "changelog" }],
        },
      ],
    }),
  ],
});
