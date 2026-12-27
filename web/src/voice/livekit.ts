// Self-hosted voice calls (sprint 1, VC-04): the browser joins a LiveKit room, and the Bot HQ voice worker
// (Silero VAD + faster-whisper + Kokoro) is the voice agent in it. The browser only sends the mic and plays the bot;
// the worker runs the relay tools through Bot HQ itself. Loaded on demand, so xAI and OpenAI calls never download it.
//
// What passes between the browser and the worker, besides audio:
// - lk.transcription (from LiveKit Agents): captions of both sides.
// - lk.agent.state (a participant attribute): listening, thinking or speaking.
// - bothq.task (worker → browser): {"seq": n, "request": "..."} when send_task handed work to the bot, so the browser
//   can watch for it to land, as it does in a realtime call.
// - bothq.note (browser → worker): a [work_landed] note to say out loud.
import type { Room, RemoteParticipant, RemoteTrack } from 'livekit-client';

export interface SelfHostedEvents {
  /** The worker joined: the call is live. */
  onAgentJoined(): void;
  /** The worker left or the room closed. An empty reason: it said goodbye and hung up. */
  onClosed(reason: string): void;
  onState(state: { listening: boolean; thinking: boolean; speaking: boolean }): void;
  onCaption(id: string, role: 'user' | 'assistant', text: string, final: boolean, mode: 'set' | 'append'): void;
  onTask(seq: number, request: string): void;
  /** The bot's sound arrived here (WebRTC; over the bridge, onAudio tells). */
  onHeard?(): void;
}

/** What a call needs from its connection to the self-hosted voice: LiveKitLink here, or BridgeLink (bridge.ts). */
export interface SelfHostedLink {
  /** How loud the bot is, when the link plays it itself; null when the call's own player does. */
  level(): number | null;
  setMuted(m: boolean): Promise<void> | void;
  sendAudio?(pcm: Int16Array): void;
  sendNote(text: string): void;
  close(reason?: string): void;
}

/** Whether a received track has carried sound: totalAudioEnergy stays at (almost) nothing for silence. */
export function loud(stats: Iterable<[string, any]> | undefined): boolean {
  for (const [, s] of stats ?? []) if (s.type === 'inbound-rtp' && s.totalAudioEnergy > 1e-5) return true;
  return false;
}

export class LiveKitLink implements SelfHostedLink {
  private room: Room | null = null;
  private agent: RemoteParticipant | null = null;
  private audioEls: HTMLMediaElement[] = [];
  private tracks = new Set<RemoteTrack>();
  private closed = false;

  constructor(private readonly ev: SelfHostedEvents) {}

  async connect(url: string, token: string, mic: MediaStreamTrack) {
    const { Room, RoomEvent, Track } = await import('livekit-client');
    const room = new Room({ adaptiveStream: false, dynacast: false });
    this.room = room;

    const isAgent = (p: RemoteParticipant) => p.isAgent || p.identity.startsWith('agent-');
    const seeAgent = (p: RemoteParticipant) => {
      if (this.agent || !isAgent(p)) return;
      this.agent = p;
      this.ev.onAgentJoined();
      this.readState(p.attributes);
    };

    room.on(RoomEvent.ParticipantConnected, seeAgent);
    room.on(RoomEvent.ParticipantDisconnected, (p) => { if (p === this.agent) this.close('The voice agent left the call'); });
    room.on(RoomEvent.ParticipantAttributesChanged, (changed, p) => { if (p === this.agent) this.readState(changed); });
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (track.kind !== Track.Kind.Audio) return;
      const el = track.attach();
      el.autoplay = true;
      this.audioEls.push(el);
      this.tracks.add(track);
      void this.listen(track);
    });
    room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => this.tracks.delete(track));
    room.on(RoomEvent.Disconnected, () => this.close('Call dropped'));

    room.registerTextStreamHandler('lk.transcription', async (reader, from) => {
      const a = reader.info.attributes ?? {};
      const id = a['lk.segment_id'] ?? reader.info.id;
      const final = a['lk.transcription_final'] === 'true';
      if (from.identity === room.localParticipant.identity) {
        // The caller's words: each stream holds the whole segment so far.
        this.ev.onCaption(id, 'user', await reader.readAll(), final, 'set');
        return;
      }
      for await (const chunk of reader) this.ev.onCaption(id, 'assistant', chunk, false, 'append');
      this.ev.onCaption(id, 'assistant', '', true, 'append');
    });
    room.registerTextStreamHandler('bothq.task', async (reader) => {
      try {
        const t = JSON.parse(await reader.readAll()) as { seq?: number; request?: string };
        if (Number.isFinite(t.seq)) this.ev.onTask(Number(t.seq), String(t.request ?? ''));
      } catch { /* not ours */ }
    });

    await room.connect(url, token, { autoSubscribe: true });
    await room.localParticipant.publishTrack(mic, { source: Track.Source.Microphone, name: 'mic' });
    for (const p of room.remoteParticipants.values()) seeAgent(p);
  }

  /** Says once that the bot was heard: its sound arrived here and was not silence. A silent track plays too. */
  private async listen(track: RemoteTrack) {
    while (!this.closed && this.tracks.has(track)) {
      if (loud(await track.getRTCStatsReport().catch(() => undefined))) { this.ev.onHeard?.(); return; }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  private readState(attrs: Record<string, string>) {
    const s = attrs['lk.agent.state'];
    if (!s) return;
    this.ev.onState({ listening: s === 'listening', thinking: s === 'thinking', speaking: s === 'speaking' });
  }

  /** How loud the bot is right now (0–1), for the orb. */
  level(): number { return this.agent?.audioLevel ?? 0; }

  async setMuted(m: boolean) {
    const pub = [...(this.room?.localParticipant.audioTrackPublications.values() ?? [])][0];
    if (!pub) return;
    if (m) await pub.mute(); else await pub.unmute();
  }

  /** A [work_landed] note for the worker to tell the caller. */
  sendNote(text: string) {
    void this.room?.localParticipant.sendText(text, { topic: 'bothq.note' }).catch((e) => console.warn('[voice] note not sent', e));
  }

  close(reason = '') {
    if (this.closed) return;
    this.closed = true;
    for (const el of this.audioEls) { el.pause(); el.remove(); }
    this.audioEls = [];
    const room = this.room;
    this.room = null;
    void room?.disconnect(false).catch(() => {}); // the mic is the call's, and a backup voice may still need it
    if (reason) this.ev.onClosed(reason);
  }
}
