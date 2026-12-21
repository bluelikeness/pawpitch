// Share-card message: fixed templates + rules, no LLM (team decision, week 9).
// Rules (docs/card-copy-rules.md):
//  - Only facts the rescuer entered in the form are stated (vaccinated / neutered / dewormed only when "Yes";
//    "fee-free" only when the fee is 0; vet-care wording only for the "help" style when the health field says so).
//  - Never promises, guilt or false urgency: no "last chance", "will die", "guaranteed", "urgent", etc.
//  - Money is asked for only when a donation page exists; otherwise the ask is to share or adopt.
//  - The ML risk band picks the default style; the rescuer can switch style or overwrite the text.
//  - Short enough to fit the card without truncation in both layouts (checked in the browser test).
// Same input -> same text (deterministic), so a card can be re-rendered and tests are exact.

export const COPY_STYLES = ["intro", "help", "share"];
export const STYLE_LABEL = { intro: "Introduce", help: "Ask for help", share: "Ask to share" };
export const MAX_CHARS = 140;
export const BANNED = /\b(guarantee\w*|last chance|urgent\w*|desperate\w*|dying|die|dies|death|kill\w*|euthan\w*|put down|put to sleep|only you|before it'?s too late|hurry|cruel|abandon\w*|dumped)\b/i;

const GENERIC = /^(no ?names?|unnamed|unknown|none|nil|n\/?a|tba|tbc|tbd|baby|-+|\?+)$/i;
// A "name" that is really a description or a note ("2 Cute Puppies", "Kitty For Adoption", "Shih Tzu", "No Name Yet")
const NOT_A_NAME = /\d|\b(pup|pups|puppy|puppies|kitten|kittens|kitty|kitties|kucing|anjing|dog|dogs|cat|cats|adopt\w*|names?|named|yet|cute|cuties?|lovely|stray|male|female|mix|mixed|breed|for|please|pls+|free|need\w*|home\w*|new|urgent\w*|tzu|retriever|poodle|hound|terrier|shepherd|beagle|husky|persian|siamese|spitz|rottweiler)\b/i;

/** Pet name as it can appear inside a sentence, or null when the field is empty, generic or too long. */
export function cleanName(raw) {
  const s = String(raw ?? "").normalize("NFC").replace(/[^\p{L}\p{N} '&-]/gu, " ").replace(/\s+/g, " ").trim();
  const words = s.split(" ");
  if (!s || s.length > 18 || words.length > 3 || !words.some((w) => (w.match(/\p{L}/gu) || []).length >= 2)) return null;
  if (GENERIC.test(s) || NOT_A_NAME.test(s)) return null;
  return s.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
}

const cap = (s) => s.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
const poss = (n) => (/s$/i.test(n) ? `${n}'` : `${n}'s`);
const listJoin = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);

function subject(pet) {
  const n = Math.max(1, Number(pet.Quantity) || 1);
  const many = n > 1 || Number(pet.Gender) === 3;
  const dog = Number(pet.Type) === 1;
  const age = Number(pet.Age) || 0;
  const baby = age < 12;
  const noun = baby ? (dog ? "puppy" : "kitten") : (dog ? "dog" : "cat");
  const nouns = baby ? (dog ? "puppies" : "kittens") : (dog ? "dogs" : "cats");
  const adj = age <= 3 ? "little" : age < 24 ? "young" : age >= 84 ? "senior" : "gentle";
  const g = Number(pet.Gender);
  const pr = many ? { s: "they", o: "them", p: "their", be: "are", has: "have", v: "" }
    : g === 1 ? { s: "he", o: "him", p: "his", be: "is", has: "has", v: "s" }
      : g === 2 ? { s: "she", o: "her", p: "her", be: "is", has: "has", v: "s" }
        : { s: "they", o: "them", p: "their", be: "are", has: "have", v: "" };
  return { n, many, noun, nouns, adj, pr, name: cleanName(pet.Name), groupCount: n > 1 ? n : null };
}

function facts(pet, many, female) {
  const f = [];
  if (Number(pet.Vaccinated) === 1) f.push("vaccinated");
  if (Number(pet.Dewormed) === 1) f.push("dewormed");
  if (Number(pet.Sterilized) === 1) f.push(female && !many ? "spayed" : "neutered");
  return f;
}

function render(style, pet, ctx, S) {
  const { pr, name, many } = S;
  const where = ctx.state ? ` in ${ctx.state}` : "";
  const count = S.groupCount ? `${S.groupCount} ` : "";
  // "this little kitten" / "these 3 young puppies" / the name
  const whoLong = many ? `these ${count}${S.adj} ${S.nouns}` : `this ${S.adj} ${S.noun}`;
  const who = name || whoLong;
  const homes = many ? "loving homes" : "a loving home";
  const fx = facts(pet, many, Number(pet.Gender) === 2);
  const health = Number(pet.Health);
  const campaign = Boolean(ctx.hasCampaign);
  switch (style) {
    case "intro": {
      const lead = name ? `Meet ${name}, ${many ? `${count}${S.adj} ${S.nouns}` : `a ${S.adj} ${S.noun}`}${where}.`
        : `Meet ${whoLong}${where}.`;
      const ready = fx.length ? `${cap(pr.s)} ${pr.be} ${listJoin(fx)} and ready for ${homes}.` : `${cap(pr.s)} ${pr.be} ready for ${homes}.`;
      return `${lead} ${ready}`;
    }
    case "help": {
      if (!campaign) return `${cap(who)} could use a little help finding ${homes}. One share can reach the right family.`;
      const care = health >= 2 ? "vet care" : "food and vet care";
      if (Number(pet.Fee) === 0) return `${cap(who)} can go home fee-free. Your gift covers ${pr.p} ${care} until ${pr.s} find${pr.v} ${homes}.`;
      return `${cap(who)} could use a little help. Your gift covers ${pr.p} ${care} until ${pr.s} find${pr.v} ${homes}.`;
    }
    case "share": {
      const ref = name ? `${poss(name)} card` : "this card";
      return campaign ? `Can't adopt right now? Sharing ${ref} or giving a little both help ${pr.o} find ${homes}.`
        : `Can't adopt right now? Sharing ${ref} helps ${pr.o} reach the right family.`;
    }
    default: throw new Error(`unknown style ${style}`);
  }
}

/** Default style from the model's risk band. Which style raises more money is unknown; the `copy` event field
 *  records the style so a deployed version could compare them (collection is off). */
export function defaultStyle(riskLevel, hasCampaign) {
  if (riskLevel === "high") return hasCampaign ? "help" : "share";
  return "intro";
}

/**
 * @param {object} pet  form values: Name, Type, Age, Gender, Quantity, Vaccinated, Dewormed, Sterilized, Health, Fee
 * @param {{riskLevel?: "low"|"mid"|"high", state?: string, hasCampaign?: boolean}} ctx
 * @returns {{pick: string, options: {style: string, label: string, text: string}[]}}
 */
export function cardCopy(pet, ctx = {}) {
  const S = subject(pet);
  const options = COPY_STYLES.map((style) => ({ style, label: STYLE_LABEL[style], text: render(style, pet, ctx, S) }));
  return { pick: defaultStyle(ctx.riskLevel, Boolean(ctx.hasCampaign)), options };
}
