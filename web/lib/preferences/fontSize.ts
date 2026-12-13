// Font size is a per-user preference (profile menu > Settings), saved on the
// server (user_preferences) and returned with the signed-in user. It scales
// the root font size; every text size in the app is in rem, so all text
// follows, while spacing and layout stay put.

export type FontSize = 'very_small' | 'small' | 'regular' | 'large' | 'very_large';

export const FONT_SIZES: { value: FontSize; label: string; percent: number }[] = [
  { value: 'very_small', label: 'Very small', percent: 87.5 },
  { value: 'small', label: 'Small', percent: 93.75 },
  { value: 'regular', label: 'Regular', percent: 100 },
  { value: 'large', label: 'Large', percent: 112.5 },
  { value: 'very_large', label: 'Very large', percent: 125 },
];

export const DEFAULT_FONT_SIZE: FontSize = 'regular';

export function isFontSize(v: unknown): v is FontSize {
  return FONT_SIZES.some((f) => f.value === v);
}

/** Sets the page's root font size; Regular (or nothing) clears it. */
export function applyFontSize(size: FontSize | null | undefined, root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null) {
  if (!root) return;
  const entry = FONT_SIZES.find((f) => f.value === size);
  if (!entry || entry.percent === 100) root.style.removeProperty('font-size');
  else root.style.fontSize = `${entry.percent}%`;
}
