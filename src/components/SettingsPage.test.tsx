// Which section of the settings a page shows.

import { describe, expect, it, vi } from 'vitest';

import { mount } from '../test/page';
import { SettingsPage } from './SettingsPage';

// The sections are tested on their own; here it is only which one is drawn.
vi.mock('./SettingsGeneral', () => ({ SettingsGeneral: () => <p>general</p> }));
vi.mock('./SettingsAssistant', () => ({ SettingsAssistant: () => <p>assistant</p> }));
vi.mock('./SettingsPython', () => ({ SettingsPython: () => <p>python</p> }));
vi.mock('./SettingsAbout', () => ({ SettingsAbout: () => <p>about</p> }));

describe('the settings page', () => {
  it('shows the section it was given', async () => {
    const page = mount();
    for (const section of ['general', 'assistant', 'python', 'about'] as const) {
      await page.draw(<SettingsPage section={section} />);
      expect(page.texts('p')).toEqual([section]);
    }
  });
});
