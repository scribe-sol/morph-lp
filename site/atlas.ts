// /atlas.js: Atlas (beta)'s own bundle (site/atlas-deploy.ts and what it needs). /live loads it only once a verified
// Raydium CLMM or Orca coin/SOL row is on the page, so other visitors never download it.
import { mountAtlas } from "./atlas-deploy";
(window as any).morphAtlas = { mountAtlas };
