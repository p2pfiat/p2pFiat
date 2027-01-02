// The page carries only the public key of the test computer (made by `node trial.mjs key`).
const pubkey = process.env.TRIAL_PUBKEY || "";
if (!/^[0-9a-f]{64}$/.test(pubkey)) throw new Error("Set TRIAL_PUBKEY to the key that `node trial.mjs key` prints");
export default { base: "./", define: { __TRIAL_PUBKEY__: JSON.stringify(pubkey) }, build: { outDir: "../dist", emptyOutDir: true } };
