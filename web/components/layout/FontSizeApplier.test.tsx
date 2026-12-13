import { afterEach, describe, expect, it } from 'vitest';
import { act, render } from '@testing-library/react';
import FontSizeApplier from './FontSizeApplier';
import { useAuthStore } from '@/store/authStore';
import { FONT_SIZES, applyFontSize } from '@/lib/preferences/fontSize';

const signIn = (fontSize?: string) => useAuthStore.setState({
  token: 't', user: { id: 'u1', username: 'amal', role: 'Cashier', permissions: [], preferences: fontSize ? { fontSize: fontSize as any } : undefined },
});

describe('font size', () => {
  afterEach(() => {
    useAuthStore.setState({ token: null, user: null });
    document.documentElement.style.removeProperty('font-size');
  });

  it('maps the five sizes to root percentages, Regular leaving the page untouched', () => {
    expect(FONT_SIZES.map((f) => f.value)).toEqual(['very_small', 'small', 'regular', 'large', 'very_large']);
    applyFontSize('very_large');
    expect(document.documentElement.style.fontSize).toBe('125%');
    applyFontSize('very_small');
    expect(document.documentElement.style.fontSize).toBe('87.5%');
    applyFontSize('regular');
    expect(document.documentElement.style.fontSize).toBe('');
    applyFontSize('nonsense' as any);
    expect(document.documentElement.style.fontSize).toBe('');
  });

  it("applies the signed-in user's size, follows changes, and resets at sign-out", () => {
    signIn('large');
    render(<FontSizeApplier />);
    expect(document.documentElement.style.fontSize).toBe('112.5%');
    act(() => signIn('small'));
    expect(document.documentElement.style.fontSize).toBe('93.75%');
    // The next person on a shared till starts at the normal size.
    act(() => useAuthStore.setState({ token: null, user: null }));
    expect(document.documentElement.style.fontSize).toBe('');
    act(() => signIn());
    expect(document.documentElement.style.fontSize).toBe('');
  });
});
