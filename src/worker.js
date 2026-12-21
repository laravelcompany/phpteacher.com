import { blogBatchKey } from "./blog-kv-hash.js";
import { prepareIndex, searchIndex } from "./search/rank.mjs";

// phpteacher.com front door.
// - /blog/<slug> post pages are served from KV (batched, written at deploy
//   time by scripts/extract-blog-posts.mjs or scripts/assemble-kv-bulk.mjs)
//   because the ~10k post files exceed the Pages per-deploy file limit.
//   Each post is stored gzip-compressed and base64-encoded: the raw harvest
//   is ~700MB, which would not fit the 1GB free-tier KV storage next to
//   ecudocs; gzipped it is ~100MB.
// - Everything else (including /blog and /blog/page/<n> pagination) falls
//   through to the static assets binding (the Astro build output).
function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Posts removed from the blog (the laravelcompany.com duplicates dropped in
// November 2026) are recorded in KV under "blog-removed-slugs":
// { "<slug>": "r" | "g" }. "r" 308-redirects the old URL to the identical
// article on laravelcompany.com; "g" answers 410 Gone. The map is written at
// deploy time from src/blog-removed-slugs.json by scripts/extract-blog-posts.mjs.
let removedSlugs; // undefined = not loaded yet, null = unavailable
async function removedMark(env, slug) {
  if (removedSlugs === undefined) {
    try {
      removedSlugs = (await env.BLOG_KV.get("blog-removed-slugs", "json")) || null;
    } catch {
      removedSlugs = null;
    }
  }
  return removedSlugs ? removedSlugs[slug] : undefined;
}

// Blog search index: built at deploy time into public/search-index.json by
// scripts/build-search-index.mjs and fetched once per isolate through the
// static assets binding. Own-corpus replacement for the old Algolia demo
// index; the search popup calls GET /api/search?q=... .
let preparedIndex; // undefined = not loaded yet, null = unavailable
async function searchApi(env, url) {
  if (preparedIndex === undefined) {
    try {
      const res = await env.STATIC.fetch(
        new Request(new URL("/search-index.json", url)),
      );
      if (!res.ok) throw new Error(`search-index asset ${res.status}`);
      preparedIndex = prepareIndex(await res.json());
    } catch {
      preparedIndex = null;
    }
  }
  const hits = preparedIndex
    ? searchIndex(preparedIndex, url.searchParams.get("q") || "")
    : [];
  return Response.json(
    { hits },
    { headers: { "cache-control": "public, max-age=300" } },
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/search") return searchApi(env, url);
    // One canonical host: fold www into the apex.
    if (url.hostname === "www.phpteacher.com") {
      url.hostname = "phpteacher.com";
      return Response.redirect(url.toString(), 308);
    }
    // The old Posts section is merged into /blog: article URLs map 1:1 by
    // slug, the section index and its pagination fold into the blog index.
    const pm = url.pathname.match(/^\/posts(?:\/(.*))?$/);
    if (pm) {
      const rest = pm[1] || "";
      const sm = rest.match(/^([^\/.]+)\/?(?:index\.html)?$/);
      const target =
        sm && !/^\d+$/.test(sm[1]) && sm[1] !== "page"
          ? `/blog/${sm[1]}/`
          : "/blog/";
      return Response.redirect(new URL(target, url).toString(), 308);
    }
    const m = url.pathname.match(/^\/blog\/([^\/.]+)\/?(?:index\.html)?$/);
    if (m && !/^\d+$/.test(m[1]) && m[1] !== "page") {
      const slug = m[1];
      try {
        const batch = await env.BLOG_KV.get(blogBatchKey(slug), "json");
        const packed = batch && batch[slug];
        if (packed) {
          // Inflate in the worker and hand the edge plain HTML: the edge
          // then negotiates br/zstd/gzip with the client itself, exactly
          // like it does for the static assets. Setting content-encoding
          // here made the edge compress the payload a second time.
          const gz = b64ToBytes(packed);
          const stream = new Blob([gz])
            .stream()
            .pipeThrough(new DecompressionStream("gzip"));
          const html = new Response(stream, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "public, max-age=3600",
            },
          });
          // Cached articles from old builds still contain both sponsor dialogs.
          // Remove only those dialogs; keep the shared network script, which
          // also hides the current site in the unrelated partners list.
          return new HTMLRewriter()
            .on('div#lc-popup-card[role="dialog"][aria-label="LeadsCaptain promotion"]', {
              element(dialog) { dialog.remove(); },
            })
            .on('div#lc-net-card[role="dialog"][aria-label="LeadsCaptain promotion"]', {
              element(dialog) { dialog.remove(); },
            })
            .transform(html);
        }
        // Removed post: send readers to the identical laravelcompany.com
        // article, or answer 410 when no equivalent exists there.
        const mark = await removedMark(env, slug);
        if (mark === "r") {
          return Response.redirect(
            `https://laravelcompany.com/blog/${slug}/`,
            308,
          );
        }
        if (mark === "g") {
          return new Response("Gone", {
            status: 410,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        // Unknown slug: fall through to the static 404 page.
      } catch (err) {
        return new Response("Blog temporarily unavailable", { status: 502 });
      }
    }
    return env.STATIC.fetch(request);
  },
};
