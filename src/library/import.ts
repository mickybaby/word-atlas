import type { InputRow } from "./client";
import type { Atlas } from "../atlas/types";

const headers: Record<string, keyof InputRow> = {
  word: "word",
  单词: "word",
  cefr: "cefr",
  难度: "cefr",
  topic: "topic",
  主题: "topic",
  hint: "hint",
  提示: "hint",
  义项提示: "hint",
};

export const wordKey = (word: string) =>
  word
    .normalize("NFKC")
    .replaceAll("’", "'")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

function readCsv(source: string) {
  const records: { line: number; values: string[] }[] = [];
  let values: string[] = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;
  let line = 1;
  let start = 1;
  const fieldEnd = () => {
    values.push(field.trim());
    field = "";
    afterQuote = false;
  };
  const rowEnd = () => {
    fieldEnd();
    if (values.some(Boolean)) records.push({ line: start, values });
    values = [];
  };
  const input = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
        afterQuote = true;
      } else {
        field += char;
        if (char === "\n") line++;
      }
    } else if (char === "," || char === "\n") {
      if (char === ",") fieldEnd();
      else {
        rowEnd();
        start = ++line;
      }
    } else if (char === '"' && !field && !afterQuote) quoted = true;
    else if (char === '"' || (afterQuote && char.trim()))
      throw new Error(`第 ${line} 行的 CSV 引号有误。`);
    else if (!afterQuote) field += char;
  }
  if (quoted) throw new Error(`第 ${start} 行的 CSV 引号未闭合。`);
  rowEnd();
  return records;
}

export function parseImport(
  source: string,
  csv: boolean,
  atlas: Atlas,
  defaults: Omit<InputRow, "word">,
) {
  const errors: string[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  let fields: (keyof InputRow | undefined)[] = ["word"];
  const records = csv
    ? readCsv(source)
    : source
        .split(/\r?\n/)
        .map((word, i) => ({ values: [word.trim()], line: i + 1 }));
  if (csv) {
    fields = (records.shift()?.values ?? []).map(
      (name) => headers[name.toLowerCase()],
    );
    if (
      !fields.includes("word") ||
      fields.filter((value) => value === "word").length > 1
    )
      throw new Error("CSV 需要一列名为 word 或「单词」的表头。");
  }
  const rows: InputRow[] = [];
  for (const { values, line } of records) {
    if (!values.some(Boolean)) continue;
    const row: InputRow = { word: "", ...defaults };
    fields.forEach((field, index) => {
      if (field && values[index]) row[field] = values[index];
    });
    if (!/^[A-Za-z][A-Za-z0-9 .'’\-]{0,79}$/.test(row.word)) {
      errors.push(`第 ${line} 行的单词或短语格式有误。`);
      continue;
    }
    if (row.cefr) row.cefr = row.cefr.toUpperCase();
    if (row.topic)
      row.topic =
        atlas.topics.find(
          ([id, label]) =>
            label === row.topic || id === row.topic?.toLowerCase(),
        )?.[0] ?? row.topic;
    if (
      (row.cefr && !atlas.cefr.includes(row.cefr)) ||
      (row.topic && !atlas.topics.some(([id]) => id === row.topic))
    ) {
      errors.push(`第 ${line} 行（${row.word}）的难度或主题不在现有分类中。`);
      continue;
    }
    const key = wordKey(row.word);
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    rows.push(row);
  }
  if (rows.length > 50) errors.push("每批最多添加 50 个词，请分批导入。");
  return { rows, errors, duplicates };
}
