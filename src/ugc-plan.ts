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
  English: "casual, conversational English",
};

const ROLES: Record<Length, string[]> = {
  16: ["hook, my problem, and what changed once I started using the product (name it here, naturally)", "the payoff, then my personal recommendation as the call to action"],
  32: [
    "hook and my problem",
    "how I discovered the product (name it here, naturally)",
    "what changed for me: the benefits from the description, told as moments I lived",
    "the payoff, then my personal recommendation as the call to action",
  ],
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
    `You are writing the script for a vertical UGC (user-generated content) video ad of about ${length} seconds, made of ${plan.length} clips that play one after another. Each clip is generated separately by an AI video model, so every description must be precise and complete.`,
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
    '- Clip 1 opens with a scroll-stopping hook in its first 2 seconds, in the first person: a specific, relatable everyday moment of the problem (lying awake at 2 am scrolling, dragging through the 4 pm slump, snapping at people when stressed), a surprising confession, or a bold "I didn\'t believe this either" line. Never open with "Guys", "Hello everyone", "Kya aap...", "Agar aapko ... chahiye", or the product name.',
    "- Sound like a real friend sending a voice note, not an advert: first person (main, mujhe in Hinglish and Hindi), short punchy sentences of 3 to 8 words, contractions and natural fillers used sparingly (yaar, honestly, sach bataun), one emotion per clip, concrete details instead of adjectives.",
    "- Follow each clip's role above as one story. Every clip ends on a complete sentence; clip 1 ends on a line that makes you want to hear the next one.",
    '- The call to action is a friend\'s nudge ("Trust me, ek baar try karke dekho", "Main toh ab iske bina nahi sota"). Never "order karna", "wait mat karna", "link pe click karo" or any other sales line.',
    '- If the seller\'s own words above say where to buy (for example "link in bio"), the last clip must mention it, said the way a friend would ("Link bio mein hai, ek baar dekh lena"). If they do not, never mention a link.',
    "- Silently draft three different hooks, pick the most scroll-stopping one, and return only the final script.",
    "- The tone, in two Hinglish examples for other products (learn the tone, do not copy them):",
    '  Bland: "Agar aapko glowing skin chahiye, toh yeh serum zaroor try karo, bahut accha hai."',
    '  Catchy: "Main roz concealer se dark spots chhupati thi. Ab? Bina makeup bahar nikal jaati hoon."',
    '  Bland: "Yeh protein bar healthy bhi hai aur tasty bhi, aaj hi order karo."',
    '  Catchy: "Shaam ko chips ka packet khatam, phir guilt. Ab bag mein bas yeh bar rehta hai."',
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

export interface SpeechWindow {
  start: number;
  end: number;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

// Where the talking is in a clip, from its RMS level (dB) per `step`-second window. Flow's clips carry up to 1.3 s of
// room tone around the line (owner, 2026-12-23: "at the 9th second the video feels like not speaking"). The threshold
// adapts to the clip's own floor; two loud windows in a row are needed, so a click is not speech. Pauses inside the
// line (breaths, dips between words) are never looked at: only the first and last speech are.
// ponytail: 10th-percentile floor assumes at least ~10% of the clip is room tone; a wall-to-wall talking clip reads a
// speech level as its floor and could lose quiet first/last words - use a fixed floor then.
export function speechWindow(levels: number[], step = 0.05): SpeechWindow | null {
  if (levels.length < 2) return null;
  const floor = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.1)];
  const threshold = Math.max(floor + 8, -34);
  let first = -1;
  let last = -1;
  for (let i = 0; i + 1 < levels.length; i++) {
    if (levels[i] < threshold || levels[i + 1] < threshold) continue;
    if (first < 0) first = i;
    last = i + 1;
  }
  if (first < 0) return null;
  const start = first * step;
  const end = (last + 1) * step;
  return end - start >= 1 ? { start: r3(start), end: r3(end) } : null;
}

export interface ClipTrim {
  from: number;
  to: number;
  fade_in?: number;
  fade_out?: number;
  crop?: { w: number };
}

// flow_assemble trims that cut each clip tight around its speech: a normal UGC jump cut from the last word of one clip
// to the first word of the next. A little air is kept on each side, more at the very end so the ad does not stop dead.
// A clip with no clear speech window is kept whole. Every second clip punches in slightly, so the cut reads as an
// intentional jump cut and not a glitch. 0.9, not a subtler 0.92: 0.92 of 360x640 or 720x1280 is not a whole even size, so
// flow_assemble scaled the clip back 1-2 px narrow and padded a black line down its right edge; 0.9 is exact at both.
export function clipTrims(windows: (SpeechWindow | null)[], durations: number[]): ClipTrim[] {
  const last = windows.length - 1;
  return windows.map((w, i) => {
    const d = durations[i];
    const from = w ? r3(Math.max(0, w.start - (i === 0 ? 0.08 : 0.12))) : 0;
    const to = w ? r3(Math.min(d, w.end + (i === last ? 0.6 : 0.25))) : d;
    return {
      from,
      to,
      ...(from > 0.01 ? { fade_in: 0.03 } : {}),
      ...(to < d - 0.01 ? { fade_out: 0.06 } : {}),
      ...(i % 2 === 1 ? { crop: { w: 0.9 } } : {}),
    };
  });
}

export const keptSeconds = (trims: ClipTrim[]): number => r3(trims.reduce((s, t) => s + t.to - t.from, 0));

// A short soft dissolve at every join (owner's pick after watching previews, 2026-12-23). Each join overlaps the clips by
// its length, so the ad is that much shorter per join.
export const TRANSITION = { type: "dissolve", seconds: 0.2 } as const;
export const expectedSeconds = (trims: ClipTrim[]): number => r3(keptSeconds(trims) - TRANSITION.seconds * Math.max(0, trims.length - 1));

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
