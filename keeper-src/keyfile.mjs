// Reads the private key out of dev-key.txt however it was pasted or saved. Its errors go to the screen and keeper-log.txt,
// so none of them may ever contain any of the file's text (JSON.parse's own message quotes its input: never passed on).
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

/** Notepad's "Unicode" saves UTF-16; the byte-order mark (or the zero bytes) gives it away. */
export function decodeText(buf) {
  let b = Buffer.from(buf);
  const be = (b[0] === 0xfe && b[1] === 0xff) || (b.length > 1 && b[0] === 0 && b[1] !== 0);
  const le = (b[0] === 0xff && b[1] === 0xfe) || (b.length > 1 && b[0] !== 0 && b[1] === 0);
  if (be || le) { b = b.subarray(0, b.length & ~1); if (be) b = Buffer.from(b).swap16(); }
  return b.toString(be || le ? "utf16le" : "utf8").replace(/[\uFEFF\u200B-\u200D\u2060]/g, "");
}

const bytesOf = (s) => { try { return bs58.decode(s); } catch { return null; } };

/** File contents → Keypair, or an Error that says what's wrong in plain words. who: "your wallet" / "your dev wallet"; want: the address it should be for; file, how: another file's name, and what to do about it. */
export function readKey(buf, { who = "your wallet", want = null, file = "dev-key.txt", how = `In your wallet app, export ${who}'s private key and paste it into ${file} (see README).` } = {}) {
  const fail = (m) => { throw new Error(`${m.replaceAll("dev-key.txt", file)} ${how}`); };
  // the download's placeholder line, when the key was pasted next to it instead of over it
  const text = decodeText(buf).replace(/PASTE YOUR (DEV )?WALLET PRIVATE KEY HERE( \(replace this whole line\))?/gi, " ").trim();
  if (!/[a-z0-9]/i.test(text)) fail("dev-key.txt is empty.");
  // a Solana private key is 64 bytes: 87-88 base58 characters, or a list of 64 numbers
  const found = new Map(); let broken = false;
  const add = (bytes) => { try { const k = Keypair.fromSecretKey(Uint8Array.from(bytes)); found.set(k.publicKey.toBase58(), k); } catch { broken = true; } };
  for (const m of text.match(/\[[\d,\s]+\]/g) || []) { const n = m.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean).map(Number); if (n.length === 64 && n.every((x) => x < 256)) add(n); else broken = true; }
  const words = text.split(/[^A-Za-z0-9]+/).filter(Boolean);
  for (const w of words) if (w.length >= 80 && w.length <= 90) { const b = bytesOf(w); if (b?.length === 64) add(b); else broken = true; }
  if (found.has(want)) return found.get(want);
  if (found.size > 1) fail("dev-key.txt has more than one private key in it. Leave only the right one.");
  if (found.size) return [...found.values()][0];
  if (words.some((w) => /^(0x)?([0-9a-f]{64}|[0-9a-f]{128})$/i.test(w))) fail("dev-key.txt has a hex key (the kind Ethereum wallets use). A Solana private key is 87 or 88 letters and numbers.");
  if (!broken && words.some((w) => w.length >= 32 && w.length <= 44 && bytesOf(w)?.length === 32)) fail("dev-key.txt has a wallet address in it, not the private key. The private key is longer: 87 or 88 letters and numbers.");
  if (words.filter((w) => /^[a-z]{3,8}$/.test(w)).length >= 12) fail("dev-key.txt has a seed phrase (12 or 24 words) in it. Delete it from the file: the keeper needs the one wallet's private key, not the phrase.");
  return fail("dev-key.txt doesn't have a complete Solana private key in it (87 or 88 letters and numbers). Copy the whole key again.");
}
