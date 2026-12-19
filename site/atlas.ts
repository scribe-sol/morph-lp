// /atlas.js: the hidden Atlas beta's own bundle (site/atlas-deploy.ts and what it needs). /live loads it only when the
// page URL has ?atlas=1, so visitors without the flag never download it. Not yet tested on chain.
import { mountAtlas } from "./atlas-deploy";
(window as any).morphAtlas = { mountAtlas };
