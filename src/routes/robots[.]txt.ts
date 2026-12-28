import { createFileRoute } from "@tanstack/react-router"

import { SITE_URL } from "@shared/config/site"

export const Route = createFileRoute("/robots.txt")({
  server: {
    handlers: {
      GET: () => {
        // Фаза приоритетного обхода: сначала тайтлы, подборки и facet-списки.
        // Страницы актёров и персон временно закрыты, чтобы не тратить краулинговый бюджет.
        const body = [
          "User-agent: *",
          "Allow: /",
          "Disallow: /watch/*/people",
          "Disallow: /person/",
          `Sitemap: ${SITE_URL}/sitemap.xml`,
          "",
        ].join("\n")

        return new Response(body, {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
          },
        })
      },
    },
  },
})
