import type { SignalDoc, SignalKind, WebRtcRole, WebRtcStatus } from './types';

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

export function enhanceOpusSdp(sdp: string): string {
  if (!sdp || typeof sdp !== 'string') {
    return sdp;
  }
  const lines = sdp.split(/\r?\n/);
  let opusPayload: string | null = null;
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
    if (match) {
      opusPayload = match[1];
      break;
    }
  }
  if (!opusPayload) {
    return sdp;
  }

  const desiredParams: Record<string, string> = {
    stereo: '1',
    'sprop-stereo': '1',
    maxaveragebitrate: '128000',
    cbr: '0',
    useinbandfec: '1',
  };

  let fmtpUpdated = false;
  const updated = lines.map((line) => {
    const prefix = `a=fmtp:${opusPayload} `;
    if (!line.startsWith(prefix)) {
      return line;
    }
    fmtpUpdated = true;
    const rawParams = line
      .slice(prefix.length)
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);

    const paramMap = new Map<string, string>();
    for (const part of rawParams) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        paramMap.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
      }
    }
    for (const [k, v] of Object.entries(desiredParams)) {
      paramMap.set(k, v);
    }
    const serialized = Array.from(paramMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(';');
    return `${prefix}${serialized}`;
  });

  if (!fmtpUpdated) {
    const rtpmapIndex = updated.findIndex((line) =>
      line.startsWith(`a=rtpmap:${opusPayload} `),
    );
    if (rtpmapIndex >= 0) {
      const serialized = Object.entries(desiredParams)
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
      updated.splice(rtpmapIndex + 1, 0, `a=fmtp:${opusPayload} ${serialized}`);
    }
  }

  return updated.join('\r\n');
}

function createWarmReverbImpulse(ctx: AudioContext, decaySec = 1.4): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(sampleRate * decaySec));
  const buffer = ctx.createBuffer(2, length, sampleRate);
  const preDelaySamples = Math.floor(sampleRate * 0.02);

  let seed = 0x5f3759df;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 * 2 - 1;
  };

  for (let ch = 0; ch < 2; ch += 1) {
    const data = buffer.getChannelData(ch);
    let lp = 0;
    for (let i = preDelaySamples; i < length; i += 1) {
      const norm = (i - preDelaySamples) / Math.max(1, length - preDelaySamples);
      const env = Math.pow(1 - norm, 2.4);
      lp = lp * 0.52 + rand() * 0.48;
      data[i] = lp * env * 0.65;
    }
  }
  return buffer;
}

interface PeerEntry {
  pc: RTCPeerConnection;
  sessionId: string;
  pendingIce: RTCIceCandidateInit[];
}

export interface WebRtcGuestCallbacks {
  onSignalOut: (signal: { toUid: string; sessionId: string; kind: SignalKind; payload: string }) => void;
  onStatusChange: (status: WebRtcStatus) => void;
}

export class WebRtcGuestManager {
  private callbacks: WebRtcGuestCallbacks;
  private role: WebRtcRole = 'idle';
  private sessionId = '';
  private singerUid = '';
  private remoteVolume = 0.9;
  private autoplayBlocked = false;
  private micMuted = false;
  private micGainValue = 1.0;
  private reverbMixValue = 0.25;
  private lastError: string | undefined;

  // Listener resources
  private listenerPc: RTCPeerConnection | null = null;
  private listenerPendingIce: RTCIceCandidateInit[] = [];
  private audioEl: HTMLAudioElement | null = null;
  private joinRetryTimer: number | null = null;

  // Broadcaster resources
  private peers = new Map<string, PeerEntry>();
  private micStream: MediaStream | null = null;
  private broadcastStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private micGainNode: GainNode | null = null;
  private reverbWetNode: GainNode | null = null;

  constructor(callbacks: WebRtcGuestCallbacks) {
    this.callbacks = callbacks;
  }

  getStatus(): WebRtcStatus {
    let state: WebRtcStatus['state'] = 'idle';
    let peerCount = 0;

    if (this.role === 'listener') {
      const connState = this.listenerPc?.connectionState;
      if (connState === 'connected') {
        state = 'connected';
        peerCount = 1;
      } else if (connState === 'failed' || connState === 'disconnected' || connState === 'closed') {
        state = 'disconnected';
      } else {
        state = 'connecting';
      }
    } else if (this.role === 'broadcaster') {
      for (const entry of this.peers.values()) {
        if (entry.pc.connectionState === 'connected' || entry.pc.iceConnectionState === 'connected') {
          peerCount += 1;
        }
      }
      state = 'connected';
    } else if (this.lastError) {
      state = 'error';
    }

    return {
      role: this.role,
      state,
      peerCount,
      singerUid: this.singerUid,
      autoplayBlocked: this.autoplayBlocked,
      micMuted: this.micMuted,
      micActive: this.role === 'broadcaster' && Boolean(this.micStream),
      error: this.lastError,
    };
  }

