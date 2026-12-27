// Self-hosted voice calls over one WebSocket, for a server the browser can't reach over UDP (a Zo). The voice bridge
// (agents/voice-worker/bridge.py) joins the LiveKit room for the browser; the sound passes here as PCM16 mono 24 kHz,
// through the same mic capture and player as an xAI call. What else passes is what livekit.ts lists.
import type { SelfHostedEvents, SelfHostedLink } from './livekit';

export interface BridgeEvents extends SelfHostedEvents {
  /** A piece of the bot's voice, to play. */
  onAudio(pcm: Int16Array): void;
}

/** The server gives a path on its own address, or a full wss:// address. */
export function socketUrl(audioUrl: string, page = location.href): string {
  const url = new URL(audioUrl, page);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  return url.href;
}

export class BridgeLink implements SelfHostedLink {
  private ws: WebSocket | null = null;
  private closed = false;

  constructor(private readonly ev: BridgeEvents) {}

  connect(audioUrl: string, token: string) {
    const ws = new WebSocket(socketUrl(audioUrl));
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', token }));
    ws.onclose = () => this.close('Call dropped');
    ws.onmessage = (m) => {
      if (this.closed) return;
      if (typeof m.data !== 'string') { this.ev.onAudio(new Int16Array(m.data as ArrayBuffer)); return; }
      try { this.handle(JSON.parse(m.data)); } catch (e) { console.warn('[voice] bad event', e); }
    };
  }

  private handle(e: Record<string, any>) {
    switch (e.type) {
      case 'agent': this.ev.onAgentJoined(); break;
      case 'state': this.ev.onState({ listening: e.state === 'listening', thinking: e.state === 'thinking', speaking: e.state === 'speaking' }); break;
      case 'caption': this.ev.onCaption(String(e.id), e.role === 'user' ? 'user' : 'assistant', String(e.text ?? ''), !!e.final, e.mode === 'append' ? 'append' : 'set'); break;
      case 'task': if (Number.isFinite(e.seq)) this.ev.onTask(Number(e.seq), String(e.request ?? '')); break;
      case 'closed': this.close(); this.ev.onClosed(String(e.reason ?? '')); break;
    }
  }

  level() { return null; }

  /** Muting silences the mic itself (MicCapture); the silence is still sent, so the worker hears a sentence end. */
  setMuted() {}

  sendAudio(pcm: Int16Array) {
    // On a stalled network the mic is dropped rather than queued: 200 KB is about 4 s of it.
    if (this.ws?.readyState === WebSocket.OPEN && this.ws.bufferedAmount < 200_000) this.ws.send(pcm as Int16Array<ArrayBuffer>);
  }

  /** A [work_landed] note for the worker to tell the caller. */
  sendNote(text: string) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'note', text }));
  }

  close(reason = '') {
    if (this.closed) return;
    this.closed = true;
    try { this.ws?.close(1000, 'call ended'); } catch { /* ignore */ }
    this.ws = null;
    if (reason) this.ev.onClosed(reason);
  }
}
