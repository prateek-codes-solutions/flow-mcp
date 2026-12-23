// UGC Ad Maker: the pure part. Clip plan, credit maths, account choice, script prompt for Antigravity and the Flow
// prompt. No I/O here, so every rule the owner fixed is covered by test/ugc.test.mjs.

export type Length = 16 | 32;
export type Resolution = "720p" | "360p";
export type Language = "Hinglish" | "Hindi" | "English";
export type AccountNo = 1 | 2;

export interface Clip {
  n: number;
  seconds: number;
  account: AccountNo;
}

export interface CostRow {
  clip: number;
  seconds: number;
  account: AccountNo;
  credits: number;
  creditsLeftAfter: number;
}

export type Choice =
  | { ok: true; clips: Clip[]; rows: CostRow[]; total: number; perAccount: Partial<Record<AccountNo, number>> }
  | { ok: false; message: string };

export interface AdInput {
  productName: string;
  productDescription: string;
  speech: string;
  language: Language;
  productPhoto: string;
  modelPhoto: string;
}

export interface Script {
  model_description: string;
  pronoun: "she" | "he";
  outfit: string;
  product_look: string;
  label_text: string;
  location: string;
  lighting: string;
  voice: string;
  clips: { line: string; camera: string }[];
}

export const FLOW_MODEL = "Omni 1.2 Flash";

// 16 s = 10 + 6 on one account. 32 s = that block twice, the second on account 2.
export function clipPlan(length: Length): Clip[] {
  const block = (first: number, account: AccountNo): Clip[] => [
    { n: first, seconds: 10, account },
    { n: first + 1, seconds: 6, account },
  ];
  return length === 32 ? [...block(1, 1), ...block(3, 2)] : block(1, 1);
}

// Omni 1.2 Flash: 1 credit a second at 360p, 3 at 720p.
export const clipCost = (seconds: number, resolution: Resolution): number => seconds * (resolution === "720p" ? 3 : 1);

const blockCost = (resolution: Resolution) => clipCost(10, resolution) + clipCost(6, resolution);

function rowsFor(clips: Clip[], resolution: Resolution, credits: Partial<Record<AccountNo, number>>): CostRow[] {
  const left: Partial<Record<AccountNo, number>> = { ...credits };
  return clips.map((c) => {
    const cost = clipCost(c.seconds, resolution);
    left[c.account] = (left[c.account] ?? 0) - cost;
    return { clip: c.n, seconds: c.seconds, account: c.account, credits: cost, creditsLeftAfter: left[c.account]! };
  });
}

const known = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n);

// Decided before anything is spent. A 16 s ad runs wholly on account 1, or wholly on account 2 when account 1 is short
// and account 2 is signed in with enough. A 32 s reel needs each account to cover its own 16 s block.
export function chooseAccounts(
  length: Length,
  resolution: Resolution,
  credits: Partial<Record<AccountNo, number>>,
  signedIn: Partial<Record<AccountNo, boolean>>,
): Choice {
  const need = blockCost(resolution);
  const cheaper = resolution === "720p" ? ` A 360p draft would need ${blockCost("360p")} per account.` : "";
  const finish = (clips: Clip[]): Choice => {
    const rows = rowsFor(clips, resolution, credits);
    const perAccount: Partial<Record<AccountNo, number>> = {};
    for (const r of rows) perAccount[r.account] = (perAccount[r.account] ?? 0) + r.credits;
    return { ok: true, clips, rows, total: rows.reduce((s, r) => s + r.credits, 0), perAccount };
  };
  if (!signedIn[1]) return { ok: false, message: "Account 1 is not signed in. Click \"Sign in\" for Account 1 first." };

  if (length === 16) {
    const c1 = credits[1];
    if (known(c1) && c1 >= need) return finish(clipPlan(16));
    const c2 = credits[2];
    if (signedIn[2] && known(c2) && c2 >= need) return finish(clipPlan(16).map((c) => ({ ...c, account: 2 as AccountNo })));
    const one = known(c1) ? `Account 1 has ${c1} credits` : "Account 1's credits could not be read";
    const two = !signedIn[2]
      ? " Account 2 is not signed in, so it could not be used instead."
      : known(c2)
        ? ` Account 2 has ${c2} credits, also not enough.`
        : " Account 2's credits could not be read.";
    return { ok: false, message: `${one}, but this 16-second ad needs ${need} credits on one account.${two}${cheaper} Nothing was spent.` };
  }

  if (!signedIn[2]) return { ok: false, message: "A 32-second reel needs both accounts. Click \"Sign in\" for Account 2 first. Nothing was spent." };
  const short = ([1, 2] as AccountNo[])
    .filter((a) => !(known(credits[a]) && credits[a]! >= need))
    .map((a) => {
      const clips = a === 1 ? "clips 1 and 2" : "clips 3 and 4";
      return known(credits[a])
        ? `Account ${a} has ${credits[a]} credits but needs ${need} for its half of the reel (${clips}).`
        : `Account ${a}'s credits could not be read (it needs ${need} for ${clips}).`;
    });
  if (short.length) return { ok: false, message: `${short.join(" ")}${cheaper} Nothing was spent.` };
  return finish(clipPlan(32));
}