  private emitStatus(): void {
    this.callbacks.onStatusChange(this.getStatus());
  }

  startListener(params: { sessionId: string; singerUid: string; volume?: number }): void {
    this.stop();
    this.role = 'listener';
    this.sessionId = params.sessionId;
    this.singerUid = params.singerUid;
    this.lastError = undefined;
    this.autoplayBlocked = false;
    if (typeof params.volume === 'number') {
      this.remoteVolume = Math.min(1, Math.max(0, params.volume));
    }

    const sendJoin = () => {
      if (this.role !== 'listener' || !this.singerUid) {
        return;
      }
      this.callbacks.onSignalOut({
        toUid: this.singerUid,
        sessionId: this.sessionId,
        kind: 'join-request',
        payload: JSON.stringify({ role: 'listener', clientType: 'web' }),
      });
    };

    sendJoin();
    let retries = 0;
    this.joinRetryTimer = window.setInterval(() => {
      if (this.role !== 'listener' || this.listenerPc?.connectionState === 'connected' || retries >= 3) {
        if (this.joinRetryTimer !== null) {
          window.clearInterval(this.joinRetryTimer);
          this.joinRetryTimer = null;
        }
        return;
      }
      retries += 1;
      sendJoin();
    }, 3500);

    this.emitStatus();
  }

