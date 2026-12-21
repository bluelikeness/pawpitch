// Runs the fundraising Worker + fake Stripe locally until stdin closes (used by browser_flow.py). Prints READY <base>.
import { start, stop, BASE, SECRETS } from "./harness.mjs";
const h = await start();
console.log(`READY ${BASE} ${SECRETS.CREATOR_CODE}`);
const bye = () => { stop(h); process.exit(0); };
process.stdin.on("end", bye); process.stdin.on("close", bye); process.stdin.resume();
process.on("SIGTERM", bye); process.on("SIGINT", bye);
setTimeout(bye, 15 * 60 * 1000); // hard stop