// About 2.5 spoken words a second plus a little slack: 27 words for a 10 s clip, 16 for a 6 s one.
export const wordLimit = (seconds: number): number => Math.floor(seconds * 2.7);

export const countWords = (text: string): number => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

export interface LongLine {
  clip: number;
  seconds: number;
  words: number;
  limit: number;
  line: string;
}

// Lines that would not fit their clip when spoken at a natural pace. Empty means the script fits.
export function tooLong(script: Script): LongLine[] {
  const plan = clipPlan(script.clips.length === 4 ? 32 : 16);
  return script.clips.flatMap((c, i) => {
    const seconds = plan[i]?.seconds ?? 6;
    const words = countWords(c.line);
    const limit = wordLimit(seconds);
    return words > limit ? [{ clip: i + 1, seconds, words, limit, line: c.line }] : [];
  });
}

const LANGUAGE_NOTE: Record<Language, string> = {
  Hinglish: "Hinglish: Hindi written in Roman (English) letters, mixed naturally with everyday English words, the way young people in India talk",
  Hindi: "Hindi, written in Roman (English) letters, not Devanagari, because the video model reads Roman letters more reliably",
  English: "English, natural and conversational",
};

const ROLES: Record<Length, string[]> = {
  16: ["hook plus the main benefit", "call to action"],
  32: ["hook plus the problem the product solves", "introduce the product by name", "the benefits", "call to action"],
};

export function agyPrompt(input: AdInput, length: Length, retryNote?: string): string {
  const plan = clipPlan(length);
  const clipLines = plan
    .map((c, i) => `- Clip ${c.n}: ${c.seconds} seconds, about ${Math.round(c.seconds * 2.5)} words, never more than ${wordLimit(c.seconds)} words. Role: ${ROLES[length][i]}.`)
    .join("\n");
  return [
    "Do not run any shell commands. Do not create, edit or delete any files.",
    `Open these two images with your file viewing tool: ${input.productPhoto} and ${input.modelPhoto}`,
    "The first image is the product. The second image is the person who will speak in the ad.",
    "",
    `You are writing the script for a ${length}-second vertical UGC (user-generated content) video ad, made of ${plan.length} clips that play one after another. Each clip is generated separately by an AI video model, so every description must be precise and complete.`,
    "",
    `Product name: ${input.productName}`,
    `Product description (from the seller): ${input.productDescription}`,
    `What the speaker should say and how (the seller's own words): ${input.speech}`,
    `Spoken language: ${LANGUAGE_NOTE[input.language]}.`,
    "",
    "Clip plan:",
    clipLines,
    "",
    "Rules for the spoken lines:",
    `- Speak at about 2.5 words per second. Count the words: never more than ${plan.map((c) => `${wordLimit(c.seconds)} words for clip ${c.n}`).join(", ")}.`,
    "- Use only benefits and claims that are written in the product description or the speech notes above. Invent no health or medical claims, no prices, no discounts or offers, no links, no phone numbers.",
    `- Write every spoken line in ${LANGUAGE_NOTE[input.language]}. No emojis, no hashtags, no stage directions inside the line.`,
    "- The lines must flow as one continuous ad, as if the same person keeps talking across the cuts.",
    "",
    "Rules for the descriptions (written in English):",
    "- Describe the person and the product ONLY from what you see in the two photos. Do not guess anything you cannot see.",
    "- model_description: one or two sentences on the person's apparent age range, gender, skin tone, face, hair and build, starting with \"A\" (for example \"A woman in her late twenties with ...\").",
    "- pronoun: \"she\" or \"he\", matching the person in the photo.",
    "- outfit: one sentence on exactly what they wear in the photo, starting with the pronoun (for example \"She wears ...\").",
    "- product_look: the container type, colours, lid or cap, shape and size, as seen in the photo. No sentence start, just the description.",
    "- label_text: the exact words printed on the product label, copied letter for letter. If you cannot read it, write the product name.",
    "- location: one sentence on a plausible, simple, real home location for this ad (for example a bright bedroom or a kitchen), the same in every clip.",
    "- lighting: one sentence on soft natural light that suits that location.",
    `- voice: one sentence on the voice character (age, warmth, energy) ending with "speaking natural ${input.language}".`,
    "- camera (one per clip): always \"a phone propped on a stand ...\", static and locked-off, in the same place for every clip; only the distance, height or angle changes between clips (for example a close medium shot in one clip and a slightly wider chest-up shot in the next). Never handheld, never moving.",
    ...(retryNote ? ["", retryNote] : []),
    "",
    "Answer only with the JSON object the schema asks for.",
  ].join("\n");
}

