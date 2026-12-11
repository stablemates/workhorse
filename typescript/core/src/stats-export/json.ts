/**
 * Compare two texts in code-point order, which is the byte order of their UTF-8 forms.
 *
 * JavaScript compares UTF-16 code units, and that order differs from the byte order for a
 * character above U+FFFF against one from U+E000 to U+FFFF.
 */
export function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = a[index]!.codePointAt(0)! - b[index]!.codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

const encoder = new TextEncoder();

/** The number of bytes of the UTF-8 form of a text. */
export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

/** The UTF-8 bytes of a text. */
export function utf8Bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

/**
 * How {@link orderedJson} writes the members of one object.
 *
 * `order` lists the known keys first, in that order. Each other key follows in code-point order.
 * `children` gives the shape of the value of one key, `each` the shape of every member value, and
 * `items` the shape of every array element.
 */
export interface JsonShape {
  order?: readonly string[];
  children?: Readonly<Record<string, JsonShape>>;
  each?: JsonShape;
  items?: JsonShape;
  /** Write the members in their insertion order, for a constant that this module owns. */
  insertion?: boolean;
}

/**
 * Compact JSON with a fixed member order.
 *
 * JSON.stringify writes an integer-like key before each other key, whatever the insertion order,
 * so this writer orders the keys itself. An object without a shape writes its keys in code-point
 * order, at every depth.
 */
export function orderedJson(value: unknown, shape?: JsonShape): string {
  if (value === null || typeof value !== "object") {
    const written = JSON.stringify(value);
    return written === undefined ? "null" : written;
  }
  if (Array.isArray(value)) {
    // Most rows hold only plain values, and JSON.stringify writes those the same way, faster.
    if (value.every((item) => item === null || typeof item !== "object")) {
      return JSON.stringify(value);
    }
    return `[${value.map((item) => orderedJson(item, shape?.items)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined);
  let ordered: string[];
  if (shape?.insertion) {
    ordered = keys;
  } else {
    const known = (shape?.order ?? []).filter((key) => keys.includes(key));
    const rest = keys.filter((key) => !known.includes(key)).toSorted(compareCodePoints);
    ordered = [...known, ...rest];
  }
  const members = ordered.map((key) => {
    const child = shape?.children?.[key] ?? shape?.each;
    return `${JSON.stringify(key)}:${orderedJson(record[key], child)}`;
  });
  return `{${members.join(",")}}`;
}

/** Compact JSON with each object key in code-point order. */
export function canonicalJson(value: unknown): string {
  return orderedJson(value);
}
