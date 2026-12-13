'use client';

import { useLayoutEffect } from 'react';
import { useAuthStore } from '@/store/authStore';
import { applyFontSize } from '@/lib/preferences/fontSize';

/**
 * Applies the signed-in user's font size to the whole page. Signed out (the
 * sign-in screen, or the next person on a shared till) it is back to normal.
 */
export default function FontSizeApplier() {
  const size = useAuthStore((s) => (s.token ? s.user?.preferences?.fontSize : undefined));
  useLayoutEffect(() => {
    applyFontSize(size);
  }, [size]);
  return null;
}
