// Which colour each series wears.
//
// A category keeps its colour from one run to the next, so a category that drops
// out of the data never repaints the ones that stay. New categories fill the
// slots that are free; past the eighth, they share one neutral "Other".

/** How many hues the palette has. */
export const SERIES_SLOTS = 8;

/** What every category beyond the palette is called. */
export const OTHER = 'Other';

const registry = new Map<string, (string | undefined)[]>();

/**
 * Gives each of `categories` a slot in the palette, remembering the choice
 * under `key` (the table and the colour column). Returns the slot of every
 * category that has one; the ones that are not in the result are "Other".
 */
export function assignSeries(key: string, categories: string[]): Map<string, number> {
  const present = new Set(categories);
  // A slot is kept for as long as its category is in the data, and released when it is not.
  // The palette has a fixed number of slots, so the list is as long as the palette from the
  // start: a category that is new finds a free slot.
  const slots: (string | undefined)[] = new Array(SERIES_SLOTS).fill(undefined);
  (registry.get(key) ?? []).forEach((name, slot) => {
    if (slot < SERIES_SLOTS && name !== undefined && present.has(name)) slots[slot] = name;
  });
  const assigned = new Map<string, number>();
  slots.forEach((name, slot) => {
    if (name !== undefined) assigned.set(name, slot);
  });
  for (const name of [...present].sort()) {
    if (assigned.has(name)) continue;
    const free = slots.findIndex((slot) => slot === undefined);
    if (free === -1) break;
    slots[free] = name;
    assigned.set(name, free);
  }
  registry.set(key, slots);
  return assigned;
}

/** The colour index of each entry of a scale's domain, in order: its slot, or the one past the palette for "Other". */
export function slotsOf(assigned: Map<string, number>, categories: string[]): { domain: string[]; slots: number[] } {
  const present = [...new Set(categories)];
  const used = [...assigned.entries()].filter(([name]) => present.includes(name)).sort((a, b) => a[1] - b[1]);
  const domain = used.map(([name]) => name);
  const slots = used.map(([, slot]) => slot);
  if (present.some((name) => !assigned.has(name))) {
    domain.push(OTHER);
    slots.push(SERIES_SLOTS);
  }
  return { domain, slots };
}
