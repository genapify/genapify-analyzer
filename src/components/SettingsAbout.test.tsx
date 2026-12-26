// What this app is, and where its shortcuts are.

import { beforeEach, describe, expect, it } from 'vitest';

import { useDialog } from '../lib/dialog';
import { mount } from '../test/page';
import { useApp } from '../store/app';
import { SettingsAbout } from './SettingsAbout';

beforeEach(() => {
  useApp.setState({ version: '0.1.0' });
  useDialog.setState({ sheet: false });
});

describe('the about section', () => {
  it('gives the version, and says that everything is kept on this Mac', async () => {
    const page = mount();
    await page.draw(<SettingsAbout />);
    expect(page.find('h1').textContent).toBe('About');
    expect(page.texts('.srow-label > span, .srow-label > label')).toEqual(['Version', 'Keyboard shortcuts', 'Your data']);
    expect(page.texts('.srow-value')).toEqual(['0.1.0', 'On this Mac']);
  });

  it('opens the list of shortcuts', async () => {
    const page = mount();
    await page.draw(<SettingsAbout />);
    expect(useDialog.getState().sheet).toBe(false);
    await page.press('Show');
    expect(useDialog.getState().sheet).toBe(true);
  });

  it('says so when the version is not known', async () => {
    useApp.setState({ version: '' });
    const page = mount();
    await page.draw(<SettingsAbout />);
    expect(page.texts('.srow-value')).toEqual(['Unknown', 'On this Mac']);
  });
});
