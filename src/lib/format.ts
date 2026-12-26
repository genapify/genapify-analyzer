// Turning Arrow values and DuckDB type names into things a person can read.

import { Type, type DataType, type Vector } from 'apache-arrow';

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const dec = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export const isNumericType = (type: DataType): boolean =>
  type.typeId === Type.Int || type.typeId === Type.Float || type.typeId === Type.Decimal;

/// DuckDB hands a timestamp over as one of the precisions Arrow knows, and a date as one of
/// its own three kinds.
export const isTemporalType = (type: DataType): boolean =>
  type.typeId === Type.Date ||
  type.typeId === Type.DateDay ||
  type.typeId === Type.DateMillisecond ||
  type.typeId === Type.Time ||
  type.typeId === Type.Timestamp ||
  type.typeId === Type.TimestampSecond ||
  type.typeId === Type.TimestampMillisecond ||
  type.typeId === Type.TimestampMicrosecond ||
  type.typeId === Type.TimestampNanosecond;

/** A short label for a DuckDB type name such as `Decimal128(18, 2)` or `Timestamp(Microsecond, None)`. */
export function typeLabel(type: string): string {
  const t = type.toLowerCase();
  if (t.includes('timestamp')) return 'timestamp';
  if (t.includes('date')) return 'date';
  if (t.includes('time')) return 'time';
  if (t.includes('decimal') || t.includes('numeric')) return 'decimal';
  if (t.includes('int') || t.includes('float') || t.includes('double') || t.includes('real')) return 'number';
  if (t.includes('char') || t.includes('text') || t.includes('string') || t.includes('utf8')) return 'text';
  if (t.includes('bool')) return 'boolean';
  if (t.includes('list') || t.includes('array')) return 'list';
  if (t.includes('struct') || t.includes('map')) return 'struct';
  return type;
}

/** Reads one value from a column. Arrow hands out dates and timestamps as milliseconds; this makes them Date objects. */
export function cellValue(vector: Vector | null, index: number, type: DataType): unknown {
  const raw = vector?.get(index);
  if (raw === null || raw === undefined) return null;
  if (type.typeId === Type.Date || type.typeId === Type.DateDay || type.typeId === Type.DateMillisecond || type.typeId === Type.Timestamp) {
    return new Date(Number(raw));
  }
  return raw;
}

/** The display text for one Arrow value. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'bigint') return int.format(value);
  if (typeof value === 'number') return Number.isInteger(value) ? int.format(value) : dec.format(value);
  if (value instanceof Date) {
    const iso = value.toISOString();
    const midnight = value.getUTCHours() === 0 && value.getUTCMinutes() === 0 && value.getUTCSeconds() === 0;
    return midnight ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Uint8Array) return `[${value.length} bytes]`;
  return String(value);
}

/** A value as it would be written to a file or a spreadsheet: no thousands separators. */
export function rawText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'bigint' || typeof value === 'number') return String(value);
  if (value instanceof Date) {
    const iso = value.toISOString();
    const midnight = value.getUTCHours() === 0 && value.getUTCMinutes() === 0 && value.getUTCSeconds() === 0;
    return midnight ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return `[${value.length} bytes]`;
  return String(value);
}

/** A number for charts and sorting; `null` for anything that is not numeric. */
export function cellNumber(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (value && typeof (value as { toString(): string }).toString === 'function') {
    const n = Number((value as { toString(): string }).toString());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export const formatInt = (n: number): string => int.format(n);

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Reads a CSS custom property from the document root, for libraries that need real colours. */
export function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
