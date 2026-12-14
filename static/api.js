"use strict";
// Data layer for BEMA Explorer. app.js never calls fetch(); it calls BEMA.api(path, params, opts) with the same
// paths and gets the same JSON shapes from either backend:
//   server  the local FastAPI app (/api/...), the default;
//   static  the shareable build made by `bema export-static`: precomputed JSON under data/ plus in-browser search
//           (search.js). It is chosen by <meta name="bema-backend" content="static"> that the export writes into index.html.
// `opts.onStatus(text)` lets a slow call (the first static search loads an embedding model) report progress.
(function () {
  const meta = document.querySelector('meta[name="bema-backend"]');
  const STATIC = !!meta && meta.content === "static";

  // ---------------------------------------------------------------- server backend
  async function server(path, params) {
    const u = new URL(path, location.origin);
    for (const [k, v] of Object.entries(params || {})) if (v !== "" && v != null) u.searchParams.set(k, v);
    const r = await fetch(u);
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return r.json();
  }

  // ---------------------------------------------------------------- static backend
  // Relative URLs only: the site works from any folder (GitHub Pages project sites, subpaths).
  const cache = new Map();
  function getJSON(rel) {
    if (!cache.has(rel)) {
      cache.set(rel, fetch(rel).then((r) => {
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
        return r.json();
      }).catch((e) => { cache.delete(rel); throw e; }));
    }
    return cache.get(rel);
  }
  const notFound = (what) => new Error("404 " + what);
  const fileSafe = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");   // must match export_static.file_safe
  const enc = encodeURIComponent;
  const sortPair = (a, b) => (a < b ? [a, b] : [b, a]);

  async function staticApi(path, params, opts) {
    let m;
    const q = path.indexOf("?");                                   // app.js sometimes puts the query string in the path
    const p = { ...Object.fromEntries(new URLSearchParams(q < 0 ? "" : path.slice(q + 1))), ...(params || {}) };
    if (q >= 0) path = path.slice(0, q);
    if (path === "/api/meta") return getJSON("data/meta.json");
    if (path === "/api/search") return window.BEMA_SEARCH.search(p, opts || {});
    if (path === "/api/episodes") return getJSON("data/episodes.json");
    if ((m = path.match(/^\/api\/episodes\/(.+)$/))) return getJSON(`data/episodes/${enc(decodeURIComponent(m[1]))}.json`).catch(() => { throw notFound("unknown episode"); });
    if ((m = path.match(/^\/api\/reader\/(.+)$/))) return getJSON(`data/reader/${enc(decodeURIComponent(m[1]))}.json`).catch(() => { throw notFound("unknown episode"); });
    if (path === "/api/resources") return getJSON(p.group === "author" ? "data/resources_by_author.json" : "data/resources.json");
    if ((m = path.match(/^\/api\/resources\/(\d+)$/))) return getJSON(`data/resources/${m[1]}.json`).catch(() => { throw notFound("unknown resource"); });
    if (path === "/api/graph") return getJSON(`data/graph_${p.layer || "thematic"}.json`);
    if (path === "/api/paths") return getJSON("data/paths.json");
    if ((m = path.match(/^\/api\/clusters\/(\d+)$/))) return getJSON(`data/clusters/${m[1]}.json`).catch(() => { throw notFound("unknown cluster"); });
    if (path === "/api/themes") return getJSON("data/themes.json");
    if ((m = path.match(/^\/api\/themes\/(\d+)$/))) return getJSON(`data/themes/${m[1]}.json`).catch(() => { throw notFound("unknown theme"); });
    if (path === "/api/glossary") return getJSON("data/glossary.json");
    if ((m = path.match(/^\/api\/books\/(.+)$/))) return getJSON(`data/books/${fileSafe(decodeURIComponent(m[1]))}.json`).catch(() => { throw notFound("unknown book"); });
    if ((m = path.match(/^\/api\/edges\/(thematic|books)\/([^/]+)\/([^/]+)$/))) {
      const layer = m[1], a = decodeURIComponent(m[2]), b = decodeURIComponent(m[3]);
      const [x, y] = layer === "thematic" ? sortPair(a, b) : [a, b];       // thematic shards are keyed by the smaller slug; book shards hold both orders
      const shard = await getJSON(`data/edges/${layer}/${layer === "books" ? fileSafe(x) : enc(x)}.json`).catch(() => ({}));
      if (!shard[y]) throw notFound("no such edge");
      return shard[y];
    }
    throw notFound("no static data for " + path);
  }

  const api = (path, params, opts) => (STATIC ? staticApi : server)(path, params, opts);
  window.BEMA = { static: STATIC, api, getJSON };
})();
