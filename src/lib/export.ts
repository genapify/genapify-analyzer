// Getting table data out of the app: delimited text, the SQL behind a view, and the clipboard.

import type { Table } from 'apache-arrow';

import { cellValue, rawText } from './format';
import type { Filter, TableQuery } from './types';

/** A table as delimited text, with a header line unless `header` is false. */
export function toDelimited(table: Table, separator: ',' | '\t', header = true): string {
  const fields = table.schema.fields;
  const columns = fields.map((_, c) => table.getChildAt(c));
  const lines = header ? [fields.map((f) => quoteField(f.name, separator)).join(separator)] : [];
  for (let r = 0; r < table.numRows; r++) {
    lines.push(fields.map((f, c) => quoteField(rawText(cellValue(columns[c], r, f.type)), separator)).join(separator));
  }
  return lines.join('\n');
}

function quoteField(text: string, separator: ',' | '\t'): string {
  // A spreadsheet reads a tab-separated line cell by cell, so a tab or a line break inside a value becomes a space.
  if (separator === '\t') return text.replace(/[\t\r\n]+/g, ' ');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** A table name from the catalog, which may be qualified as database.schema.table. */
const qualified = (name: string) => name.split('.').map(ident).join('.');
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** The query behind a table view, with its filters and sort. It runs as written. */
export function queryToSql(name: string, sort: TableQuery['sort'], filters: Filter[]): string {
  const lines = ['SELECT *', `FROM ${qualified(name)}`];
  if (filters.length) lines.push(`WHERE ${filters.map(filterSql).join('\n  AND ')}`);
  if (sort) lines.push(`ORDER BY ${ident(sort.column)} ${sort.desc ? 'DESC' : 'ASC'}`);
  return lines.join('\n');
}

function filterSql(f: Filter): string {
  const c = ident(f.column);
  const v = literal(f.value ?? '');
  switch (f.op) {
    case 'eq':
      return `${c} = ${v}`;
    case 'neq':
      return `${c} <> ${v}`;
    case 'contains':
      return `CAST(${c} AS VARCHAR) ILIKE '%' || ${v} || '%'`;
    case 'gt':
      return `${c} > ${v}`;
    case 'gte':
      return `${c} >= ${v}`;
    case 'lt':
      return `${c} < ${v}`;
    case 'lte':
      return `${c} <= ${v}`;
    case 'is_null':
      return `${c} IS NULL`;
    case 'not_null':
      return `${c} IS NOT NULL`;
    default:
      return 'TRUE';
  }
}

/** Puts text on the clipboard. True when it worked. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Some webviews refuse the async clipboard; a hidden field and the copy command still work.
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;top:-1000px;opacity:0';
  document.body.appendChild(field);
  field.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  field.remove();
  return copied;
}
