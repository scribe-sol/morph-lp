// A short, stable reference for a genome id ("<pool>:<owner>"), so a page can point at a Copy-Swarm entry without
// printing the owner's wallet address. Shared by the API (netlify/lib/arena.mjs) and the site (site/genomes.ts reads
// /genomes?g=<ref> and scrolls to the matching card). Not a secret: the Copy-Swarm board itself lists full ids.
// Two 32-bit FNV-1a passes with different seeds → "g" + 12 hex characters. Pure, no imports, runs in the browser.
export function genomeRef(id) {
  if (typeof id !== "string" || !id) return null;
  const pass = (seed) => {
    let h = seed >>> 0;
    for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h;
  };
  const a = pass(2166136261), b = pass(2166136261 ^ 0x5bd1e995);
  return `g${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0").slice(0, 4)}`;
}
export const GENOME_REF = /^g[0-9a-f]{12}$/;
