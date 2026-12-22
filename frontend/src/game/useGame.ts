import { useTurnFeedback, useWinFeedback } from '../components/GameFeedback';
import type { DraftRules } from '../components/DraftProgress';
import type { Competition } from './types';
import { useEffect, useRef, useState } from 'react';
import { SLOTS } from './data';
import { api, ApiError, type Account, type BrowserSession } from '../api';
import type { FeedEntry, MatchPlan, MomentumBar, Player, Screen, Side, Slot, Squad, XI } from './types';

interface GameState extends DraftRules {
  preset?: string | null;
  resultViewed?: boolean;
  competition?: Competition;
  edition?: number | null;
  screen: Screen;
  opponentName: string;
  opponentJoined: boolean;
  turn: Side | 'done';
  pickNumber: number;
  rerollsUsed: number;
  rolling: boolean;
  rollName: string;
  rolled: Squad | null;
  selectedId: string | null;
  order?: string[];
  abandoned?: boolean;
  yourXI: XI;
  opponentXI: XI;
  taken: Record<string, boolean>;
  recentSquads: string[];
  opponentThinking: boolean;
  toast: string | null;
  match: MatchPlan | null;
  timelineIndex: number;
  feed: FeedEntry[];
  bars: MomentumBar[];
  innings: number;
  yourScore: string;
  opponentScore: string;
  batting: Side | null;
  wicketPulse: boolean;
  matchDone: boolean;
}

const freshState = (): GameState => ({
  competition: 't20', edition: null, resultViewed: false, screen: 'landing', opponentName: 'AI', opponentJoined: false,
  turn: 'you', pickNumber: 1, rerollsUsed: 0,
  rolling: false, rollName: '', rolled: null, selectedId: null,
  yourXI: {}, opponentXI: {}, taken: {}, recentSquads: [], opponentThinking: false,
  toast: null, match: null, timelineIndex: 0, feed: [], bars: [], innings: 1,
  yourScore: '—', opponentScore: '—', batting: null, wicketPulse: false,
  matchDone: false,
});

const countXI = (xi: XI) => SLOTS.filter((slot) => Boolean(xi[slot.id])).length;
const fits = (xi: XI, role: Player['role']) => SLOTS.some((slot) => !xi[slot.id] && slot.accepts.includes(role));
const pickable = (state: GameState, player: Player) => !state.taken[player.id] && fits(state.yourXI, player.role);

