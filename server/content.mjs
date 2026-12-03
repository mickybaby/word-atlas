import { readFileSync } from "node:fs";
import { join } from "node:path";

const prompts = JSON.parse(
  readFileSync(
    new URL("../scripts/atlas/prompts.json", import.meta.url),
    "utf8",
  ),
);
export const mediaBits = { img: 1, uk: 2, us: 4, ex: 8, ex2: 16 };
export const mediaKinds = Object.keys(mediaBits);
export const importStages = ["text", ...mediaKinds];
export const stages = ["text", "examples", ...mediaKinds];

export function createCatalog(root, assetsDir) {
  const dir = join(root, assetsDir, "atlas");
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
  const chunks = new Map();
  const byWord = new Map();
  const byId = new Map();
  const key = (word) =>
    word
      .normalize("NFKC")
      .replaceAll("’", "'")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
  index.words.forEach(([id, word], i) => {
    if (!byWord.has(key(word))) byWord.set(key(word), id);
    byId.set(id, Math.floor(i / index.chunk));
  });
  const get = (id) => {
    const chunk = byId.get(id);
    if (chunk === undefined) return null;
    if (!chunks.has(chunk))
      chunks.set(
        chunk,
        JSON.parse(readFileSync(join(dir, "entries", `${chunk}.json`), "utf8")),
      );
    return chunks.get(chunk).find((entry) => entry.id === id) ?? null;
  };
  return {
    get,
    id: index.id,
    key,
    match: (word) => byWord.get(key(word)),
    levels: index.cefr,
    topics: index.topics.map(([id]) => id),
  };
}

export const trimmed = (value, max = 300) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";
const strings = (value, limit) =>
  Array.isArray(value)
    ? value
        .slice(0, limit)
        .map((item) => trimmed(item))
        .filter(Boolean)
    : [];
const objects = (value, limit) =>
  Array.isArray(value)
    ? value.slice(0, limit).filter((item) => item && typeof item === "object")
    : [];

export function cleanEntry(input, id, word, catalog) {
  const value = input && typeof input === "object" ? input : {};
  return {
    id,
    w: word,
    uk: trimmed(value.uk, 100),
    us: trimmed(value.us, 100),
    senses: objects(value.senses, 3)
      .map((s) => ({
        pos: trimmed(s.pos, 30),
        zh: trimmed(s.zh),
        en: trimmed(s.en),
      }))
      .filter((s) => s.zh),
    ex: objects(value.ex, 2).map((e) => ({
      en: trimmed(e.en, 500),
      zh: trimmed(e.zh, 500),
    })),
    col: strings(value.col, 4),
    fam: strings(value.fam, 4),
    syn: strings(value.syn, 3),
    ant: strings(value.ant, 3),
    tip: trimmed(value.tip, 100),
    cefr: catalog.levels.includes(value.cefr) ? value.cefr : "B1",
    topic: catalog.topics.includes(value.topic) ? value.topic : "thinking",
    note: trimmed(value.note ?? value.flag),
    m: 0,
  };
}

export function exampleText(entry, kind) {
  if (kind === "ex" || kind === "ex2")
    return entry.ex[kind === "ex" ? 0 : 1]?.en ?? "";
  return entry.w;
}

