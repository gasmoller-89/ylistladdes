/* ylistladdes — album cover lookup via MusicBrainz + Cover Art Archive,
 * with a SHARED cache in Netlify Blobs.
 *
 * The browser calls:  /.netlify/functions/cover?artist=…&album=…
 *
 * Flow:
 *   1. Look up the album in the shared Blobs store (keyed by artist|album).
 *      - Hit  → return the cached result instantly (no MusicBrainz call).
 *   2. Miss → query MusicBrainz, apply an artist+title match gate, resolve the
 *      Cover Art Archive image URL, store the result in Blobs for everyone, return it.
 *
 * MusicBrainz is therefore hit at most ONCE per album, ever, across all visitors —
 * which keeps us far under its rate limit. No API keys, no credentials.
 *
 * Returns JSON: { art: <url|null>, matched: "Artist — Title", source: "cache"|"live"|"miss" }
 *
 * Requires Node 18+ (global fetch) and the @netlify/blobs package (in package.json).
 */

import { getStore } from "@netlify/blobs";

const SEARCH_URL = "https://musicbrainz.org/ws/2/release-group/";
const CAA = (id, size) => `https://coverartarchive.org/release-group/${id}/front-${size}`;

/* ---------- match gate (artist + title similarity) ---------- */
function norm(s) {
  return (s || "").toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/\b(feat|ft|featuring)\b[\s\S]*$/, "")
    .replace(/[\(\[][^\)\]]*[\)\]]/g, " ")
    .replace(/\b(deluxe|remaster(ed)?|expanded|edition|version|anniversary|reissue|mono|stereo|bonus|disc|vol)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ").trim();
}
function tokens(s) { return norm(s).split(" ").filter(Boolean); }
function sim(a, b) {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const s = na.length <= nb.length ? na : nb, l = na.length <= nb.length ? nb : na;
  if (s.length >= 3 && (l === s || l.startsWith(s + " ") || l.endsWith(" " + s) || l.includes(" " + s + " "))) return 0.92;
  const A = new Set(tokens(a)), B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let inter = 0; A.forEach(t => { if (B.has(t)) inter++; });
  const dice = (2 * inter) / (A.size + B.size);
  const small = A.size <= B.size ? A : B, big = A.size <= B.size ? B : A;
  let allIn = true; small.forEach(t => { if (!big.has(t)) allIn = false; });
  return allIn ? Math.max(dice, 0.8) : dice;
}
function primaryArtist(s) { return (s || "").split(/,|&|\bfeat\b|\bfeaturing\b|\bwith\b|\sx\s/i)[0]; }

function scoreCand(cand, wantArtist, wantAlbum) {
  const aAlb = sim(cand.title, wantAlbum);
  const artScore = Math.max(sim(cand.artist, wantArtist), sim(cand.artist, primaryArtist(wantArtist)));
  if (artScore < 0.5) return -1;
  if (artScore >= 0.85) { if (aAlb < 0.20) return -1; }
  else { if (aAlb < 0.40) return -1; }
  return artScore * 0.6 + aAlb * 0.4;
}

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const keyFor = (artist, album) =>
  (norm(artist) + "|" + norm(album)).replace(/\s+/g, "_").slice(0, 300) || "_";

export default async (req) => {
  if (req.method === "OPTIONS") return new Response("", { status: 204, headers: JSON_HEADERS });

  const url = new URL(req.url);
  const artist = (url.searchParams.get("artist") || "").trim();
  const album = (url.searchParams.get("album") || "").trim();
  if (!artist || !album) {
    return new Response(JSON.stringify({ art: null, error: "artist and album required" }),
      { status: 400, headers: JSON_HEADERS });
  }

  const store = getStore("covers");
  const key = keyFor(artist, album);

  // 1) shared cache
  try {
    const cached = await store.get(key);
    if (cached != null) {
      const obj = JSON.parse(cached);
      obj.source = "cache";
      return new Response(JSON.stringify(obj), {
        status: 200,
        headers: { ...JSON_HEADERS, "Cache-Control": "public, max-age=31536000, immutable" },
      });
    }
  } catch (e) { /* cache read failed — fall through to live lookup */ }

  // 2) live MusicBrainz lookup
  try {
    const lucene = `releasegroup:"${album.replace(/"/g, "")}" AND artist:"${primaryArtist(artist).replace(/"/g, "")}"`;
    const q = `${SEARCH_URL}?query=${encodeURIComponent(lucene)}&fmt=json&limit=12`;
    const res = await fetch(q, {
      headers: { "Accept": "application/json", "User-Agent": "ylistladdes/1.0 (album archive; contact via site)" },
    });
    if (res.status === 503 || res.status === 429 || res.status >= 500) {
      // transient — do NOT cache; tell the client to retry later
      return new Response(JSON.stringify({ art: null, error: "mb_" + res.status, retry: true }),
        { status: 503, headers: { ...JSON_HEADERS, "Cache-Control": "no-store" } });
    }
    if (!res.ok) throw new Error("mb_" + res.status);
    const data = await res.json();

    let best = null, bestScore = 0.42;
    for (const g of (data["release-groups"] || [])) {
      const title = g.title || "";
      const cand = { title, artist: (g["artist-credit"] || []).map(a => a.name).join(" & ") };
      const sc = scoreCand(cand, artist, album);
      if (sc > bestScore) { bestScore = sc; best = g; }
    }

    let result;
    if (best) {
      result = {
        art: CAA(best.id, 500),
        thumb: CAA(best.id, 250),
        matched: (best["artist-credit"] || []).map(a => a.name).join(" & ") + " — " + best.title,
        mbid: best.id,
        source: "live",
      };
    } else {
      result = { art: null, source: "miss" };   // genuine no-match — cache it so we don't re-query
    }

    // store for everyone (both hits and confirmed misses)
    try { await store.set(key, JSON.stringify({ art: result.art || null, thumb: result.thumb || null, matched: result.matched || null, mbid: result.mbid || null })); }
    catch (e) { /* cache write failed — still return the result */ }

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...JSON_HEADERS, "Cache-Control": "public, max-age=31536000, immutable" },
    });
  } catch (e) {
    // network/other error — don't cache, allow retry
    return new Response(JSON.stringify({ art: null, error: String(e && e.message || e), retry: true }),
      { status: 502, headers: { ...JSON_HEADERS, "Cache-Control": "no-store" } });
  }
};
