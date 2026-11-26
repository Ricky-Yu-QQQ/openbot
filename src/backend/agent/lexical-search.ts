export const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const WORD_RUN = /[\p{L}\p{N}\p{M}]+/gu;
const MAX_UNSPACED_BIGRAMS = 24;

export interface LexicalQueryTokens {
  readonly phrase: string;
  readonly spacedTerms: readonly string[];
  readonly unspacedRuns: readonly string[];
  readonly unspacedBigrams: readonly string[];
  readonly matchTokens: readonly string[];
}

export interface LexicalMatchScore {
  readonly matched: boolean;
  readonly exactPhrase: boolean;
  readonly fullRunHits: number;
  readonly tokenHits: number;
  readonly tokenRatio: number;
}

export function normalizeLexicalText(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function tokenizeLexicalQuery(query: string): LexicalQueryTokens {
  const phrase = normalizeLexicalText(query);
  const spacedTerms: string[] = [];
  const unspacedRuns: string[] = [];
  const unspacedBigrams: string[] = [];

  for (const match of phrase.match(WORD_RUN) ?? []) {
    for (const segment of splitByUnspacedScript(match)) {
      if (segment.unspaced) {
        unspacedRuns.push(segment.text);
        const chars = Array.from(segment.text);
        if (chars.length <= 2) {
          unspacedBigrams.push(segment.text);
        } else {
          for (let index = 0; index < chars.length - 1; index += 1) {
            unspacedBigrams.push(`${chars[index]}${chars[index + 1]}`);
          }
        }
      } else {
        spacedTerms.push(segment.text);
      }
    }
  }

  const uniqueSpaced = [...new Set(spacedTerms)];
  const uniqueRuns = [...new Set(unspacedRuns)];
  const uniqueBigrams = [...new Set(unspacedBigrams)].slice(0, MAX_UNSPACED_BIGRAMS);
  return {
    phrase,
    spacedTerms: uniqueSpaced,
    unspacedRuns: uniqueRuns,
    unspacedBigrams: uniqueBigrams,
    matchTokens: [...uniqueSpaced, ...uniqueBigrams],
  };
}

export function scoreLexicalText(text: string, query: LexicalQueryTokens): LexicalMatchScore {
  if (query.matchTokens.length === 0) {
    return { matched: false, exactPhrase: false, fullRunHits: 0, tokenHits: 0, tokenRatio: 0 };
  }
  const normalized = normalizeLexicalText(text);
  const exactPhrase = query.phrase.length > 0 && normalized.includes(query.phrase);
  const fullRunHits = query.unspacedRuns.filter((run) => normalized.includes(run)).length;
  const tokenHits = query.matchTokens.filter((token) => normalized.includes(token)).length;
  const tokenRatio = tokenHits / query.matchTokens.length;
  return {
    matched: tokenHits > 0,
    exactPhrase,
    fullRunHits,
    tokenHits,
    tokenRatio,
  };
}

export function compareLexicalScores(left: LexicalMatchScore, right: LexicalMatchScore): number {
  return (
    Number(right.exactPhrase) - Number(left.exactPhrase) ||
    right.fullRunHits - left.fullRunHits ||
    right.tokenHits - left.tokenHits ||
    right.tokenRatio - left.tokenRatio
  );
}

export function sqliteLikeTerms(query: LexicalQueryTokens, maxTerms = 16): string[] {
  return [...new Set([...query.spacedTerms, ...query.unspacedBigrams])].slice(0, maxTerms);
}

function splitByUnspacedScript(run: string): { text: string; unspaced: boolean }[] {
  const segments: { text: string; unspaced: boolean }[] = [];
  let current = "";
  let currentUnspaced: boolean | null = null;
  for (const char of Array.from(run)) {
    const unspaced = UNSPACED_SCRIPT.test(char);
    if (currentUnspaced === null || currentUnspaced === unspaced) {
      current += char;
      currentUnspaced = unspaced;
    } else {
      segments.push({ text: current, unspaced: currentUnspaced });
      current = char;
      currentUnspaced = unspaced;
    }
  }
  if (current.length > 0 && currentUnspaced !== null) {
    segments.push({ text: current, unspaced: currentUnspaced });
  }
  return segments;
}
