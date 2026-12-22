import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { Room } from './types';

type Connection = { ticket: string; url: string; voiceAvailable: boolean };
export type LiveStatus = 'connecting' | 'live' | 'reconnecting';

export function useRoomConnection(roomId: string | undefined, onRoom: (room: Room) => void, onError: (error: unknown) => void) {
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  const callbacks = useRef({ onRoom, onError });
  callbacks.current = { onRoom, onError };
  useEffect(() => {
    setVoiceAvailable(false);
    setStatus('connecting');
    if (!roomId) return;
    const lifetime = new AbortController();
    let stopped = false;
    let live = false;
    let polling = false;
    let socket: WebSocket | undefined;
    let connectionRequest: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let generation = 0;
    let lastMessage = 0;

    const closeSocket = () => {
      if (!socket) return;
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
      socket = undefined;
    };
    const stop = () => {
      stopped = true; generation++;
      clearTimeout(retry);
      connectionRequest?.abort();
      lifetime.abort();
      closeSocket();
    };
    const denied = (error: unknown) => {
      if (!(error instanceof ApiError) || ![401, 403, 404].includes(error.status)) return false;
      stop();
      callbacks.current.onError(error);
      return true;
    };
    // Keep a usable, current room even if the network blocks WebSockets.
    // One request at a time; healthy sockets need no background HTTP polling.
    const refresh = async () => {
      if (stopped || polling || document.visibilityState === 'hidden') return;
      polling = true;
      try {
        const room = await api<Room>(`/rooms/${roomId}`, undefined, { signal: lifetime.signal });
        if (!stopped) callbacks.current.onRoom(room);
      } catch (error) {
        if (!stopped) denied(error);
      } finally { polling = false; }
    };
    const schedule = () => {
      if (stopped) return;
      live = false;
      setStatus('reconnecting');
      clearTimeout(retry);
      const delay = Math.min(10000, 1000 * 2 ** Math.min(attempts++, 4)) + Math.random() * 500;
      retry = setTimeout(() => { void connect(); }, delay);
      void refresh();
    };
    const connect = async () => {
      if (stopped || connectionRequest || socket) return;
      const attempt = ++generation;
      const request = new AbortController();
      connectionRequest = request;
      try {
        const connection = await api<Connection>(`/rooms/${roomId}/connection`, {}, { signal: request.signal });
        if (stopped || attempt !== generation) return;
        setVoiceAvailable(connection.voiceAvailable);
        const url = new URL(connection.url, window.location.href);
        url.protocol = url.protocol === 'http:' || url.protocol === 'ws:' ? 'ws:' : 'wss:';
        const current = new WebSocket(url);
        socket = current;
        lastMessage = Date.now();
        current.onopen = () => {
          if (stopped || socket !== current) return;
          // Tickets travel in frames, never URLs or browser storage.
          current.send(JSON.stringify({ type: 'authenticate', ticket: connection.ticket }));
        };
        current.onmessage = event => {
          if (stopped || socket !== current) return;
          try {
            const message = JSON.parse(event.data);
            if (message.type !== 'room' && message.type !== 'heartbeat') return;
            lastMessage = Date.now(); attempts = 0; live = true; setStatus('live');
            if (message.type === 'room') callbacks.current.onRoom(message.room as Room);
          } catch { reconnect(); }
        };
        current.onclose = event => {
          if (stopped || socket !== current) return;
          socket = undefined;
          if (event.code === 4403) {
            denied(new ApiError('You have left or been removed from this room.', 403));
          } else {
            // An expired ticket needs a new ticket, not a page reload.
            schedule();
          }
        };
        current.onerror = () => { if (socket === current) reconnect(); };
      } catch (error) {
        if (!stopped && attempt === generation && !denied(error)) schedule();
      } finally {
        if (connectionRequest === request) connectionRequest = undefined;
      }
    };
    const reconnect = () => {
      if (stopped) return;
      generation++;
      connectionRequest?.abort();
      connectionRequest = undefined;
      closeSocket();
      schedule();
    };
    const resume = () => {
      if (stopped || document.visibilityState === 'hidden') return;
      void refresh();
      if (!live || Date.now() - lastMessage > 15000) {
        reconnect();
        clearTimeout(retry);
        void connect();
      }
    };
    const watchdog = setInterval(() => {
      if (stopped || !socket) return;
      if (Date.now() - lastMessage > 25000) reconnect();
      else if (socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: 'ping' })); } catch { reconnect(); }
      }
    }, 10000);
    const fallback = setInterval(() => { if (!live) void refresh(); }, 3000);
    window.addEventListener('online', resume);
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    void connect();
    return () => {
      stop(); clearInterval(watchdog); clearInterval(fallback);
      window.removeEventListener('online', resume);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [roomId]);
  return { status, voiceAvailable };
}
