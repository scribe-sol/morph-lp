// Feature flags for the site. Flip one here, then rebuild (npm run site).
//
// ONE_BUTTON_247: /app's "Run it on Morph's servers" (a hosted keeper: sign one message, approve one deposit, then a
// status panel with Stop & withdraw), built on site/hosted-flow.mjs, next to "Download my keeper" (site/run-choice.mjs).
// On since Dec 21, 2026. Set false to go back to the old page: "Run it 24/7" opens the keeper download page, and none
// of the hosted UI or copy shows. test/hosted-flow.test.mjs covers both settings.
export const ONE_BUTTON_247 = true;
