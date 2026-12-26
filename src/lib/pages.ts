// The pages that open over the workspace: the profile, and the sections of the settings.

import { Info, MessageSquare, SlidersHorizontal, Terminal } from 'lucide-react';

export type SettingsSection = 'general' | 'assistant' | 'python' | 'about';
export type PageId = 'profile' | SettingsSection;

type Icon = typeof Info;

export const SECTIONS: { id: SettingsSection; title: string; icon: Icon }[] = [
  { id: 'general', title: 'General', icon: SlidersHorizontal },
  { id: 'assistant', title: 'Assistant', icon: MessageSquare },
  { id: 'python', title: 'Python', icon: Terminal },
  { id: 'about', title: 'About', icon: Info },
];

export const pageTitle = (page: PageId): string => (page === 'profile' ? 'Profile' : SECTIONS.find((section) => section.id === page)?.title ?? 'Settings');
