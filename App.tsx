import React, { useState, useEffect, useReducer, useRef } from 'react';
import { flushSync } from 'react-dom';
import mqtt from 'mqtt';
import { Card, ChatMessage, GameState, Player, Spectator, Suit } from './types';
import { sounds } from './utils/sound';
import { flipTransition } from '@laurelwood/card-class';
import { loadSession, saveSession, clearSession, SavedSession } from './utils/session';
import {
  AI_BID_DELAY_MS, AI_TRUMP_DELAY_MS, AI_PARTNER_DELAY_MS, AI_PLAY_DELAY_MS, TRICK_REVEAL_DELAY_MS,
  EMPTY_SLOT_NAME, CHAT_MAX_LEN,
} from './constants';
import {
  PlayerCount, MAX_BID, BID_STEP,
  numTricks, partnerCardsForBid,
  nextBidAmount,
} from './rules';
import { Action, INITIAL_STATE, makeEmptyPlayer, gameReducer } from './gameReducer';
import { GameProvider, GameContextValue, PositionedPlayer } from './GameContext';
import { MobileView } from './views/MobileView';
import { DesktopView } from './views/DesktopView';
import { Lobby } from './views/Lobby';
import { bidderCannotMakeBid, getPlayableCards, getTrickWinner, knownTeamsForPlayer } from './utils/gameLogic';
import { getCallableCards } from './utils/deck';
import { aiChooseBid, aiChooseTrump, aiChooseCallCards, aiChooseCard } from './utils/ai';
import { isAuthorizedClientAction, stateForSeat, applyPublicPlay } from './utils/network';
import { createIdentity, restoreIdentity, serializeIdentity, createHostTransport, createClientTransport,
  makeInvite, parseInvite, HostTransport, ClientTransport, SerializedIdentity, WirePacket } from './utils/secureTransport';
import { slotFor, slotOrder, Slot } from './utils/positions';

const MQTT_BROKER = 'wss://broker.emqx.io:8084/mqtt';
const TOPIC_PREFIX = 'three_fifty_game';

