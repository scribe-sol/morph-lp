// "Set up before it graduates" on /launch: what's done, what's next, in plain words. No DOM, so test/gradstart.test.mjs runs it.
import { HOSTED_MIN_SOL, HELD_SOL, startPending } from "./hosted-flow.mjs";

/** Said before Start, from research/launchstudy (95 random pump.fun graduations). */
export const STUDY_LINE = "Know this first: in our test on 95 past graduations, the typical coin fell about 93% within an hour. Running a keeper did worse on average than just holding SOL, and starting right away did worst (about 80% lost). Waiting an hour or more lost less.";
/** What the owner confirms when they press Start on a keeper made before its coin graduated. */
export const startConfirm = () => `Start your keeper now?\n\nIt puts the SOL in your keeper wallet into the coin's Meteora pool once the price holds still for about 2 minutes. You can withdraw any time.\n\n${STUDY_LINE}\n\nYour wallet signs a message (free, moves nothing).`;

/**
 * The steps. grad: GET /api/grad (null: unread) · pool: the coin's Meteora pool, or null · keeper: this owner's record in it,
 * or null · funds: keeperFunds() of it, or null · me: the connected wallet.
 * → { show, note, steps: [{ id, title, text, action, done, open }], fees: the optional creator-fee step, or null }
 */
export function gradSteps({ grad, pool = null, keeper = null, funds = null, me = "" }) {
  const none = (note) => ({ show: !!note, note, steps: [], fees: null });
  if (!grad) return none("Couldn't read the coin just now. Trying again.");
  if (keeper?.keeper && keeper.settings?.gradStart !== true) return none("You already have a keeper in this coin's pool. It's on Run it here.");
  const started = keeper?.status === "running", pressed = started || startPending(keeper);
  if (!keeper && grad.why) return none(grad.why);
  if (!keeper && grad.stage !== "curve") return none(grad.stage === "graduated" ? "This coin has graduated. Use Run it here to start a keeper now." : "This coin is graduating right now. Look again in a few minutes.");
  if (!keeper && !grad.ready) return none("This opens soon: Morph Guardian is being updated for it.");
  const made = !!keeper?.keeper && !["withdrawn", "failed"].includes(keeper.status), funded = started || funds?.state === "pool" || (funds?.state === "wallet" && funds.sol >= HELD_SOL + 0.01), some = !funded && funds?.sol > 0;
  const making = keeper?.status === "creating", out = grad.stage === "graduated";
  if (keeper?.keeper && !made) return none(`This keeper is ${keeper.status === "withdrawn" ? "stopped and everything was sent back to your wallet" : "stopped"}. Start it again on Run it here.`);
  const steps = [
    { id: "setup", title: "Set up your keeper", done: made, open: !made && !making, action: "Set up",
      text: made ? "Your keeper wallet is ready." : making ? "Making your keeper wallet (about a minute)." : `${pool ? "One free signature." : "Two approvals: open the coin's Meteora pool (about 0.013 SOL, not refunded), then a free signature."} Your keeper can only send money back to your wallet.` },
    { id: "deposit", title: "Send SOL", done: funded, open: made && !funded, action: "Send SOL",
      text: funded ? (started ? "Your SOL is in." : "Your SOL is in your keeper wallet. Withdraw it any time on Run it here.") : `${some ? `There's ${+Number(funds.sol).toFixed(4)} SOL in it, too little to start. ` : ""}${HOSTED_MIN_SOL} SOL or more. It waits until you press Start.` },
    { id: "start", title: "Press Start", done: pressed, open: funded && out && !pressed, action: "Start",
      text: started ? "Your keeper is running." : pressed ? keeper.note || "Starting." : out ? "Your coin has graduated. Start when you want." : "The button shows up here and on Run it here once your coin graduates." },
  ];
  const fees = made && grad.creator === me ? { id: "fees", title: "Send creator fees to the keeper", done: false, open: grad.share?.can === true, action: "Set the share",
    text: grad.share?.can !== true ? grad.share?.why || "" : "Part of your pump.fun creator fees goes into the pool by itself. pump.fun allows this once: it can never be changed or undone." } : null;
  return { show: true, note: "", steps, fees };
}
/** What the owner confirms before the one-time pump.fun change. */
export const shareConfirm = (pct, keeper) => `Send ${pct}% of this coin's pump.fun creator fees to your keeper wallet ${keeper}?\n\nThis is permanent. pump.fun allows one change per coin: you can never change the share or take it back, even if you stop the keeper. ${pct < 100 ? `The other ${100 - pct}% stays with your wallet.` : "None of the creator fees will go to your wallet directly."}\n\nIf you withdraw the keeper later, fees keep going to that keeper wallet. Press Withdraw again on Run it here to bring them to yours. You also can't switch this pool to a new keeper wallet afterwards (that's what adding the Sniper, DLMM Pro or the Router needs).`;
