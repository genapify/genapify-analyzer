// The settings, one section at a time.

import type { SettingsSection } from '../lib/pages';
import { SettingsAbout } from './SettingsAbout';
import { SettingsAssistant } from './SettingsAssistant';
import { SettingsGeneral } from './SettingsGeneral';
import { SettingsPython } from './SettingsPython';

export function SettingsPage({ section }: { section: SettingsSection }) {
  if (section === 'assistant') return <SettingsAssistant />;
  if (section === 'python') return <SettingsPython />;
  if (section === 'about') return <SettingsAbout />;
  return <SettingsGeneral />;
}
