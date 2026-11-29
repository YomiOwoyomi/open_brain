// Pure functions of the hybrid search. No database and no network, so the
// tests can check each rule directly.
//
// The search makes two token sets from the query:
//   - part tokens, for the substring match (ILIKE) that finds part numbers
//     such as 20x25x1 or AB-1234/5
//   - word tokens, for the full-text match (to_tsquery with the simple
//     configuration)
// Then it merges the vector list and the text list with reciprocal rank
// fusion, and puts each substring match first.

/** A part token needs a minimum of 3 characters, so a token such as "1" does not match almost each row. */
export const MIN_PART_TOKEN = 3;

/**
 * The maximum count of part tokens and word tokens of one query. A long
 * query could otherwise make thousands of tokens, and each part token runs a
 * substring match on each row: a few such calls could hold all pool
 * connections until the statement timeout.
 */
export const MAX_PART_TOKENS = 8;
export const MAX_WORD_TOKENS = 16;

/** The constant of reciprocal rank fusion. */
export const RRF_K = 60;

/**
 * English stop words (Gate 1 item G6). They are removed from the word tokens
 * before the full-text query, because with OR each of them would match
 * almost each row. Part tokens are never removed. The list also has the
 * single letters that an apostrophe leaves (what's gives "what" and "s").
 */
export const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "about", "above", "after", "again", "against", "all", "am", "an", "and", "any", "are", "as", "at",
  "be", "because", "been", "before", "being", "below", "between", "both", "but", "by",
  "can", "could", "d", "did", "do", "does", "doing", "down", "during",
  "each", "few", "for", "from", "further",
  "had", "has", "have", "having", "he", "her", "here", "hers", "herself", "him", "himself", "his", "how",
  "i", "if", "in", "into", "is", "it", "its", "itself",
  "just", "ll", "m", "me", "more", "most", "my", "myself",
  "no", "nor", "not", "now", "of", "off", "on", "once", "only", "or", "other", "our", "ours", "ourselves", "out", "over", "own",
  "re", "s", "same", "she", "should", "so", "some", "such",
  "t", "than", "that", "the", "their", "theirs", "them", "themselves", "then", "there", "these", "they", "this", "those", "through", "to", "too",
  "under", "until", "up", "ve", "very",
  "was", "we", "were", "what", "when", "where", "which", "while", "who", "whom", "why", "will", "with", "would",
  "you", "your", "yours", "yourself", "yourselves",
]);

/** A letter or a digit of any script (assumption A5 of the plan). */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const NOT_LETTER_OR_DIGIT_AT_ENDS = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const HAS_DIGIT = /\p{N}/u;

/** Remove duplicates and keep the first order. */
function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Part tokens: split the query on white space, and remove each character that
 * is not a letter or a digit from the start and the end of each piece. The
 * characters inside the piece stay, so a hyphen, a slash or a period in a
 * part number stays. A piece is a part token if it contains a digit and has
 * a minimum of 3 characters. (A number such as 2024 is a part token too;
 * Gap G5 of the plan accepts that.)
 *
 * Only the MAX_PART_TOKENS longest tokens are kept (the longest token is the
 * most specific). Equal lengths keep the order of the query.
 *
 * Example: "What size is 20x25x1?" gives ["20x25x1"].
 */
export function partTokens(query: string): string[] {
  const tokens = unique(
    query
      .split(/\s+/u)
      .map((piece) => piece.replace(NOT_LETTER_OR_DIGIT_AT_ENDS, ""))
      .filter((piece) => HAS_DIGIT.test(piece) && [...piece].length >= MIN_PART_TOKEN),
  );
  if (tokens.length <= MAX_PART_TOKENS) return tokens;
  // Array.prototype.sort is stable, so equal lengths keep their order.
  return [...tokens].sort((a, b) => [...b].length - [...a].length).slice(0, MAX_PART_TOKENS);
}

/**
 * Word tokens: split the query on each character that is not a letter or a
 * digit, make the pieces lowercase, and remove the stop words. Each token has
 * only letters and digits, so it is safe in a tsquery with no escape.
 *
 * Only the first MAX_WORD_TOKENS tokens are kept.
 *
 * Example: "what is the paint colour of the bedroom" gives
 * ["paint", "colour", "bedroom"].
 */
export function wordTokens(query: string): string[] {
  return unique(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 0 && LETTER_OR_DIGIT.test(w) && !STOP_WORDS.has(w)),
  ).slice(0, MAX_WORD_TOKENS);
}

/**
 * The tsquery text for the word tokens, joined with OR. Null when there is
 * no word token: then the search does not run the full-text match.
 */
export function toTsQuery(words: readonly string[]): string | null {
  return words.length === 0 ? null : words.join(" | ");
}

/** Escape the LIKE wildcards % and _ and the escape character \ itself. */
export function escapeLike(token: string): string {
  return token.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** One row of the text list: its id and true when it is a substring match. */
export interface TextHit {
  id: string;
  substring: boolean;
}

/**
 * Merge the two lists and give the final order.
 *
 * 1. Score: reciprocal rank fusion with the constant 60. The score of a row
 *    is the sum of 1 / (60 + rank) over the lists that contain it (rank 1 is
 *    the first row).
 * 2. Order: each substring match goes before each row without one. In each
 *    group, the score gives the order. Equal scores keep the order of first
 *    appearance (the vector list first, then the text list).
 * 3. The first `limit` ids are returned.
 *
 * Rule 2 makes an exact part number the first result for all vector ranks.
 */
export function fuseResults(vectorIds: readonly string[], textHits: readonly TextHit[], limit: number): string[] {
  const score = new Map<string, number>();
  const substring = new Set<string>();
  const firstSeen = new Map<string, number>();
  const add = (id: string, rank: number) => {
    score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + rank));
    if (!firstSeen.has(id)) firstSeen.set(id, firstSeen.size);
  };
  vectorIds.forEach((id, i) => add(id, i + 1));
  textHits.forEach((hit, i) => {
    add(hit.id, i + 1);
    if (hit.substring) substring.add(hit.id);
  });
  return [...score.keys()]
    .sort((a, b) => {
      const group = Number(substring.has(b)) - Number(substring.has(a));
      if (group !== 0) return group;
      const diff = (score.get(b) ?? 0) - (score.get(a) ?? 0);
      if (diff !== 0) return diff;
      return (firstSeen.get(a) ?? 0) - (firstSeen.get(b) ?? 0);
    })
    .slice(0, limit);
}

/** The size of each candidate list: max(20, limit) (decision 1 of the owner). */
export function candidateCount(limit: number): number {
  return Math.max(20, limit);
}