export function retryNoteFor(lines: LongLine[]): string {
  return [
    "IMPORTANT: your previous answer had spoken lines that are too long to say in their clip. Rewrite them shorter, keeping the meaning:",
    ...lines.map((l) => `- Clip ${l.clip} (${l.seconds} s) had ${l.words} words; it must be ${l.limit} words or fewer. It was: "${l.line}"`),
  ].join("\n");
}

const TEXT_FIELDS = ["model_description", "outfit", "product_look", "label_text", "location", "lighting", "voice"] as const;

export function scriptSchema(clipCount: number): object {
  const text = { type: "string", minLength: 1 };
  return {
    type: "object",
    additionalProperties: false,
    required: [...TEXT_FIELDS, "pronoun", "clips"],
    properties: {
      ...Object.fromEntries(TEXT_FIELDS.map((f) => [f, text])),
      pronoun: { type: "string", enum: ["she", "he"] },
      clips: {
        type: "array",
        minItems: clipCount,
        maxItems: clipCount,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["line", "camera"],
          properties: { line: text, camera: text },
        },
      },
    },
  };
}

const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function validScript(raw: unknown, clipCount: number): Script {
  if (!raw || typeof raw !== "object") throw new Error("Antigravity's answer did not contain a script.");
  const s = raw as Record<string, unknown>;
  for (const f of TEXT_FIELDS) if (!isText(s[f])) throw new Error(`Antigravity's script is missing "${f}".`);
  if (s.pronoun !== "she" && s.pronoun !== "he") throw new Error(`Antigravity's script has pronoun "${String(s.pronoun)}"; it must be "she" or "he".`);
  if (!Array.isArray(s.clips)) throw new Error("Antigravity's script has no clips.");
  if (s.clips.length !== clipCount) throw new Error(`Antigravity wrote ${s.clips.length} clips; this ad needs ${clipCount}.`);
  const clips = s.clips.map((c: unknown, i: number) => {
    const clip = (c ?? {}) as Record<string, unknown>;
    if (!isText(clip.line) || !isText(clip.camera)) throw new Error(`Antigravity's clip ${i + 1} is missing its line or camera.`);
    return { line: clip.line.trim(), camera: clip.camera.trim() };
  });
  const out = Object.fromEntries(TEXT_FIELDS.map((f) => [f, (s[f] as string).trim()])) as Omit<Script, "pronoun" | "clips">;
  return { ...out, pronoun: s.pronoun, clips };
}

// agy prints one JSON line: {"conversation_id","status","response","structured_output","usage"}. The script is in
// structured_output; response (the same JSON as text, maybe fenced) is the fallback.
export function parseAgyOutput(stdout: string, clipCount: number): Script {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .pop();
  if (!line) throw new Error("Antigravity gave no answer.");
  let outer: Record<string, unknown>;
  try {
    outer = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error("Antigravity's answer was not valid JSON.");
  }
  if (outer.status !== undefined && outer.status !== "SUCCESS") {
    const why = isText(outer.response) ? `: ${outer.response.slice(0, 300)}` : "";
    throw new Error(`Antigravity did not finish the script (status ${String(outer.status)})${why}`);
  }
  if (outer.structured_output && typeof outer.structured_output === "object") return validScript(outer.structured_output, clipCount);
  if (isText(outer.response)) {
    const text = outer.response.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    let inner: unknown;
    try {
      inner = JSON.parse(text);
    } catch {
      throw new Error("Antigravity answered, but not with the script in the expected format.");
    }
    return validScript(inner, clipCount);
  }
  throw new Error("Antigravity's answer did not contain a script.");
}

const sentence = (s: string) => {
  const t = s.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
};
const bare = (s: string) => s.trim().replace(/[.\s]+$/, "");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const SPOKEN: Record<Language, string> = { Hinglish: "Hinglish", Hindi: "Hindi", English: "English" };

// The first block is byte-identical in every clip of an ad, so the clips match; only the camera and the line differ.
export function flowPrompt(script: Script, productName: string, clipIndex: number, seconds: number, language: Language): string {
  const p = script.pronoun;
  const shared = [
    sentence(script.model_description),
    sentence(script.outfit),
    `${cap(p)} holds ${bare(productName)} still near the lens, at chest height with the label facing the camera. ${bare(productName)}: ${bare(script.product_look)}.`,
    `The label reads: "${bare(script.label_text)}".`,
    "The product stays upright, the same way up, in every frame.",
    sentence(script.location),
    sentence(script.lighting),
    sentence(script.voice),
    "Vertical 9:16, authentic UGC phone-video look, speech with lip movements synced exactly to the words, no on-screen text.",
  ].join(" ");
  const clip = script.clips[clipIndex];
  const talk = (seconds - 0.5).toFixed(1);
  const line = clip.line.trim().replace(/"/g, "'");
  return (
    `${shared}\n\nCamera: ${sentence(clip.camera)}\n\n` +
    `Timeline: 0.0-${talk} s: ${p} looks into the camera and says in ${SPOKEN[language]}, "${line}" while holding the product still. ` +
    `${talk}-${seconds.toFixed(1)} s: ${p} keeps smiling at the camera, holding the product still.`
  );
}
