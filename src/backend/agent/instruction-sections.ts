export type InstructionSectionStability = "session" | "turn";

export interface InstructionSection {
  readonly id: string;
  readonly stability: InstructionSectionStability;
  readonly priority: number;
  readonly required?: boolean;
  readonly maxBytes?: number;
  readonly content: string;
}

export interface InstructionPipelineOptions {
  readonly maxBytes?: number;
}

export interface RenderedInstructionSections {
  readonly text: string;
  readonly includedIds: readonly string[];
  readonly omittedIds: readonly string[];
  readonly truncatedIds: readonly string[];
  readonly totalBytes: number;
}

export function renderInstructionSections(
  sections: readonly InstructionSection[],
  options: InstructionPipelineOptions = {},
): RenderedInstructionSections {
  const truncatedIds: string[] = [];
  const prepared = sections
    .map((section, index) => {
      if (section.content.length === 0) return null;
      if (section.maxBytes === undefined || Buffer.byteLength(section.content, "utf8") <= section.maxBytes) {
        return { index, section, content: section.content };
      }
      truncatedIds.push(section.id);
      return { index, section, content: truncateUtf8(section.content, section.maxBytes) };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null && entry.content.length > 0);

  if (options.maxBytes === undefined) {
    const text = prepared.map((entry) => entry.content).join("\n");
    return {
      text,
      includedIds: prepared.map((entry) => entry.section.id),
      omittedIds: [],
      truncatedIds,
      totalBytes: Buffer.byteLength(text, "utf8"),
    };
  }

  const selected = new Set<number>();
  let usedBytes = 0;

  for (const entry of prepared) {
    if (entry.section.required !== true) continue;
    selected.add(entry.index);
    usedBytes += Buffer.byteLength(entry.content, "utf8") + (selected.size > 1 ? 1 : 0);
  }

  const optional = prepared
    .filter((entry) => entry.section.required !== true)
    .sort((left, right) => left.section.priority - right.section.priority || left.index - right.index);

  const omittedIds: string[] = [];
  for (const entry of optional) {
    const entryBytes = Buffer.byteLength(entry.content, "utf8") + (selected.size > 0 ? 1 : 0);
    if (usedBytes + entryBytes <= options.maxBytes) {
      selected.add(entry.index);
      usedBytes += entryBytes;
    } else {
      omittedIds.push(entry.section.id);
    }
  }

  const ordered = prepared.filter((entry) => selected.has(entry.index));
  const text = ordered.map((entry) => entry.content).join("\n");
  return {
    text,
    includedIds: ordered.map((entry) => entry.section.id),
    omittedIds,
    truncatedIds,
    totalBytes: Buffer.byteLength(text, "utf8"),
  };
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const codepoints = Array.from(text);
  if (maxBytes < ellipsisBytes) {
    let result = "";
    let bytes = 0;
    for (const char of codepoints) {
      const charBytes = Buffer.byteLength(char, "utf8");
      if (bytes + charBytes > maxBytes) break;
      result += char;
      bytes += charBytes;
    }
    return result;
  }
  const limit = maxBytes - ellipsisBytes;
  let result = "";
  let bytes = 0;
  for (const char of codepoints) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > limit) break;
    result += char;
    bytes += charBytes;
  }
  return `${result}${ellipsis}`;
}
