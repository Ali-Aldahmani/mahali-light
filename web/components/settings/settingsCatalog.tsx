import { Type } from 'lucide-react';
import type { SettingDef, SettingsSection } from '@/components/ui/settings-command';
import { FONT_SIZES } from '@/lib/preferences/fontSize';

/**
 * The signed-in user's own settings (profile menu > Settings). Every setting
 * here is real: saved on the server for this user only (user_preferences,
 * PUT /api/auth/me/preferences) and applied across the app. Shop-wide
 * settings live on the Settings page in the sidebar.
 */
export const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: 'display', label: 'Display', description: 'How the app looks for you, on any computer you sign in to.', icon: <Type /> },
];

export const SETTINGS: SettingDef[] = [
  {
    id: 'fontSize',
    section: 'display',
    label: 'Font size',
    description: 'Size of the text across the app. Only for you; other users keep their own.',
    kind: 'segmented',
    options: FONT_SIZES.map(({ value, label }) => ({ value, label })),
    keywords: ['text', 'zoom', 'bigger', 'smaller', 'large', 'small', 'read', 'eyes'],
  },
];

export const SETTINGS_SUGGESTED = ['fontSize'];
