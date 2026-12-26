// The pages that open over the workspace, and what they are called.

import { describe, expect, it } from 'vitest';

import { pageTitle, SECTIONS } from './pages';

describe('the pages', () => {
  it('are the profile, and the four sections of the settings in the order they are listed', () => {
    expect(SECTIONS.map((section) => section.id)).toEqual(['general', 'assistant', 'python', 'about']);
    expect(SECTIONS.map((section) => section.title)).toEqual(['General', 'Assistant', 'Python', 'About']);
    expect(SECTIONS.every((section) => !!section.icon)).toBe(true);
  });

  it('are named as their heading is', () => {
    expect(pageTitle('profile')).toBe('Profile');
    for (const section of SECTIONS) expect(pageTitle(section.id)).toBe(section.title);
  });
});
