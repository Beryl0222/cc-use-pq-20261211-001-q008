export function fields(value: unknown, expected: ReadonlyArray<string>, scope: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(scope + " must be an object");
  }
  const data = value as Record<string, unknown>;
  for (const name of Object.keys(data)) {
    if (!expected.includes(name)) {
      throw new Error(scope + " contains unexpected field " + name);
    }
  }
  return data;
}

export function id(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)) {
    throw new Error("invalid " + field);
  }
  return value;
}

export function natural(value: unknown, field: string, maximum = 1_000_000_000): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new Error("invalid " + field);
  }
  return value;
}

export function positive(value: unknown, field: string, maximum?: number): number {
  const parsed = natural(value, field, maximum);
  if (parsed === 0) {
    throw new Error(field + " must be positive");
  }
  return parsed;
}

export function sha(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error("invalid " + field);
  }
  return value;
}

export function list<T>(value: unknown, maximum: number, read: (entry: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new Error("invalid list");
  }
  return value.map(read);
}

export function unique<T>(items: readonly T[], key: (item: T) => string, scope: string): Map<string, T> {
  const result = new Map<string, T>();
  for (const item of items) {
    const name = key(item);
    if (result.has(name)) {
      throw new Error("duplicate " + scope + " " + name);
    }
    result.set(name, item);
  }
  return result;
}

export function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface Interval {
  from: number;
  to: number;
}

export function interval(from: unknown, to: unknown, label: string): Interval {
  const result = { from: natural(from, label + " start"), to: natural(to, label + " end") };
  if (result.from >= result.to) {
    throw new Error("empty " + label);
  }
  return result;
}

export function intersects(a: Interval, b: Interval): boolean {
  return a.from < b.to && b.from < a.to;
}

export function contains(outer: Interval, inner: Interval): boolean {
  return outer.from <= inner.from && outer.to >= inner.to;
}

export function byTime(a: Interval, b: Interval): number {
  return a.from - b.from || a.to - b.to;
}

/** Merge overlapping or touching ranges into sorted, disjoint ranges. */
export function mergeIntervals(ranges: readonly Interval[]): Interval[] {
  const sorted = [...ranges].sort(byTime);
  const merged: Interval[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.from <= last.to) {
      last.to = Math.max(last.to, range.to);
    } else {
      merged.push({ from: range.from, to: range.to });
    }
  }
  return merged;
}

/** Left-closed right-open difference of one range against a list of blocker ranges. */
export function subtractIntervals(base: Interval, blockers: readonly Interval[]): Interval[] {
  const pieces: Interval[] = [];
  let cursor = base.from;
  for (const range of mergeIntervals(blockers.filter(item => intersects(item, base)))) {
    const from = Math.max(range.from, cursor);
    if (from > cursor) {
      pieces.push({ from: cursor, to: from });
    }
    cursor = Math.max(cursor, Math.min(range.to, base.to));
    if (cursor >= base.to) {
      break;
    }
  }
  if (cursor < base.to) {
    pieces.push({ from: cursor, to: base.to });
  }
  return pieces;
}

/** Clip a range to a window starting at the given minute. */
export function clipInterval(base: Interval, start: number): Interval | undefined {
  const from = Math.max(base.from, start);
  return from < base.to ? { from, to: base.to } : undefined;
}

export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const json = JSON.stringify(value);
    if (json === undefined) {
      throw new Error("unsupported canonical scalar");
    }
    return json;
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  const object = value as Record<string, unknown>;
  return "{" + Object.keys(object).sort(order).map(key =>
    JSON.stringify(key) + ":" + canonical(object[key])).join(",") + "}";
}
