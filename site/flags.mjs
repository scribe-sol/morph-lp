// Feature flags for the site. Flip one here, then rebuild (npm run site).
//
// ONE_BUTTON_247: /app's one-button "Run it 24/7" (a hosted keeper: sign one message, approve one deposit, then a
// status panel with Stop & withdraw), built on site/hosted-flow.mjs. Parked: while false, /app's "Run it 24/7" opens
// the keeper download page exactly as before, and none of the one-button UI or copy shows. Draft docs for when it
// ships: drafts/hosted-one-button-docs.md. test/hosted-flow.test.mjs covers both settings.
export const ONE_BUTTON_247 = false;
