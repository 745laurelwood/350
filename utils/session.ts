import { createSessionStore } from '@laurelwood/card-class';
import type { SavedSession as SharedSavedSession } from '@laurelwood/card-class';
import type { GameState } from '../types';
import type { SerializedIdentity } from './secureTransport';

/**
 * Reconnect memory. The store is shared; what belongs to 350 is the storage
 * key and what counts as a state this build can still load.
 */
const store = createSessionStore<GameState>({
  key: 'three_fifty_session_v2',
  isValidState: s => Array.isArray(s.players) && !!s.gamePhase,
});

export type SavedSession = SharedSavedSession<GameState> & {
  identity: SerializedIdentity;
  hostPublicKey: string;
};
export type HostSession = Extract<SavedSession, { role: 'host' }>;
export type ClientSession = Extract<SavedSession, { role: 'client' }>;

export const saveSession = (session: Omit<HostSession, 'savedAt'> | Omit<ClientSession, 'savedAt'>): void => store.save(session);
export const loadSession = (): SavedSession | null => {
  const saved = store.load() as SavedSession | null;
  if (saved && (!saved.identity?.privateKey?.d || !saved.identity.publicKey || !saved.hostPublicKey)) {
    store.clear();
    return null;
  }
  return saved;
};
export const clearSession = store.clear;
