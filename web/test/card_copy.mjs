// Rule checks for web/card-copy.mjs (template card messages, no LLM).
// Usage: node web/test/card_copy.mjs [rows.json]   -> outputs/card_copy_check.json
//   rows.json (optional): form-like rows exported locally from the starter data by src/export_copy_rows.py.
//   Only aggregate counts are written; no names or texts from the data are saved.
import { readFileSync, writeFileSync } from "node:fs";
import { cardCopy, cleanName, COPY_STYLES, MAX_CHARS, BANNED } from "../card-copy.mjs";

const results = [];
let redact = false; // starter-data rows: never save the pet's name (or text containing it) to outputs/
const fail = (msg, pet, ctx, text) => {
  if (failures.length >= 20) return;
  if (redact) {
    const c = cleanName(pet.Name);
    pet = { ...pet, Name: `<${String(pet.Name || "").length} chars>` };
    text = c && text ? text.split(c).join("<name>") : text;
  }
  failures.push({ msg, pet, ctx, text });
};
let failures = [];

function check(pet, ctx, stats) {
  const a = cardCopy(pet, ctx), b = cardCopy(pet, ctx);
  if (JSON.stringify(a) !== JSON.stringify(b)) fail("not deterministic", pet, ctx);
  if (!COPY_STYLES.includes(a.pick)) fail("bad pick", pet, ctx);
  const n = Math.max(1, Number(pet.Quantity) || 1), many = n > 1 || Number(pet.Gender) === 3;
  for (const { style, text } of a.options) {
    stats.n++;
    stats.maxLen = Math.max(stats.maxLen, text.length);
    stats.byStyleMax[style] = Math.max(stats.byStyleMax[style] || 0, text.length);
    const bad = (m) => { stats.bad++; fail(`${style}: ${m}`, pet, ctx, text); };
    const nm = cleanName(pet.Name);
    const body = nm ? text.split(nm).join("NAME") : text; // wording checks apply to the template, not to the rescuer's pet name
    if (text.length > MAX_CHARS) bad(`too long (${text.length})`);
    if (/undefined|null|NaN|[{}]|\s{2}|\s[.,]|\.\.|,,|^\s|\s$/.test(body)) bad("formatting");
    if (/^[\p{Ll}\s]/u.test(text) || !/[.]$/.test(text)) bad("sentence case / end");
    if (BANNED.test(body)) bad("banned wording");
    if (/vaccinated/.test(body) && Number(pet.Vaccinated) !== 1) bad("vaccinated claim");
    if (/dewormed/.test(body) && Number(pet.Dewormed) !== 1) bad("dewormed claim");
    if (/neutered|spayed/.test(body) && Number(pet.Sterilized) !== 1) bad("sterilized claim");
    if (/spayed/.test(body) && (Number(pet.Gender) !== 2 || many)) bad("spayed for non-female");
    if (/fee-free/.test(body) && Number(pet.Fee) !== 0) bad("fee-free claim");
    if (/gift|giving|donat/i.test(body) && !ctx.hasCampaign) bad("money ask without a donation page");
    if (/vet care/.test(body) && style !== "help") bad("health wording outside help style");
    if (ctx.state && style === "intro" && !text.includes(` in ${ctx.state}`)) bad("state missing");
    const w = ` ${body.toLowerCase().replace(/[.,]/g, " ")} `;
    if (many && / (he|she|him|his|her) /.test(w)) bad("singular pronoun for a group");
    if (!many && Number(pet.Gender) === 1 && / (she|her) /.test(w)) bad("female pronoun for a male");
    if (!many && Number(pet.Gender) === 2 && / (he|him|his) /.test(w)) bad("male pronoun for a female");
    if (many && / (is|finds|has) /.test(w)) bad("singular verb for a group");
    if (/\b(1) (puppies|kittens|dogs|cats)\b/.test(text)) bad("count 1 with plural");
  }
}

const newStats = () => ({ n: 0, bad: 0, maxLen: 0, byStyleMax: {} });