export function useGame() {
  const [state, setState] = useState<GameState>(freshState);
  const current = useRef(state);
  const timeouts = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const rollInterval = useRef<ReturnType<typeof setInterval> | null>(null);

  const update = (patch: Partial<GameState>) => {
    current.current = { ...current.current, ...patch };
    setState(current.current);
  };
  const schedule = (fn: () => void, delay: number) => {
    const id = setTimeout(() => { timeouts.current.delete(id); fn(); }, delay);
    timeouts.current.add(id);
  };
  const clearTimers = () => {
    timeouts.current.forEach(clearTimeout);
    timeouts.current.clear();
    if (rollInterval.current) clearInterval(rollInterval.current);
    rollInterval.current = null;
  };

  useEffect(() => () => {
    timeouts.current.forEach(clearTimeout);
    if (rollInterval.current) clearInterval(rollInterval.current);
  }, []);

  const reset = () => { if (pending.current) return; clearTimers(); sessionStorage.removeItem('out-game'); saved.current = null; setSyncNeeded(false); setOpponentCount(0); update(freshState()); };
  type SavedGame = { id: string; version: number; state: Partial<GameState>; opponentCount: number };
  const saved = useRef<SavedGame | null>(null);
  useTurnFeedback(state.screen==='draft'&&state.turn==='you',saved.current?`${saved.current.id}:${state.pickNumber}`:undefined);
  useWinFeedback(state.matchDone&&state.match?.result.winner==='you'?saved.current?.id:undefined);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [account, setAccount] = useState<Account | null>(null);
  const [ready, setReady] = useState(false);
  const [opponentCount, setOpponentCount] = useState(0);
  const [syncNeeded, setSyncNeeded] = useState(false);
  const load = (game: SavedGame) => {
    saved.current = game; sessionStorage.setItem('out-game', game.id); setOpponentCount(game.opponentCount);
    update({ ...game.state, opponentName: 'AI', opponentJoined: true, selectedId: null,
      opponentXI: game.state.opponentXI ?? {}, opponentThinking: game.state.turn === 'opp', rolling: false,
      ...(game.state.resultViewed ? {screen: 'result' as const} : {}) });
  };
  useEffect(() => {
    let active = true; let restoring = false; let finished = false; let attempts = 0;
    let retry: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const restore = async () => {
      if (!active || restoring || finished) return;
      restoring = true;
      clearTimeout(retry);
      try {
        const a = await api<BrowserSession>('/auth/me', undefined, { signal: controller.signal });
        if (!active) return;
        setAccount(a.user ? { user: a.user, csrf: a.csrf } : null);
        const id = sessionStorage.getItem('out-game');
        if (id) {
          try {
            const game = await api<SavedGame>(`/games/${id}`, undefined, { signal: controller.signal });
            if (!active) return;
            if (game.state.abandoned) sessionStorage.removeItem('out-game');
            else { load(game); if (game.state.match && !game.state.resultViewed) schedule(applyEntry, 700); }
          } catch (error) {
            if (!active) return;
            if (!(error instanceof ApiError) || ![401, 403, 404].includes(error.status)) throw error;
            sessionStorage.removeItem('out-game');
          }
        }
        if (active) { finished = true; update({ toast: null }); setReady(true); }
      } catch (error) {
        if (!active) return;
        if (error instanceof ApiError && [401, 403].includes(error.status)) {
          sessionStorage.removeItem('out-game'); finished = true;
          update({ toast: error.status === 401 ? null : error.message }); setReady(true);
        } else {
          update({ toast: 'Connection interrupted. Reconnecting to your saved game…' });
          retry = setTimeout(() => { void restore(); }, Math.min(10000, 1000 * 2 ** Math.min(attempts++, 4)));
        }
      } finally { restoring = false; }
    };
    const resume = () => { if (document.visibilityState !== 'hidden') void restore(); };
    window.addEventListener('online', resume);
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    void restore();
    return () => {
      active = false; clearTimeout(retry); controller.abort();
      window.removeEventListener('online', resume);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, []);
  const request = async (fn: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); update({ toast: null });
    try { await fn(); } catch (error) { update({ toast: (error as Error).message, rolling: false }); }
    finally { pending.current = false; setBusy(false); }
  };
  useEffect(() => {
    if (state.screen !== 'draft' && !syncNeeded) return;
    let active = true; let checking = false;
    const controller = new AbortController();
    const check = async () => {
      const previous = saved.current;
      if (!active || pending.current || checking || !previous || document.visibilityState === 'hidden') return;
      checking = true;
      try {
        const game = await api<SavedGame>(`/games/${previous.id}`, undefined, { signal: controller.signal });
        if (!active || pending.current || saved.current?.id !== game.id) return;
        if (game.version > saved.current.version) {
          const startPlayback = current.current.screen !== 'match' && game.state.screen === 'match' && !game.state.resultViewed;
          if (game.state.abandoned) reset();
          else { load(game); if (startPlayback) schedule(applyEntry, 700); }
          if (syncNeeded) update({ toast: null });
        }
        setSyncNeeded(false);
      } catch { /* Keep the persisted turn and retry on the next poll. */ }
      finally { checking = false; }
    };
    const timer = setInterval(() => { if (state.turn === 'opp' || syncNeeded) void check(); }, 750);
    const resume = () => { void check(); };
    window.addEventListener('online', resume);
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    if (syncNeeded) void check();
    return () => {
      active = false; clearInterval(timer); controller.abort();
      window.removeEventListener('online', resume);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [state.screen, state.turn, syncNeeded]);
  const startPractice = (preset?: string | null, rulesVersion: 1 | 2 = 2) => request(async () => {
    if (!account) await api<BrowserSession>('/auth/guest', {});
    const game = await api<SavedGame>('/games', { ...(preset ? { preset } : {}), draft_rules_version: rulesVersion });
    clearTimers(); setSyncNeeded(false);
    update(freshState());
    load(game);
  });
  const mutate = async (action: string, extra = {}, apply = true) => {
    if (!saved.current) throw new Error('Start a practice game first');
    try {
      const game = await api<SavedGame>(`/games/${saved.current.id}/actions`, { action, version: saved.current.version, ...extra });
      setSyncNeeded(false);
      if (apply) load(game); return game;
    } catch (error) {
      // Release the action controls immediately; recover by reading state,
      // never by replaying a roll/pick whose response may have been lost.
      setSyncNeeded(true);
      throw error;
    }
  };
  const rerollsLeft = Math.max(0, 3 - state.rerollsUsed);
  const noFit = Boolean(state.rolled && !state.rolled.players.some(player => pickable(state, player)));
  const rollSquad = (_reroll = false) => request(async () => {
    update({ rolling: true, selectedId: null });
    const game = await mutate('roll', {}, false);
    load(game);
  });
  const selectPlayer = (player: Player) => { if (!busy && current.current.turn === 'you' && pickable(current.current, player)) update({ selectedId: player.id }); };
  const placePlayer = (slot: Slot) => request(async () => { await mutate('pick', { player_id: current.current.selectedId, slot_id: slot.id }); });

  const applyEntry = () => {
    const now = current.current;
    if (now.screen !== 'match' || !now.match || now.timelineIndex >= now.match.timeline.length) {
      if (now.screen === 'match') update({ matchDone: true, screen: 'result' });
      return;
    }
    const entry = now.match.timeline[now.timelineIndex];
    const additions: FeedEntry[] = [
      ...(entry.text ? [{ over: entry.over, kind: entry.kind, text: entry.text }] : []),
    ];
    const previousBar = now.bars.at(-1);
    update({
      timelineIndex: now.timelineIndex + 1,
      feed: [...additions.reverse(), ...now.feed].slice(0, 60),
      bars: entry.bar ? [...(previousBar && previousBar.innings !== entry.bar.innings ? [] : now.bars), entry.bar] : now.bars,
      batting: entry.batting ?? now.batting,
      innings: entry.innings,
      yourScore: entry.youScore,
      opponentScore: entry.oppScore,
      wicketPulse: Boolean(entry.wicket),
    });
    if (entry.wicket) schedule(() => update({ wicketPulse: false }), 450);
    schedule(applyEntry, 1000);
  };

  const startMatch = () => request(async () => {
    const game = await mutate('match');
    update({ screen: 'match', match: game.state.match, timelineIndex: 0, feed: [], bars: [], innings: 1,
      yourScore: '—', opponentScore: '—', batting: game.state.match?.firstBatting, matchDone: false });
    schedule(applyEntry, 700);
  });

  const skipMatch = () => {
    const now = current.current;
    if (!now.match) return;
    clearTimers();
    const last = now.match.timeline.at(-1)!;
    const feed = now.match.timeline.flatMap((entry) => [
      ...(entry.text ? [{ over: entry.over, kind: entry.kind, text: entry.text }] : []),
    ]).reverse().slice(0, 60);
    const bars = now.match.timeline.map((entry) => entry.bar).filter((bar): bar is MomentumBar => Boolean(bar));
    update({ timelineIndex: now.match.timeline.length, feed, bars: bars.filter((bar) => bar.innings === 2),
      batting: last.batting ?? now.batting, innings: 2, yourScore: last.youScore,
      opponentScore: last.oppScore, matchDone: true, wicketPulse: false, screen: 'result' });
  };

  useEffect(() => {
    if (state.screen !== 'result' || !saved.current) return;
    let active = true; let timer: ReturnType<typeof setTimeout>;
    const id = saved.current.id;
    const persist = async () => {
      try { const game = await api<SavedGame>(`/games/${id}/complete`, {}); if (active && saved.current?.id === id) { saved.current = game; update({ toast: null, resultViewed: true }); } }
      catch { if (active) { update({ toast: 'Saving your result interrupted. Retrying…' }); timer = setTimeout(() => { void persist(); }, 3000); } }
    };
    void persist(); return () => { active = false; clearTimeout(timer); };
  }, [state.screen]);

  return {
    state, busy: busy || (state.screen === 'result' && !state.resultViewed), account, ready,
    rerollsLeft,
    noFit,
    yourCount: countXI(state.yourXI),
    opponentCount,
    isPickable: (player: Player) => pickable(state, player),
    actions: {
      logout: () => request(async () => { await api('/auth/logout', {}); window.location.assign('/login'); }),
      reset, startPractice, rollSquad, selectPlayer, placePlayer, startMatch,
      skipMatch,
      setOrder: (order: string[]) => request(async () => { await mutate('formation', { order }); }),
      exitMatch: () => request(async () => {
        await mutate('exit'); clearTimers(); sessionStorage.removeItem('out-game'); saved.current = null; setOpponentCount(0); update(freshState());
      }),
      showResult: () => update({ screen: 'result' }),
    },
  };
}