export function mediaType(kind, bytes) {
  if (kind === "img") {
    if (
      bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      return "image/png";
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
      return "image/jpeg";
    if (
      bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP"
    )
      return "image/webp";
  } else if (
    bytes.toString("ascii", 0, 3) === "ID3" ||
    (bytes[0] === 255 && (bytes[1] & 224) === 224)
  ) {
    return "audio/mpeg";
  }
  return null;
}

export function createProviders(env, catalog) {
  const textUrl = env.ATLAS_TEXT_URL || env.SUB2_BASE_URL;
  const textNoAuth =
    Boolean(env.ATLAS_TEXT_URL) && env.ATLAS_TEXT_NO_AUTH === "true";
  const textKey = textNoAuth
    ? undefined
    : env.ATLAS_TEXT_KEY || env.SUB2_API_KEY;
  const textEnabled = Boolean(textUrl && (textKey || textNoAuth));
  const imageUrl = env.ATLAS_IMAGE_URL || env.SUB2_BASE_URL;
  const imageKey = env.ATLAS_IMAGE_KEY || env.SUB2_API_KEY;
  const voiceKey = env.ELEVENLABS_API_KEY;
  const flags = {
    text: textEnabled,
    examples: textEnabled,
    img: !!(imageUrl && imageKey),
    uk: !!voiceKey,
    us: !!voiceKey,
    ex: !!voiceKey,
    ex2: !!voiceKey,
  };
  const voices = {
    uk: env.ATLAS_UK_VOICE || "Xb7hH8MSUJpSbSDYk0k2",
    us: env.ATLAS_US_VOICE || "EXAVITQu4vr4xnSDxMaL",
  };
  async function request(url, headers, body, max, timeout) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`生成服务返回 HTTP ${response.status}。`);
      }
      const parts = [];
      let size = 0;
      for await (const part of response.body) {
        size += part.length;
        if (size > max) throw new Error("生成结果超出大小限制。");
        parts.push(part);
      }
      return Buffer.concat(parts);
    } catch (error) {
      if (error.message.startsWith("生成")) throw error;
      throw new Error("生成服务连接失败或超时，可以稍后重试。");
    }
  }
  const compatible = (base, key, endpoint, input, max, timeout) =>
    request(
      base.replace(/\/+$/, "") + endpoint,
      key ? { authorization: `Bearer ${key}` } : {},
      input,
      max,
      timeout,
    );
  const parse = (value) => {
    try {
      return JSON.parse(value);
    } catch {
      throw new Error("生成服务没有返回有效的 JSON。");
    }
  };
  return {
    flags,
    async recommendTopic({ word, hint, topics }) {
      const raw = await compatible(
        textUrl,
        textKey,
        "/chat/completions",
        {
          model: env.ATLAS_TEXT_MODEL || "gpt-6",
          messages: [
            {
              role: "system",
              content:
                'Classify the English word by its intended sense. Choose only one candidate ID. Return JSON {"topic":"ID"}, or {"topic":null} when no candidate fits.',
            },
            {
              role: "user",
              content: JSON.stringify({
                word,
                hint,
                topics: topics.map(({ id, name }) => ({ id, name })),
              }),
            },
          ],
        },
        16000,
        30000,
      );
      const content = parse(raw).choices?.[0]?.message?.content;
      return typeof content === "string"
        ? parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")).topic
        : null;
    },
    async text({ word, hint, level, topic, sense }) {
      const raw = await compatible(
        textUrl,
        textKey,
        "/chat/completions",
        {
          model: env.ATLAS_TEXT_MODEL || "gpt-6",
          messages: [
            {
              role: "system",
              content: sense
                ? 'Write exactly two original example sentences using the supplied English word in its supplied sense. Sentence one: 7–13 words, natural everyday English. Sentence two: 12–22 words, IELTS-style English. Use the word or an inflected form in both. Translate each into natural Chinese. Return only JSON {"ex":[{"en":"…","zh":"…"},{"en":"…","zh":"…"}]}.'
                : prompts.entry.replace(
                    "[TOPICS]",
                    JSON.stringify(catalog.topics),
                  ) +
                  " If the user provides an intended sense, make it the first sense and focus the examples and scene on it.",
            },
            {
              role: "user",
              content: JSON.stringify({
                word,
                intendedSense: hint,
                primarySense: sense,
                cefr: level,
                topic,
              }),
            },
          ],
        },
        256_000,
        90_000,
      );
      const content = parse(raw).choices?.[0]?.message?.content;
      const data =
        typeof content === "string"
          ? parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""))
          : null;
      const entry = sense ? data : data?.entries?.[0];
      if (!entry) throw new Error("生成服务没有返回词条。");
      return entry;
    },
    async asset(kind, entry, scene) {
      if (kind === "img") {
        const meaning = entry.senses[0];
        const raw = await compatible(
          imageUrl,
          imageKey,
          "/images/generations",
          {
            model: env.ATLAS_IMAGE_MODEL || "gpt-image-2.5-flare",
            prompt: `${prompts.image}\n\nScene: ${scene || `An unmistakable visual depiction of “${entry.w}” meaning “${meaning.en || meaning.zh}”.`}`,
            size: "1024x1024",
            quality: "low",
            n: 1,
          },
          14_000_000,
          300_000,
        );
        const b64 = parse(raw).data?.[0]?.b64_json;
        if (typeof b64 !== "string")
          throw new Error("生成服务没有返回图片数据。");
        return Buffer.from(b64, "base64");
      }
      const accent = kind === "us" || kind === "ex2" ? "us" : "uk";
      const text = exampleText(entry, kind);
      if (!text) throw new Error("请先填写这句英文例句。");
      return request(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voices[accent])}?output_format=mp3_44100_64`,
        { "xi-api-key": voiceKey },
        {
          text: kind === "uk" || kind === "us" ? text + "." : text,
          model_id: env.ATLAS_VOICE_MODEL || "eleven_v4_turbo",
          language_code: "en",
        },
        5_000_000,
        75_000,
      );
    },
  };
}