export default function App() {
  const [state, dispatch] = useReducer(gameReducer, INITIAL_STATE);

  // Local UI state
  const [showMyCaptures, setShowMyCaptures] = useState(false);
  const [visualThrow] = useState<{ cardId: string; playerIndex: number } | null>(null);
  const [mobileOpponentSource, setMobileOpponentSource] = useState<{ cardId: string; playerIndex: number; card?: Card } | null>(null);
  const [sweepingToPlayer, setSweepingToPlayer] = useState<number | null>(null);
  const aiThinkingRef = useRef(false);
  const trickCompletingRef = useRef(false);
  const logEndRef = useRef<HTMLDivElement>(null);

  // Mobile layout
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 720px)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 720px)');
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  const [mobileLogOpen, setMobileLogOpen] = useState(false);
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [chatUnread, setChatUnread] = useState(0);
  const lastSeenChatLenRef = useRef(0);

  // Networking state
  const [isMultiplayer, setIsMultiplayer] = useState(false);
  const [isHost, setIsHost] = useState(false);
  const [peerId, setPeerId] = useState('');
  const [joinId, setJoinId] = useState(() => location.hash.slice(1));
  const [roomInvite, setRoomInvite] = useState('');
  const [playerName, setPlayerName] = useState(() => localStorage.getItem('three_fifty_playerName') || '');
  const [myIndex, setMyIndex] = useState(0);
  const [isDisconnected, setIsDisconnected] = useState(false);
  const [savedSession, setSavedSession] = useState<SavedSession | null>(() => loadSession());
  const [isSpectator, setIsSpectator] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const mqttClientRef = useRef<mqtt.MqttClient | null>(null);
  const handleDataRef = useRef<(data: any) => void>(() => {});
  const stateRef = useRef(state);
  const peerIdRef = useRef('');
  const isOrchestratingRef = useRef(false);
  const pendingSyncStateRef = useRef<GameState | null>(null);
  // Tail of the orchestration chain. Every executeOrchestratedPlay call
  // awaits the previous one so animations never run on top of each other
  // (which used to make two cards appear at once if MOVE_ANNOUNCE messages
  // arrived close together, e.g. after the tab was throttled).
  const orchestrationTailRef = useRef<Promise<void>>(Promise.resolve());
  const clientRejoinRef = useRef<{ roomId: string; name: string; myPeerId: string } | null>(null);
  const wakeLockRef = useRef<any | null>(null);
  const hostInitializedRef = useRef(false);
  const secureHostRef = useRef<HostTransport | null>(null);
  const secureClientRef = useRef<ClientTransport | null>(null);
  const identityRef = useRef<SerializedIdentity | null>(null);
  const hostPublicKeyRef = useRef('');
  const lastSeenRef = useRef(new Map<string, number>());
  const lastHostSeenRef = useRef(Date.now());

  useEffect(() => { stateRef.current = state; }, [state]);
  useEffect(() => { peerIdRef.current = peerId; }, [peerId]);
  useEffect(() => { localStorage.setItem('three_fifty_playerName', playerName); }, [playerName]);

  // ── Screen wake lock ──
  useEffect(() => {
    if (state.gamePhase === 'LOBBY' || state.gamePhase === 'GAME_OVER') return;
    const lock = async () => {
      try {
        if ('wakeLock' in navigator && document.visibilityState === 'visible') {
          wakeLockRef.current = await (navigator as any).wakeLock.request('screen');
        }
      } catch (e) { /* ignore */ }
    };
    lock();
    const onVis = () => { if (document.visibilityState === 'visible') lock(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      wakeLockRef.current?.release().catch(() => {});
      wakeLockRef.current = null;
    };
  }, [state.gamePhase]);

  const publishWire = (packet: WirePacket) => {
    mqttClientRef.current?.publish(`${TOPIC_PREFIX}_${packet.roomId}`, JSON.stringify(packet));
  };

  const sendToPeer = async (recipient: string, payload: any) => {
    const host = secureHostRef.current;
    if (!host) return;
    try { publishWire(await host.seal(recipient, payload)); }
    catch { /* A restored peer resumes after a fresh authenticated HELLO. */ }
  };

  const sendToHost = async (payload: any) => {
    const client = secureClientRef.current;
    if (!client?.ready) return;
    try { publishWire(await client.seal(payload)); }
    catch (e) { console.error('Encrypted send error:', e); }
  };

  const broadcastMessage = async (payload: any) => {
    const snapshot = stateRef.current;
    for (const p of snapshot.players) {
      if (p.id !== 0 && p.isHuman && p.peerId) await sendToPeer(p.peerId, payload);
    }
    for (const spectator of snapshot.spectators) await sendToPeer(spectator.peerId, payload);
  };

  const broadcastSnapshot = async (snapshot: GameState = stateRef.current) => {
    for (const p of snapshot.players) {
      if (p.id !== 0 && p.isHuman && p.peerId) {
        await sendToPeer(p.peerId, { type: 'SYNC_STATE', payload: stateForSeat(snapshot, p.id) });
      }
    }
    for (const spectator of snapshot.spectators) {
      await sendToPeer(spectator.peerId, { type: 'SYNC_STATE', payload: stateForSeat(snapshot, null) });
    }
  };

  // Every wake/reconnect path uses the authenticated transport too.
  useEffect(() => {
    if (!isMultiplayer) return;
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const client = mqttClientRef.current;
      if (!client) return;
      if (!client.connected) { client.reconnect(); return; }
      if (secureHostRef.current) void broadcastSnapshot();
      else if (clientRejoinRef.current) {
        void secureClientRef.current?.hello().then(publishWire).catch(console.error);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pageshow', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pageshow', onVis);
    };
  }, [isMultiplayer]);

  useEffect(() => {
    if (!isMultiplayer || !state.roomId || !identityRef.current) return;
    if (state.gamePhase === 'GAME_OVER') { clearSession(); return; }
    if (isHost) {
      saveSession({ role: 'host', roomId: state.roomId, playerName, state,
        identity: identityRef.current, hostPublicKey: hostPublicKeyRef.current });
    } else if (peerId) {
      saveSession({ role: 'client', roomId: state.roomId, playerName,
        myPeerId: peerId, identity: identityRef.current, hostPublicKey: hostPublicKeyRef.current });
    }
  }, [isMultiplayer, isHost, isSpectator, state, peerId, playerName]);

  useEffect(() => {
    if (!isHost || !isMultiplayer || !mqttClientRef.current || !state.roomId) return;
    void broadcastSnapshot(state);
  }, [state, isHost, isMultiplayer]);

  // A public MQTT last-will message cannot prove who disconnected. Use
  // authenticated heartbeats and reconnects to maintain presence instead.
  useEffect(() => {
    if (!isMultiplayer || (!state.roomId && !secureClientRef.current)) return;
    const timer = window.setInterval(() => {
      const secureClient = secureClientRef.current;
      if (secureClient) {
        // A refreshed host has a new epoch. Reauthenticate automatically if
        // its acknowledgements stop, keeping the pinned key and seat identity.
        if (Date.now() - lastHostSeenRef.current > 20_000) {
          void secureClient.hello().then(publishWire).catch(console.error);
        } else if (secureClient.ready) void sendToHost({ type: 'HEARTBEAT' });
      }
      if (secureHostRef.current) {
        const now = Date.now();
        for (const p of stateRef.current.players) {
          const seen = p.peerId ? lastSeenRef.current.get(p.peerId) : undefined;
          if (p.id !== 0 && p.isHuman && p.isOnline && p.peerId && seen && now - seen > 60_000) {
            dispatch({ type: 'SET_PLAYER_OFFLINE', payload: { peerId: p.peerId } });
          }
        }
      }
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [isMultiplayer, state.roomId]);

  useEffect(() => {
    handleDataRef.current = (data: any) => {
      const s = stateRef.current;
      // Commit a seat or action before accepting another authenticated message.
      const commit = (action: Action) => flushSync(() => dispatch(action));
      const room = s.roomId;
      if (!room) return;
      const publishMain = (msg: any) => { void sendToPeer(msg.peerId, msg); };
      const rebroadcast = (players: Player[], spectators: Spectator[]) => {
        const snapshot = { ...s, players, spectators };
        void broadcastSnapshot(snapshot);
      };

      if (data.type === 'PLAYER_JOINED') {
        const { name } = data.payload ?? {};
        const peerId = data.originatorPeerId;
        if (typeof name !== 'string' || !name.trim() || name.length > 30 || !peerId) return;
        const specs = s.spectators ?? [];

        const reconPlayerIdx = s.players.findIndex(p => p.peerId === peerId && p.isHuman);
        if (reconPlayerIdx !== -1) {
          const np = [...s.players];
          np[reconPlayerIdx] = { ...np[reconPlayerIdx], isOnline: true };
          commit({ type: 'UPDATE_PLAYERS', payload: np });
          publishMain({ type: 'JOIN_ACCEPTED', peerId, role: 'player', playerIndex: reconPlayerIdx });
          rebroadcast(np, specs);
          return;
        }
        if (specs.some(sp => sp.peerId === peerId)) {
          publishMain({ type: 'JOIN_ACCEPTED', peerId, role: 'spectator' });
          rebroadcast(s.players, specs);
          return;
        }

        const nameTaken =
          s.players.some(p => p.isHuman && p.name === name)
          || specs.some(sp => sp.name === name);
        if (nameTaken) {
          publishMain({ type: 'JOIN_REJECTED', peerId, reason: 'NAME_TAKEN' });
          return;
        }

        if (s.gamePhase === 'LOBBY') {
          const slot = s.players.findIndex((p, i) => i !== 0 && p.name === EMPTY_SLOT_NAME);
          if (slot !== -1) {
            const np = [...s.players];
            np[slot] = { ...np[slot], name, isHuman: true, peerId, isOnline: true };
            commit({ type: 'UPDATE_PLAYERS', payload: np });
            publishMain({ type: 'JOIN_ACCEPTED', peerId, role: 'player', playerIndex: slot });
            rebroadcast(np, specs);
            return;
          }
          publishMain({ type: 'JOIN_REJECTED', peerId, reason: 'LOBBY_FULL' });
          return;
        }

        const newSpec: Spectator = { name, peerId };
        const nextSpecs = [...specs, newSpec];
        commit({ type: 'ADD_SPECTATOR', payload: newSpec });
        publishMain({ type: 'JOIN_ACCEPTED', peerId, role: 'spectator' });
        rebroadcast(s.players, nextSpecs);
        return;
      }

      if (data.type === 'CLIENT_ACTION') {
        const { payload: action, originatorPeerId } = data;
        if (!originatorPeerId || !action || typeof action.type !== 'string') return;
        const sender = s.players.find(p => p.peerId === originatorPeerId && p.isHuman);
        if (!sender) return;
        if (!isAuthorizedClientAction(s, sender.id, action)) return;
        if (action.type === 'PLAY_CARD') void executeOrchestratedPlay(action.payload);
        else commit(action);
        return;
      }

      if (data.type === 'PLAYER_OFFLINE') {
        const peerId = data.originatorPeerId;
        const specs = s.spectators ?? [];
        if (specs.some(sp => sp.peerId === peerId)) {
          commit({ type: 'REMOVE_SPECTATOR', payload: { peerId } });
          rebroadcast(s.players, specs.filter(sp => sp.peerId !== peerId));
          return;
        }
        commit({ type: 'SET_PLAYER_OFFLINE', payload: { peerId } });
        return;
      }

      if (data.type === 'PLAYER_LEAVE') {
        const peerId = data.originatorPeerId;
        const specs = s.spectators ?? [];
        if (specs.some(sp => sp.peerId === peerId)) {
          commit({ type: 'REMOVE_SPECTATOR', payload: { peerId } });
          rebroadcast(s.players, specs.filter(sp => sp.peerId !== peerId));
          return;
        }
        if (s.gamePhase !== 'LOBBY') return;
        const idx = s.players.findIndex(p => p.peerId === peerId);
        if (idx <= 0) return;
        const np = [...s.players];
        np[idx] = makeEmptyPlayer(idx, EMPTY_SLOT_NAME, false);
        commit({ type: 'UPDATE_PLAYERS', payload: np });
        rebroadcast(np, specs);
      }
    };
  }, []);

  const initHostWithRef = async (numPlayers: PlayerCount, resume?: Extract<SavedSession, { role: 'host' }>) => {
    try {
      const identity = resume ? await restoreIdentity(resume.identity) : await createIdentity();
      const roomId = resume?.roomId ?? Array.from(crypto.getRandomValues(new Uint8Array(4)), x => (x % 36).toString(36)).join('').toUpperCase();
      identityRef.current = await serializeIdentity(identity);
      hostPublicKeyRef.current = identity.publicKey;
      secureHostRef.current = createHostTransport(identity, roomId);
      secureClientRef.current = null;
      setRoomInvite(makeInvite(roomId, identity.publicKey));
      setIsMultiplayer(true);
      setIsHost(true);
      setMyIndex(0);
      setIsDisconnected(false);
      setPeerId(roomId);
      if (!resume) clearSession();
      hostInitializedRef.current = false;
      lastSeenRef.current.clear();
      for (const p of resume?.state.players ?? []) if (p.peerId && p.id !== 0) lastSeenRef.current.set(p.peerId, Date.now());

      const client = mqtt.connect(MQTT_BROKER);
      mqttClientRef.current = client;
      client.on('connect', () => {
        setIsDisconnected(false);
        client.subscribe(`${TOPIC_PREFIX}_${roomId}`, err => {
          if (err) { console.error('HOST subscribe error:', err); return; }
          if (!hostInitializedRef.current) {
            hostInitializedRef.current = true;
            flushSync(() => {
              if (resume) dispatch({ type: 'SET_GAME_STATE', payload: resume.state });
              else dispatch({ type: 'INIT_LOBBY', payload: { isHost: true, roomId,
                hostName: playerName || 'You (Host)', numPlayers } });
            });
          } else void broadcastSnapshot();
        });
      });
      client.on('message', (_topic, message) => {
        void (async () => {
          try {
            const result = await secureHostRef.current?.receive(JSON.parse(message.toString()));
            if (result?.reply) publishWire(result.reply);
            if (!result?.message) return;
            const data = result.message.payload;
            if (!data || typeof data !== 'object') return;
            lastSeenRef.current.set(result.message.peerId, Date.now());
            const disconnected = stateRef.current.players.find(p => p.peerId === result.message.peerId && !p.isOnline);
            if (disconnected) dispatch({ type: 'UPDATE_PLAYERS', payload: stateRef.current.players.map(p =>
              p.peerId === result.message!.peerId ? { ...p, isOnline: true } : p) });
            if (data.type === 'HEARTBEAT') {
              await sendToPeer(result.message.peerId, { type: 'HEARTBEAT_ACK' });
              return;
            }
            // The authenticated envelope owns identity, never the payload.
            handleDataRef.current({ ...data, originatorPeerId: result.message.peerId });
          } catch (e) { console.error('Host message error:', e); }
        })();
      });
      client.on('close', () => setIsDisconnected(true));
    } catch (e) {
      setJoinError('Unable to create or restore this encrypted room.');
      console.error('Host identity error:', e);
    }
  };

  const joinGame = async (resume?: Extract<SavedSession, { role: 'client' }>) => {
    const invitation = resume ? { roomId: resume.roomId, hostPublicKey: resume.hostPublicKey } : parseInvite(joinId);
    if (!invitation) { setJoinError('Paste the complete invitation shared by the host.'); return; }
    try {
      const { roomId, hostPublicKey } = invitation;
      const identity = resume ? await restoreIdentity(resume.identity) : await createIdentity();
      identityRef.current = await serializeIdentity(identity);
      hostPublicKeyRef.current = hostPublicKey;
      secureClientRef.current = createClientTransport(identity, roomId, hostPublicKey);
      lastHostSeenRef.current = Date.now();
      secureHostRef.current = null;
      setRoomInvite(makeInvite(roomId, hostPublicKey));
      setIsMultiplayer(true);
      setIsHost(false);
      setIsDisconnected(false);
      setIsSpectator(false);
      setJoinError(null);
      const myPeerId = identity.peerId;
      setPeerId(myPeerId);
      const displayName = (resume?.playerName ?? playerName) || `Player ${myPeerId.substring(0, 4)}`;
      clientRejoinRef.current = { roomId, name: displayName, myPeerId };
      const client = mqtt.connect(MQTT_BROKER);
      mqttClientRef.current = client;
      let confirmedRole: 'player' | 'spectator' | null = null;

      client.on('connect', () => {
        setIsDisconnected(false);
        client.subscribe(`${TOPIC_PREFIX}_${roomId}`, err => {
          if (err) { console.error('CLIENT subscribe error:', err); return; }
          void secureClientRef.current?.hello().then(publishWire).catch(e => {
            setJoinError('Unable to authenticate this invitation.');
            secureClientRef.current = null;
            mqttClientRef.current = null;
            setIsMultiplayer(false);
            client.end(true);
            console.error('Handshake error:', e);
          });
        });
      });
      client.on('message', (_topic, message) => {
        void (async () => {
          try {
            const result = await secureClientRef.current?.receive(JSON.parse(message.toString()));
            if (result?.ready || result?.message) lastHostSeenRef.current = Date.now();
            if (result?.ready) {
              await sendToHost({ type: 'PLAYER_JOINED', payload: { name: displayName } });
            }
            if (!result?.message) return;
            const data = result.message.payload;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'JOIN_REJECTED') {
              setJoinError(data.reason === 'NAME_TAKEN' ? 'A player with that name already exists in this room.' : 'This room is full.');
              clearSession();
              clientRejoinRef.current = null;
              mqttClientRef.current = null;
              secureClientRef.current = null;
              setIsMultiplayer(false);
              setIsHost(false);
              setIsSpectator(false);
              client.end(true);
              return;
            }
            if (data.type === 'JOIN_ACCEPTED') {
              confirmedRole = data.role;
              setIsSpectator(data.role === 'spectator');
              if (typeof data.playerIndex === 'number') setMyIndex(data.playerIndex);
              return;
            }
            if (!confirmedRole) return;
            if (data.type === 'SYNC_STATE') {
              const newState = data.payload as GameState;
              if (isOrchestratingRef.current) { pendingSyncStateRef.current = newState; return; }
              if (confirmedRole === 'player') {
                const me = newState.players.find(p => p.peerId === myPeerId);
                if (!me) return;
                setMyIndex(me.id);
              }
              dispatch({ type: 'SET_GAME_STATE', payload: newState });
            } else if (data.type === 'MOVE_ANNOUNCE') {
              // Only the pinned host can publish these, after rule validation.
              void executeOrchestratedPlay(data.payload);
            }
          } catch (e) { console.error('Client message error:', e); }
        })();
      });
      client.on('close', () => setIsDisconnected(true));
    } catch (e) {
      setJoinError('Unable to join or restore this encrypted room.');
      console.error('Client identity error:', e);
    }
  };

  // ── Auto-scroll game log ──
  useEffect(() => { logEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [state.gameLog]);

  // ── Animation constants ──
  const FLIP_FLY_MS = 900;
  const FLIP_SWEEP_MS = 900;

  /**
   * Orchestrates a PLAY_CARD action with FLIP animations. Calls are
   * serialized through orchestrationTailRef so the next animation only
   * starts after the previous one (and any intervening trick-complete
   * sweep) has fully settled.
   */
  const executeOrchestratedPlay = (payload: { playerIndex: number; cardId: string; card?: Card }): Promise<void> => {
    const task = async () => {
      // If a previous play closed the trick, the trick-complete sequence
      // (1.1 s reveal + sweep) is still running. Wait it out before
      // dispatching another PLAY_CARD, otherwise the reducer would reject
      // the move and we'd "snap" to the next state without animation.
      while (
        stateRef.current.gamePhase === 'PLAYING' &&
        stateRef.current.currentTrick.length >= stateRef.current.numPlayers
      ) {
        await new Promise(r => setTimeout(r, 30));
      }
      const snapshot = stateRef.current;
      let announcedCard = payload.card;
      if (!secureClientRef.current) {
        const nextState = gameReducer(snapshot, { type: 'PLAY_CARD', payload });
        if (nextState === snapshot) return;
        announcedCard = snapshot.players[payload.playerIndex].hand.find(c => c.id === payload.cardId);
        if (secureHostRef.current) {
          await broadcastMessage({ type: 'MOVE_ANNOUNCE', payload: { ...payload, card: announcedCard } });
        }
      } else if (!announcedCard) return;
      isOrchestratingRef.current = true;
      const localSeat = snapshot.players.find(p => p.peerId === peerIdRef.current)?.id ?? myIndex;
      const isOpponent = payload.playerIndex !== localSeat;
      if (isOpponent) {
        flushSync(() => setMobileOpponentSource({
          cardId: payload.cardId,
          playerIndex: payload.playerIndex,
          card: announcedCard,
        }));
      }
      try {
        sounds.throwCard();
        await flipTransition(() => {
          setMobileOpponentSource(null);
          if (secureClientRef.current && announcedCard) {
            dispatch({ type: 'SET_GAME_STATE', payload: applyPublicPlay(stateRef.current, payload.playerIndex, announcedCard) });
          } else dispatch({ type: 'PLAY_CARD', payload });
        }, FLIP_FLY_MS);
      } finally {
        isOrchestratingRef.current = false;
        const pending = pendingSyncStateRef.current;
        if (pending) {
          pendingSyncStateRef.current = null;
          const me = pending.players.find(p => p.peerId === peerIdRef.current);
          if (me) setMyIndex(me.id);
          dispatch({ type: 'SET_GAME_STATE', payload: pending });
        }
      }
    };
    const next = orchestrationTailRef.current.then(task);
    // Swallow rejections so a single failed step doesn't poison the chain.
    orchestrationTailRef.current = next.catch(() => {});
    return next;
  };

  // ── Trick completion ──
  useEffect(() => {
    if (state.gamePhase !== 'PLAYING') return;
    if (state.currentTrick.length !== state.numPlayers) return;
    if (trickCompletingRef.current) return;
    trickCompletingRef.current = true;
    isOrchestratingRef.current = true;
    (async () => {
      await new Promise(r => setTimeout(r, TRICK_REVEAL_DELAY_MS));

      const winnerPlay = state.ledSuit
        ? getTrickWinner(state.currentTrick, state.ledSuit, state.trumpSuit)
        : state.currentTrick[0];
      const winnerIdx = winnerPlay.playerIndex;

      sounds.capture();
      await flipTransition(() => {
        setSweepingToPlayer(winnerIdx);
        dispatch({ type: 'COMPLETE_TRICK' });
      }, FLIP_SWEEP_MS);
      flushSync(() => {
        setSweepingToPlayer(null);
      });

      isOrchestratingRef.current = false;
      const pending = pendingSyncStateRef.current;
      if (pending) {
        pendingSyncStateRef.current = null;
        const me = pending.players.find(p => p.peerId === peerIdRef.current);
        if (me) setMyIndex(me.id);
        dispatch({ type: 'SET_GAME_STATE', payload: pending });
      }

      trickCompletingRef.current = false;

      // Finalize the round (host only) either after the last trick or as soon
      // as the bidder team can no longer reach the target (opposition has
      // captured > 350 - bid and all partners are revealed).
      const postState = stateRef.current;
      const lastTrickPlayed = postState.completedTricks.length >= numTricks(postState.numPlayers);
      const cannotMakeBid = bidderCannotMakeBid(postState);
      if (
        postState.gamePhase === 'PLAYING' &&
        (!isMultiplayer || isHost) &&
        (lastTrickPlayed || cannotMakeBid)
      ) {
        await new Promise(r => setTimeout(r, 500));
        dispatch({ type: 'END_ROUND' });
      }
    })();
  }, [state.gamePhase, state.currentTrick.length, isHost, isMultiplayer, state.numPlayers]);

  // ── Auto-redeal when all players passed ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'BIDDING') return;
    if (state.currentBid != null) return;
    if (state.passedPlayers.length !== state.numPlayers) return;
    const t = window.setTimeout(() => {
      dispatch({ type: 'START_ROUND' });
    }, 1500);
    return () => window.clearTimeout(t);
  }, [state.gamePhase, state.passedPlayers.length, state.currentBid, state.numPlayers, isHost, isMultiplayer]);

  // ── AI: bidding ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'BIDDING') return;
    const bidder = state.players[state.biddingTurn];
    if (!bidder || bidder.isHuman) return;
    if (aiThinkingRef.current) return;
    aiThinkingRef.current = true;
    const turn = state.biddingTurn;
    const curBid = state.currentBid;
    const hand = bidder.hand;
    const timer = setTimeout(() => {
      const decision = aiChooseBid(hand, curBid);
      if (decision === 'PASS') {
        dispatch({ type: 'PASS_BID', payload: { playerIndex: turn } });
      } else {
        sounds.bid();
        dispatch({ type: 'PLACE_BID', payload: { playerIndex: turn, amount: decision } });
      }
      aiThinkingRef.current = false;
    }, AI_BID_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [state.gamePhase, state.biddingTurn, state.currentBid, isHost, isMultiplayer]);

  // ── AI: trump selection ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'CHOOSING_TRUMP') return;
    const chooser = state.players[state.bidWinner];
    if (!chooser || chooser.isHuman) return;
    if (chooser.peerId && !state.trumpSuit) {
      // Wait for the human pick. This branch only runs for non-humans.
    }
    if (state.trumpSuit) return; // already chose, deal will run below
    if (aiThinkingRef.current) return;
    aiThinkingRef.current = true;
    const hand = chooser.hand;
    const timer = setTimeout(() => {
      const suit = aiChooseTrump(hand);
      dispatch({ type: 'CHOOSE_TRUMP', payload: { suit } });
      setTimeout(() => dispatch({ type: 'DEAL_REMAINING' }), 200);
      aiThinkingRef.current = false;
    }, AI_TRUMP_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [state.gamePhase, state.bidWinner, state.trumpSuit, isHost, isMultiplayer]);

  // ── After human picks trump, host auto-deals remaining ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'CHOOSING_TRUMP') return;
    if (!state.trumpSuit) return;
    const chooser = state.players[state.bidWinner];
    if (!chooser?.isHuman) return; // bot path handles its own deal-remaining
    const t = window.setTimeout(() => dispatch({ type: 'DEAL_REMAINING' }), 250);
    return () => window.clearTimeout(t);
  }, [state.gamePhase, state.trumpSuit, state.bidWinner, isHost, isMultiplayer]);

  // ── AI: calling partners ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'CALLING_PARTNERS') return;
    const bidder = state.players[state.bidWinner];
    if (!bidder || bidder.isHuman) return;
    if (aiThinkingRef.current) return;
    aiThinkingRef.current = true;
    const timer = setTimeout(() => {
      const cards = aiChooseCallCards(bidder.hand, state.numPlayers, state.bidValue, state.trumpSuit);
      dispatch({ type: 'CALL_PARTNERS', payload: { cardIds: cards.map(c => c.id) } });
      sounds.partners();
      aiThinkingRef.current = false;
    }, AI_PARTNER_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [state.gamePhase, state.bidWinner, state.bidValue, isHost, isMultiplayer]);

  // ── AI: playing a card ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;
    if (state.gamePhase !== 'PLAYING') return;
    if (state.currentTrick.length >= state.numPlayers) return;
    const player = state.players[state.currentTurn];
    if (!player || player.isHuman) return;
    if (aiThinkingRef.current) return;
    if (player.hand.length === 0) return;
    aiThinkingRef.current = true;
    const timer = setTimeout(async () => {
      const ledSuit = state.ledSuit;
      const chosen = aiChooseCard(
        player.hand,
        ledSuit,
        state.trumpSuit,
        state.currentTrick.map(tp => tp.card),
        state.currentTrick,
        state.currentTurn,
        knownTeamsForPlayer(state, state.currentTurn),
      );
      if (!chosen) { aiThinkingRef.current = false; return; }

      const payload = { playerIndex: state.currentTurn, cardId: chosen.id };
      await executeOrchestratedPlay(payload);
      aiThinkingRef.current = false;
    }, AI_PLAY_DELAY_MS);
    return () => { clearTimeout(timer); aiThinkingRef.current = false; };
  }, [state.gamePhase, state.currentTurn, state.currentTrick.length, state.ledSuit, isHost, isMultiplayer]);

  // ── Dispatch (local or network) ──
  const handleDispatch = (action: Action) => {
    if (isHost) { dispatch(action); return; }
    if (isSpectator) return;
    // Clients wait for the authoritative encrypted snapshot. Optimistically
    // calling partners would require other players' private hands.
    void sendToHost({ type: 'CLIENT_ACTION', payload: action });
  };

  // ── Chat sounds + unread tracking ──
  const prevChatLenRef = useRef<number | null>(null);
  useEffect(() => {
    const len = state.chatLog?.length ?? 0;
    if (prevChatLenRef.current === null) {
      prevChatLenRef.current = len;
      return;
    }
    if (len > prevChatLenRef.current) {
      const latest = state.chatLog[len - 1];
      if (latest && latest.playerIndex !== myIndex) sounds.chat();
    }
    prevChatLenRef.current = len;
  }, [state.chatLog, myIndex]);

  useEffect(() => {
    const len = state.chatLog?.length ?? 0;
    const prev = lastSeenChatLenRef.current;
    if (isMobile && mobileChatOpen) {
      lastSeenChatLenRef.current = len;
      return;
    }
    if (len > prev) {
      setChatUnread(u => u + (len - prev));
    }
    lastSeenChatLenRef.current = len;
  }, [state.chatLog, isMobile, mobileChatOpen]);

  const markChatRead = () => {
    lastSeenChatLenRef.current = state.chatLog?.length ?? 0;
    setChatUnread(0);
  };

  const sendChat = (text: string) => {
    if (!isMultiplayer) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    const sender = state.players[myIndex];
    if (!sender) return;
    const msg: ChatMessage = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      playerIndex: myIndex,
      name: sender.name,
      text: trimmed.slice(0, CHAT_MAX_LEN),
      ts: Date.now(),
    };
    handleDispatch({ type: 'SEND_CHAT', payload: msg });
  };

  const me = isSpectator ? undefined : state.players[myIndex];

  const isMyTurn = !isSpectator
    && state.currentTurn === myIndex
    && state.gamePhase === 'PLAYING'
    && state.currentTrick.length < state.numPlayers;

  // ── Legal cards for my turn ──
  const legalCardIds = new Set<string>();
  if (isMyTurn && me) {
    const legal = getPlayableCards(me.hand, state.ledSuit);
    for (const c of legal) legalCardIds.add(c.id);
  }

  // ── Bidding helpers ──
  const canBid = !isSpectator && state.gamePhase === 'BIDDING' && state.biddingTurn === myIndex;
  const minBidAmount = nextBidAmount(state.currentBid);

  // ── Trump helpers ──
  const canChooseTrump = !isSpectator
    && state.gamePhase === 'CHOOSING_TRUMP'
    && state.bidWinner === myIndex
    && !state.trumpSuit;

  // ── Partner-call helpers ──
  const canCallPartners = !isSpectator
    && state.gamePhase === 'CALLING_PARTNERS'
    && state.bidWinner === myIndex;
  const partnersRequired = state.bidValue > 0 ? partnerCardsForBid(state.bidValue) : 0;
  const callableCards = canCallPartners && me ? getCallableCards(me.hand, state.numPlayers) : [];

  // ── Human actions ──
  const executePlayCard = (cardId: string) => {
    if (!isMyTurn || !me) return;
    if (!legalCardIds.has(cardId)) return;
    const payload = { playerIndex: myIndex, cardId };
    if (secureClientRef.current) {
      void sendToHost({ type: 'CLIENT_ACTION', payload: { type: 'PLAY_CARD', payload } });
    } else void executeOrchestratedPlay(payload);
  };

  const executeBid = (amount: number) => {
    if (!canBid) return;
    if (!Number.isInteger(amount) || amount % BID_STEP !== 0 || amount < minBidAmount || amount > MAX_BID) return;
    sounds.bid();
    handleDispatch({ type: 'PLACE_BID', payload: { playerIndex: myIndex, amount } });
  };

  const executePass = () => {
    if (!canBid) return;
    handleDispatch({ type: 'PASS_BID', payload: { playerIndex: myIndex } });
  };

  const executeChooseTrump = (suit: Suit) => {
    if (!canChooseTrump) return;
    handleDispatch({ type: 'CHOOSE_TRUMP', payload: { suit } });
    // The "after human picks trump" effect schedules DEAL_REMAINING.
  };

  const executeCallPartners = (cards: Card[]) => {
    if (!canCallPartners) return;
    if (cards.length !== partnersRequired) return;
    sounds.partners();
    handleDispatch({ type: 'CALL_PARTNERS', payload: { cardIds: cards.map(c => c.id) } });
  };

  // ── Layout positions ──
  const myPosition: Slot = 'bottom';
  const positions: PositionedPlayer[] = state.players.map((_, i) => ({
    playerIndex: i,
    slot: slotFor(i, myIndex, state.numPlayers),
  }));
  const order = slotOrder(state.numPlayers);
  const playerAt = (slot: Slot): number => positions.find(p => p.slot === slot)?.playerIndex ?? -1;
  const topSlots = order.filter(s => s === 'top-left' || s === 'top-center' || s === 'top-right');
  const topPlayers: number[] = topSlots.map(s => playerAt(s)).filter(i => i !== -1);
  const leftPlayer = playerAt('left');
  const rightPlayer = playerAt('right');

  const offlinePlayers = state.players.filter(p => p.isHuman && p.id !== 0 && !p.isOnline);
  const isPaused = (offlinePlayers.length > 0 && state.gamePhase !== 'LOBBY') || isDisconnected;

  const onLeaveRoom = () => {
    const finish = () => { clearSession(); window.location.reload(); };
    if (isMultiplayer && !isHost && secureClientRef.current?.ready) {
      void sendToHost({ type: 'PLAYER_LEAVE' }).finally(() => setTimeout(finish, 100));
      return;
    }
    finish();
  };

  if (state.gamePhase === 'LOBBY') {
    return (
      <Lobby
        state={state}
        isMultiplayer={isMultiplayer}
        isHost={isHost}
        peerId={peerId}
        roomInvite={roomInvite}
        myIndex={myIndex}
        playerName={playerName}
        setPlayerName={setPlayerName}
        joinId={joinId}
        setJoinId={setJoinId}
        savedSession={savedSession}
        setSavedSession={setSavedSession}
        joinError={joinError}
        clearJoinError={() => setJoinError(null)}
        onCreateRoom={initHostWithRef}
        onJoinRoom={joinGame}
        onStartSinglePlayer={(numPlayers) => {
          setIsHost(true);
          setIsMultiplayer(true);
          setMyIndex(0);
          dispatch({ type: 'START_GAME', payload: { playerName: playerName || 'You', numPlayers } });
        }}
        onStartRound={() => dispatch({ type: 'START_ROUND' })}
        onSetNumPlayers={(numPlayers) => dispatch({ type: 'SET_NUM_PLAYERS', payload: { numPlayers } })}
        onLeaveRoom={onLeaveRoom}
      />
    );
  }

  const gameContext: GameContextValue = {
    state, dispatch, handleDispatch,
    myIndex, isHost, isMultiplayer, isSpectator, peerId, joinId, roomInvite, isDisconnected,
    showMyCaptures, setShowMyCaptures,
    mobileLogOpen, setMobileLogOpen,
    mobileChatOpen, setMobileChatOpen,
    chatUnread, markChatRead, sendChat,
    visualThrow, mobileOpponentSource, sweepingToPlayer,
    legalCardIds,
    executePlayCard, executeBid, executePass,
    executeChooseTrump,
    executeCallPartners,
    canBid, minBidAmount,
    canChooseTrump,
    canCallPartners, partnersRequired, callableCards,
    myPosition, positions, topPlayers, leftPlayer, rightPlayer,
    logEndRef,
    isPaused, offlinePlayers,
  };

  return (
    <GameProvider value={gameContext}>
      {isMobile ? <MobileView /> : <DesktopView />}
    </GameProvider>
  );
}