  async startBroadcaster(params: {
    sessionId: string;
    micGain?: number;
    reverbMix?: number;
  }): Promise<{ ok: boolean; error?: string }> {
    this.stop();
    this.lastError = undefined;

    if (!navigator.mediaDevices?.getUserMedia) {
      this.lastError = '目前瀏覽器不支援麥克風錄音功能。';
      this.emitStatus();
      return { ok: false, error: this.lastError };
    }

    try {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: false,
        },
        video: false,
      });

      this.micStream = micStream;
      this.micMuted = false;
      this.micGainValue = params.micGain ?? 1.0;
      this.reverbMixValue = params.reverbMix ?? 0.25;

      const audioCtx = new AudioContext();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      const source = audioCtx.createMediaStreamSource(micStream);
      const micGain = audioCtx.createGain();
      micGain.gain.value = this.micGainValue;

      const convolver = audioCtx.createConvolver();
      convolver.buffer = createWarmReverbImpulse(audioCtx);
      const reverbWet = audioCtx.createGain();
      reverbWet.gain.value = this.reverbMixValue;

      const dest = audioCtx.createMediaStreamDestination();
      source.connect(micGain);
      micGain.connect(dest);
      micGain.connect(convolver);
      convolver.connect(reverbWet);
      reverbWet.connect(dest);

      this.audioCtx = audioCtx;
      this.micGainNode = micGain;
      this.reverbWetNode = reverbWet;
      this.broadcastStream = dest.stream;

      this.role = 'broadcaster';
      this.sessionId = params.sessionId;
      this.singerUid = '';
      this.emitStatus();
      return { ok: true };
    } catch (error: unknown) {
      const name =
        typeof error === 'object' && error !== null && 'name' in error
          ? String((error as { name?: unknown }).name ?? '')
          : '';
      this.lastError =
        name === 'NotAllowedError'
          ? '尚未允許麥克風權限，請在瀏覽器網址列允許麥克風後再試。'
          : '無法啟用麥克風，請確認音訊輸入裝置已連接。';
      this.stop();
      this.emitStatus();
      return { ok: false, error: this.lastError };
    }
  }

  updateMicControls(params: { micMuted?: boolean; micGain?: number; reverbMix?: number }): void {
    if (typeof params.micMuted === 'boolean') {
      this.micMuted = params.micMuted;
      if (this.micStream) {
        for (const track of this.micStream.getAudioTracks()) {
          track.enabled = !this.micMuted;
        }
      }
    }
    if (typeof params.micGain === 'number') {
      this.micGainValue = Math.min(2, Math.max(0, params.micGain));
    }
    if (typeof params.reverbMix === 'number') {
      this.reverbMixValue = Math.min(0.8, Math.max(0, params.reverbMix));
    }
    if (this.audioCtx && this.micGainNode) {
      const targetGain = this.micMuted ? 0 : this.micGainValue;
      this.micGainNode.gain.setTargetAtTime(targetGain, this.audioCtx.currentTime, 0.02);
    }
    if (this.audioCtx && this.reverbWetNode) {
      this.reverbWetNode.gain.setTargetAtTime(this.reverbMixValue, this.audioCtx.currentTime, 0.02);
    }
    this.emitStatus();
  }

  setRemoteVolume(volume: number): void {
    this.remoteVolume = Math.min(1, Math.max(0, volume));
    if (this.audioEl) {
      this.audioEl.volume = this.remoteVolume;
    }
  }

  async unlockAudio(): Promise<boolean> {
    if (!this.audioEl) {
      this.autoplayBlocked = false;
      this.emitStatus();
      return true;
    }
    try {
      this.audioEl.volume = this.remoteVolume;
      await this.audioEl.play();
      this.autoplayBlocked = false;
      this.emitStatus();
      return true;
    } catch {
      this.autoplayBlocked = true;
      this.emitStatus();
      return false;
    }
  }

  async handleSignal(signal: SignalDoc): Promise<void> {
    if (this.role === 'broadcaster') {
      await this.handleBroadcasterSignal(signal);
    } else if (this.role === 'listener') {
      await this.handleListenerSignal(signal);
    }
  }

  private async handleBroadcasterSignal(signal: SignalDoc): Promise<void> {
    if (!this.broadcastStream) {
      return;
    }
    const peerUid = signal.fromUid;

    if (signal.kind === 'join-request') {
      const existing = this.peers.get(peerUid);
      if (existing) {
        try {
          existing.pc.close();
        } catch {
          // Ignore close error
        }
        this.peers.delete(peerUid);
      }

      const pc = new RTCPeerConnection(RTC_CONFIG);
      const peerSessionId = signal.sessionId || this.sessionId;
      const entry: PeerEntry = { pc, sessionId: peerSessionId, pendingIce: [] };
      this.peers.set(peerUid, entry);

      for (const track of this.broadcastStream.getAudioTracks()) {
        pc.addTrack(track, this.broadcastStream);
      }

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          this.callbacks.onSignalOut({
            toUid: peerUid,
            sessionId: peerSessionId,
            kind: 'ice',
            payload: JSON.stringify(event.candidate.toJSON()),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          if (this.peers.get(peerUid)?.pc === pc) {
            this.peers.delete(peerUid);
          }
        }
        this.emitStatus();
      };

      const offer = await pc.createOffer({ offerToReceiveAudio: false });
      const enhancedSdp = enhanceOpusSdp(offer.sdp ?? '');
      await pc.setLocalDescription({ type: 'offer', sdp: enhancedSdp });

      this.callbacks.onSignalOut({
        toUid: peerUid,
        sessionId: peerSessionId,
        kind: 'offer',
        payload: JSON.stringify({ type: 'offer', sdp: enhancedSdp }),
      });
      this.emitStatus();
      return;
    }

    const entry = this.peers.get(peerUid);
    if (!entry) {
      return;
    }

    if (signal.kind === 'answer') {
      const parsed = this.parseSessionDescription(signal.payload, 'answer');
      if (!parsed) {
        return;
      }
      await entry.pc.setRemoteDescription(parsed);
      while (entry.pendingIce.length > 0) {
        const candidate = entry.pendingIce.shift();
        if (candidate) {
          try {
            await entry.pc.addIceCandidate(candidate);
          } catch {
            // Ignore stale candidate
          }
        }
      }
      this.emitStatus();
      return;
    }

    if (signal.kind === 'ice') {
      const candidate = this.parseIceCandidate(signal.payload);
      if (!candidate) {
        return;
      }
      if (entry.pc.remoteDescription) {
        try {
          await entry.pc.addIceCandidate(candidate);
        } catch {
          // Ignore invalid candidate
        }
      } else {
        entry.pendingIce.push(candidate);
      }
    }
  }

  private async handleListenerSignal(signal: SignalDoc): Promise<void> {
    if (signal.fromUid !== this.singerUid) {
      return;
    }

    if (signal.kind === 'offer') {
      if (this.listenerPc) {
        try {
          this.listenerPc.close();
        } catch {
          // Ignore
        }
        this.listenerPc = null;
      }
      this.listenerPendingIce = [];
      const activeSessionId = signal.sessionId || this.sessionId;
      this.sessionId = activeSessionId;

      const pc = new RTCPeerConnection(RTC_CONFIG);
      this.listenerPc = pc;

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          this.callbacks.onSignalOut({
            toUid: this.singerUid,
            sessionId: activeSessionId,
            kind: 'ice',
            payload: JSON.stringify(event.candidate.toJSON()),
          });
        }
      };

      pc.ontrack = (event) => {
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        this.attachRemoteStream(stream);
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected' && this.joinRetryTimer !== null) {
          window.clearInterval(this.joinRetryTimer);
          this.joinRetryTimer = null;
        }
        this.emitStatus();
      };

      const parsedOffer = this.parseSessionDescription(signal.payload, 'offer');
      if (!parsedOffer) {
        return;
      }
      await pc.setRemoteDescription(parsedOffer);
      while (this.listenerPendingIce.length > 0) {
        const candidate = this.listenerPendingIce.shift();
        if (candidate) {
          try {
            await pc.addIceCandidate(candidate);
          } catch {
            // Ignore stale candidate
          }
        }
      }

      const answer = await pc.createAnswer();
      const enhancedSdp = enhanceOpusSdp(answer.sdp ?? '');
      await pc.setLocalDescription({ type: 'answer', sdp: enhancedSdp });

      this.callbacks.onSignalOut({
        toUid: this.singerUid,
        sessionId: activeSessionId,
        kind: 'answer',
        payload: JSON.stringify({ type: 'answer', sdp: enhancedSdp }),
      });
      this.emitStatus();
      return;
    }

    if (signal.kind === 'ice') {
      const candidate = this.parseIceCandidate(signal.payload);
      if (!candidate) {
        return;
      }
      if (this.listenerPc?.remoteDescription) {
        try {
          await this.listenerPc.addIceCandidate(candidate);
        } catch {
          // Ignore
        }
      } else {
        this.listenerPendingIce.push(candidate);
      }
    }
  }

  private attachRemoteStream(stream: MediaStream): void {
    if (!this.audioEl) {
      const audio = document.createElement('audio');
      audio.autoplay = true;
      audio.setAttribute('playsinline', 'true');
      audio.style.display = 'none';
      document.body.appendChild(audio);
      this.audioEl = audio;
    }
    this.audioEl.srcObject = stream;
    this.audioEl.volume = this.remoteVolume;
    this.audioEl
      .play()
      .then(() => {
        this.autoplayBlocked = false;
        this.emitStatus();
      })
      .catch(() => {
        this.autoplayBlocked = true;
        this.emitStatus();
      });
  }

  private parseSessionDescription(
    payload: string,
    fallbackType: RTCSdpType,
  ): RTCSessionDescriptionInit | null {
    try {
      const raw = JSON.parse(payload) as Record<string, unknown>;
      const nested =
        raw.description && typeof raw.description === 'object'
          ? (raw.description as Record<string, unknown>)
          : raw;
      if (typeof nested.sdp === 'string' && nested.sdp.length > 0) {
        return {
          type: (nested.type as RTCSdpType) || fallbackType,
          sdp: nested.sdp,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private parseIceCandidate(payload: string): RTCIceCandidateInit | null {
    try {
      const raw = JSON.parse(payload) as Record<string, unknown>;
      const nested =
        raw.candidate && typeof raw.candidate === 'object'
          ? (raw.candidate as Record<string, unknown>)
          : raw;
      if (typeof nested.candidate === 'string') {
        return nested as unknown as RTCIceCandidateInit;
      }
      return null;
    } catch {
      return null;
    }
  }

  stop(): void {
    if (this.joinRetryTimer !== null) {
      window.clearInterval(this.joinRetryTimer);
      this.joinRetryTimer = null;
    }
    if (this.listenerPc) {
      try {
        this.listenerPc.close();
      } catch {
        // Ignore
      }
      this.listenerPc = null;
    }
    this.listenerPendingIce = [];

    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.srcObject = null;
        this.audioEl.remove();
      } catch {
        // Ignore
      }
      this.audioEl = null;
    }

    for (const entry of this.peers.values()) {
      try {
        entry.pc.close();
      } catch {
        // Ignore
      }
    }
    this.peers.clear();

    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    this.broadcastStream = null;
    this.micGainNode = null;
    this.reverbWetNode = null;
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }

    this.role = 'idle';
    this.sessionId = '';
    this.singerUid = '';
    this.autoplayBlocked = false;
    this.micMuted = false;
    this.emitStatus();
  }
}