// 1. exhaustive synthetic grid
const names = [null, "Milo", "No Name", "Kitten 2", "Tom & Jerry", "Seri Ayu Comel", "A very long name for a pet indeed", "  bella  ", "Charles"];
const grid = newStats();
for (const Type of [1, 2]) for (const Age of [0, 2, 6, 12, 30, 100]) for (const Gender of [1, 2, 3]) for (const Quantity of [1, 3])
  for (const Vaccinated of [1, 2, 3]) for (const Dewormed of [1, 2]) for (const Sterilized of [1, 2, 3]) for (const Health of [1, 2, 3])
    for (const Fee of [0, 50]) for (const Name of names) for (const riskLevel of ["low", "mid", "high"])
      for (const hasCampaign of [false, true]) for (const state of ["", "Negeri Sembilan"])
        check({ Type, Age, Gender, Quantity, Vaccinated, Dewormed, Sterilized, Health, Fee, Name }, { riskLevel, state, hasCampaign }, grid);
results.push({ part: "synthetic grid", ...grid });

// 2. unit cases
const cases = [
  [cleanName("no name"), null], [cleanName("Puppy 3"), null], [cleanName("bella"), "Bella"], [cleanName("Tom & Jerry"), "Tom & Jerry"],
  [cleanName("🐶Lucky🐶"), "Lucky"], [cleanName("12345"), null], [cleanName("Kucing"), null],
  [cardCopy({ Type: 2, Age: 2, Gender: 2, Quantity: 1, Vaccinated: 1, Dewormed: 2, Sterilized: 1, Name: "Bella" }, { state: "Selangor" }).options[0].text,
    "Meet Bella, a little kitten in Selangor. She is vaccinated and spayed and ready for a loving home."],
  [cardCopy({ Type: 1, Age: 30, Gender: 1, Quantity: 1, Fee: 0, Health: 1, Name: "Max" }, { riskLevel: "high", hasCampaign: true }).options[1].text,
    "Max can go home fee-free. Your gift covers his food and vet care until he finds a loving home."],
  [cardCopy({ Type: 1, Age: 1, Gender: 3, Quantity: 4, Name: "" }, { riskLevel: "high" }).pick, "share"],
  [cardCopy({ Type: 1, Age: 1, Gender: 3, Quantity: 4, Name: "" }, { riskLevel: "high", hasCampaign: true }).pick, "help"],
  [cardCopy({ Type: 1, Age: 1, Gender: 3, Quantity: 4, Name: "" }, { riskLevel: "low" }).options[0].text,
    "Meet these 4 little puppies. They are ready for loving homes."],
];
const unit = cases.map(([got, want], i) => ({ i, ok: got === want, ...(got === want ? {} : { got, want }) }));
results.push({ part: "unit cases", n: unit.length, passed: unit.filter((u) => u.ok).length, failed: unit.filter((u) => !u.ok) });

// 3. real starter-data rows (local only; aggregates only)
const rowsPath = process.argv[2];
if (rowsPath) {
  const rows = JSON.parse(readFileSync(rowsPath, "utf8"));
  redact = true;
  const st = newStats();
  let named = 0, picks = { intro: 0, help: 0, share: 0 };
  for (const r of rows) for (const hasCampaign of [false, true]) {
    const ctx = { riskLevel: r.risk_level, state: r.StateName, hasCampaign };
    check(r, ctx, st);
    if (hasCampaign) { if (cleanName(r.Name)) named++; picks[cardCopy(r, ctx).pick]++; }
  }
  results.push({ part: "starter data rows", rows: rows.length, ...st, nameUsable: +(named / rows.length).toFixed(3), defaultPickWithCampaign: picks });
}

const ok = results.every((r) => (r.bad ?? 0) === 0 && (r.failed?.length ?? 0) === 0);
const out = { ok, maxChars: MAX_CHARS, results, failures };
writeFileSync(new URL("../../outputs/card_copy_check.json", import.meta.url), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ ok, results: results.map(({ failed, ...r }) => r), failures: failures.slice(0, 5) }, null, 1));
process.exit(ok ? 0 : 1);
