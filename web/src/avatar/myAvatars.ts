import { useEffect } from 'react';
import { create } from 'zustand';
import type { SavedAvatar } from '@shared/types';
import { configApi } from '../lib/configApi';

/**
 * The workspace's own avatars (Settings → Avatars), shared by every portrait picker so a saved or deleted one
 * shows everywhere at once. Loaded on first use; `useMyAvatars()` returns the list (empty until loaded).
 */
interface MyAvatars {
  avatars: SavedAvatar[];
  generate: { available: boolean; styles: string[] } | null;
  loaded: boolean;
  error: string | null;
  load(force?: boolean): Promise<void>;
  add(avatar: SavedAvatar): void;
  remove(id: string): void;
}

let inflight: Promise<void> | null = null;

export const useMyAvatarStore = create<MyAvatars>((set, get) => ({
  avatars: [],
  generate: null,
  loaded: false,
  error: null,
  load(force = false) {
    if (inflight) return inflight;
    if (get().loaded && !force) return Promise.resolve();
    inflight = configApi.avatars()
      .then((r) => set({ avatars: r.avatars, generate: r.generate, loaded: true, error: null }))
      .catch((e) => set({ error: (e as Error)?.message || 'Could not load your avatars' }))
      .finally(() => { inflight = null; });
    return inflight;
  },
  add: (avatar) => set((s) => ({ avatars: [avatar, ...s.avatars.filter((a) => a.id !== avatar.id)] })),
  remove: (id) => set((s) => ({ avatars: s.avatars.filter((a) => a.id !== id) })),
}));

export function useMyAvatars(): SavedAvatar[] {
  const avatars = useMyAvatarStore((s) => s.avatars);
  const load = useMyAvatarStore((s) => s.load);
  useEffect(() => { void load(); }, [load]);
  return avatars;
}
