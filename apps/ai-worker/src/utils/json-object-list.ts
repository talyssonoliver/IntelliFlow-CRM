/** Longest answer that is searched, and how many opening brackets are tried in it. */
const MAX_TEXT_LENGTH = 50_000;
const MAX_CANDIDATES = 100;

type JsonObject = Record<string, unknown>;

/** Index of the bracket that closes the one at `start`; brackets inside strings do not count. */
function closingBracket(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '[') depth++;
    else if (char === ']' && --depth === 0) return i;
  }
  return -1;
}

function parseObjectList(json: string, requiredKey: string): JsonObject[] | null {
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return null;
    const complete = value.filter(
      (item): item is JsonObject => typeof item === 'object' && item !== null && requiredKey in item
    );
    return complete.length > 0 ? complete : null;
  } catch {
    return null;
  }
}

/**
 * Find the JSON list of objects in an AI answer that may also hold prose or a code fence.
 *
 * Square brackets inside the list's own text ("Hi [Name]") are part of that text, and a bracketed
 * word before the list is skipped. Only objects with `requiredKey` are kept, so a smaller list
 * nested in a cut-off answer is not taken for the list that was asked for.
 */
export function findJsonObjectList(text: string, requiredKey: string): JsonObject[] | null {
  const searched = text.slice(0, MAX_TEXT_LENGTH);
  let start = searched.indexOf('[');
  for (let tried = 0; start !== -1 && tried < MAX_CANDIDATES; tried++) {
    const end = closingBracket(searched, start);
    const list = end === -1 ? null : parseObjectList(searched.slice(start, end + 1), requiredKey);
    if (list) return list;
    start = searched.indexOf('[', start + 1);
  }
  return null;
}
