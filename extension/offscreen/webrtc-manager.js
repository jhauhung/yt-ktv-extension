/**
 * WebRTC P2P multi-listener audio manager for YouTube KTV Offscreen Document.
 * Supports Broadcaster (1-to-N listeners) and Listener (1-to-1 singer) modes.
 */

export const DEFAULT_ICE_SERVERS = Object.freeze([
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]);

const OPUS_TARGET_PARAMS = Object.freeze([
  ['stereo', '1'],
  ['sprop-stereo', '1'],
  ['maxaveragebitrate', '128000'],
  ['cbr', '0'],
  ['useinbandfec', '1'],
]);

const DISCONNECT_GRACE_MS = 5000;
const JOIN_RETRY_INTERVAL_MS = 2500;
const MAX_JOIN_RETRIES = 3;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function readFiniteNumber(raw, fallback) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

/**
 * Enhance Opus a=fmtp line(s) in an SDP string for stereo high-bitrate music/KTV.
 * Preserves existing line endings and unrelated SDP lines without corrupting SDP.
 *
 * @param {string} sdp
 * @returns {string}
 */
export function enhanceOpusSdp(sdp) {
  if (typeof sdp !== 'string' || sdp.length === 0) {
    return sdp;
  }

  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);

  /** @type {string[]} */
  const opusPayloadTypes = [];
  const rtpmapRegex = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/2)?\b/i;

  for (const line of lines) {
    const match = rtpmapRegex.exec(line);
    if (match && !opusPayloadTypes.includes(match[1])) {
      opusPayloadTypes.push(match[1]);
    }
  }

  if (opusPayloadTypes.length === 0) {
    return sdp;
  }

  const targetParamString = OPUS_TARGET_PARAMS.map(([k, v]) => `${k}=${v}`).join(';');
  const updatedPayloadTypes = new Set();

  const updatedLines = lines.map((line) => {
    for (const pt of opusPayloadTypes) {
      const prefix = `a=fmtp:${pt} `;
      if (line.startsWith(prefix)) {
        updatedPayloadTypes.add(pt);
        const existingRaw = line.slice(prefix.length).trim();
        const paramMap = new Map();

        if (existingRaw.length > 0) {
          for (const token of existingRaw.split(';')) {
            const trimmed = token.trim();
            if (!trimmed) {
              continue;
            }
            const eqIndex = trimmed.indexOf('=');
            if (eqIndex === -1) {
              paramMap.set(trimmed, null);
            } else {
              const key = trimmed.slice(0, eqIndex).trim();
              const val = trimmed.slice(eqIndex + 1).trim();
              if (key) {
                paramMap.set(key, val);
              }
            }
          }
        }

        for (const [key, val] of OPUS_TARGET_PARAMS) {
          paramMap.set(key, val);
        }

        const serialized = Array.from(paramMap.entries())
          .map(([k, v]) => (v === null ? k : `${k}=${v}`))
          .join(';');
        return `${prefix}${serialized}`;
      }
    }
    return line;
  });

  // If any Opus payload type had no a=fmtp line, insert one immediately after its a=rtpmap line
  const missingPayloadTypes = opusPayloadTypes.filter(
    (pt) => !updatedPayloadTypes.has(pt)
  );
  if (missingPayloadTypes.length === 0) {
    return updatedLines.join(lineEnding);
  }

  const finalLines = [];
  for (const line of updatedLines) {
    finalLines.push(line);
    const match = rtpmapRegex.exec(line);
    if (match && missingPayloadTypes.includes(match[1])) {
      finalLines.push(`a=fmtp:${match[1]} ${targetParamString}`);
    }
  }

  return finalLines.join(lineEnding);
}

function maybeParseJsonObject(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      } catch {
        // Fall through to raw string handling
      }
    }
  }
  return value;
}

function normalizeDescription(rawPayload, fallbackType) {
  const payload = maybeParseJsonObject(rawPayload);
  if (!payload) {
    return null;
  }
  if (typeof payload === 'string') {
    return { type: fallbackType, sdp: payload };
  }
  if (typeof payload === 'object') {
    if (typeof payload.sdp === 'string') {
      return {
        type: typeof payload.type === 'string' ? payload.type : fallbackType,
        sdp: payload.sdp,
      };
    }
    if (payload.sdp && typeof payload.sdp === 'object' && typeof payload.sdp.sdp === 'string') {
      return {
        type: typeof payload.sdp.type === 'string' ? payload.sdp.type : fallbackType,
        sdp: payload.sdp.sdp,
      };
    }
    if (
      payload.description &&
      typeof payload.description === 'object' &&
      typeof payload.description.sdp === 'string'
    ) {
      return {
        type:
          typeof payload.description.type === 'string'
            ? payload.description.type
            : fallbackType,
        sdp: payload.description.sdp,
      };
    }
  }
  return null;
}

function normalizeIceCandidate(rawPayload) {
  const payload = maybeParseJsonObject(rawPayload);
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const source =
    payload.candidate && typeof payload.candidate === 'object'
      ? payload.candidate
      : payload;
  if (typeof source.candidate !== 'string') {
    return null;
  }
  const normalized = { candidate: source.candidate };
  if (typeof source.sdpMid === 'string' || source.sdpMid === null) {
    normalized.sdpMid = source.sdpMid;
  }
  if (typeof source.sdpMLineIndex === 'number' || source.sdpMLineIndex === null) {
    normalized.sdpMLineIndex = source.sdpMLineIndex;
  }
  if (typeof source.usernameFragment === 'string') {
    normalized.usernameFragment = source.usernameFragment;
  }
  return normalized;
}

function serializeIceCandidate(candidate) {
  if (!candidate) {
    return null;
  }
  if (typeof candidate.toJSON === 'function') {
    const json = candidate.toJSON();
    return {
      candidate: json.candidate ?? '',
      sdpMid: json.sdpMid ?? null,
      sdpMLineIndex: json.sdpMLineIndex ?? null,
    };
  }
  return {
    candidate: candidate.candidate ?? '',
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
  };
}

export class KtvWebRtcManager {
  /**
   * @param {object} [options]
   * @param {(signalOut: { roomId: string|null, toUid: string, sessionId: string|null, kind: string, payload: object }) => (void|Promise<void>)} [options.onSignalOut]
   * @param {(status: object) => (void|Promise<void>)} [options.onStatusChange]
   * @param {RTCIceServer[]} [options.iceServers]
   */
  constructor({ onSignalOut, onStatusChange, iceServers } = {}) {
    this._onSignalOut = typeof onSignalOut === 'function' ? onSignalOut : () => {};
    this._onStatusChange =
      typeof onStatusChange === 'function' ? onStatusChange : () => {};
    this._iceServers =
      Array.isArray(iceServers) && iceServers.length > 0
        ? iceServers
        : DEFAULT_ICE_SERVERS;

    this._role = 'idle';
    this._state = 'idle';
    this._roomId = null;
    this._sessionId = null;
    this._singerUid = null;
    this._error = null;

    /** @type {MediaStream|null} */
    this._outboundStream = null;
    /** @type {Map<string, { pc: RTCPeerConnection, remoteDescSet: boolean, pendingIce: object[], connected: boolean, disconnectTimer: ReturnType<typeof setTimeout>|null }>} */
    this._peers = new Map();
    /** @type {Map<string, object[]>} */
    this._preOfferIce = new Map();

    this._remoteVolume = 1.0;
    /** @type {HTMLAudioElement|null} */
    this._remoteAudioEl = null;

    /** @type {ReturnType<typeof setTimeout>|null} */
    this._joinRetryTimer = null;
    this._joinRetryCount = 0;
  }

  /**
   * @returns {boolean}
   */
  isActive() {
    return this._role !== 'idle';
  }

  /**
   * @returns {{ role: 'idle'|'broadcaster'|'listener', state: string, roomId: string|null, sessionId: string|null, peerCount: number, singerUid: string|null, error: string|null }}
   */
  getStatus() {
    let connectedCount = 0;
    for (const entry of this._peers.values()) {
      if (entry.connected) {
        connectedCount += 1;
      }
    }

    return {
      role: this._role,
      state: this._state,
      roomId: this._roomId,
      sessionId: this._sessionId,
      peerCount: connectedCount,
      singerUid: this._singerUid,
      error: this._error,
    };
  }

  /**
   * Start broadcaster mode with a mixed MediaStream.
   *
   * @param {{ roomId: string, sessionId: string, stream: MediaStream }} params
   */
  async startBroadcast({ roomId, sessionId, stream }) {
    if (!stream || typeof stream.getAudioTracks !== 'function') {
      throw new Error('Broadcaster requires a valid MediaStream.');
    }

    this._cleanupInternal({ emitIdle: false });

    this._role = 'broadcaster';
    this._state = 'broadcasting';
    this._roomId = typeof roomId === 'string' && roomId ? roomId : null;
    this._sessionId = typeof sessionId === 'string' && sessionId ? sessionId : null;
    this._singerUid = null;
    this._error = null;
    this._outboundStream = stream;

    this._emitStatus();
    return this.getStatus();
  }

  /**
   * Replace outbound audio track across all connected listener peers.
   *
   * @param {MediaStream} stream
   */
  async replaceOutboundStream(stream) {
    if (this._role !== 'broadcaster' || !stream) {
      return;
    }
    this._outboundStream = stream;
    const nextAudioTrack = stream.getAudioTracks()[0] || null;
    if (!nextAudioTrack) {
      return;
    }

    for (const entry of this._peers.values()) {
      const senders = entry.pc.getSenders();
      const audioSender = senders.find(
        (sender) => sender.track && sender.track.kind === 'audio'
      );
      if (audioSender) {
        try {
          await audioSender.replaceTrack(nextAudioTrack);
        } catch {
          // Ignore sender replacement error on closing peer
        }
      }
    }
  }

  /**
   * Start listener mode and request a WebRTC offer from the active singer.
   *
   * @param {{ roomId: string, sessionId: string, singerUid: string, remoteVolume?: number }} params
   */
  async startListener({ roomId, sessionId, singerUid, remoteVolume = 1.0 }) {
    if (typeof singerUid !== 'string' || singerUid.trim() === '') {
      throw new Error('Listener requires a valid singerUid.');
    }

    this._cleanupInternal({ emitIdle: false });

    this._role = 'listener';
    this._state = 'connecting';
    this._roomId = typeof roomId === 'string' && roomId ? roomId : null;
    this._sessionId = typeof sessionId === 'string' && sessionId ? sessionId : null;
    this._singerUid = singerUid;
    this._error = null;
    this._remoteVolume = clamp(readFiniteNumber(remoteVolume, 1.0), 0, 1);
    this._joinRetryCount = 0;

    this._emitStatus();
    this._sendJoinRequest();
    this._scheduleJoinRetry();

    return this.getStatus();
  }

  /**
   * Adjust remote singer playback volume (0..1).
   *
   * @param {number} volume
   * @returns {number}
   */
  setRemoteVolume(volume) {
    const clamped = clamp(readFiniteNumber(volume, this._remoteVolume), 0, 1);
    this._remoteVolume = clamped;
    if (this._remoteAudioEl) {
      try {
        this._remoteAudioEl.volume = clamped;
      } catch {
        // Ignore
      }
    }
    return clamped;
  }

  /**
   * Process an incoming signaling message from Firestore (relayed via Side Panel).
   *
   * @param {object} signal
   */
  async handleSignal(signal) {
    if (!signal || typeof signal !== 'object') {
      return { ok: false, ignored: true };
    }
    if (this._role === 'idle') {
      return { ok: false, ignored: true };
    }

    const fromUid = typeof signal.fromUid === 'string' ? signal.fromUid : '';
    const kind = typeof signal.kind === 'string' ? signal.kind : '';
    const incomingSessionId =
      typeof signal.sessionId === 'string' ? signal.sessionId : '';

    if (!fromUid || !kind) {
      return { ok: false, ignored: true };
    }

    if (this._sessionId && incomingSessionId && incomingSessionId !== this._sessionId) {
      return { ok: false, ignored: true };
    }

    if (this._role === 'broadcaster') {
      if (kind === 'join-request') {
        await this._handleBroadcasterJoinRequest(fromUid);
        return { ok: true };
      }
      if (kind === 'answer') {
        await this._handleBroadcasterAnswer(fromUid, signal.payload);
        return { ok: true };
      }
      if (kind === 'ice') {
        await this._handleIncomingIce(fromUid, signal.payload);
        return { ok: true };
      }
      return { ok: false, ignored: true };
    }

    if (this._role === 'listener') {
      if (this._singerUid && fromUid !== this._singerUid) {
        return { ok: false, ignored: true };
      }
      if (kind === 'offer') {
        await this._handleListenerOffer(fromUid, signal.payload);
        return { ok: true };
      }
      if (kind === 'ice') {
        await this._handleIncomingIce(fromUid, signal.payload);
        return { ok: true };
      }
      return { ok: false, ignored: true };
    }

    return { ok: false, ignored: true };
  }

  /**
   * Stop active broadcast or listener session and release all WebRTC resources.
   */
  stop() {
    const wasActive = this._role !== 'idle';
    this._cleanupInternal({ emitIdle: wasActive });
    return this.getStatus();
  }

  _sendJoinRequest() {
    if (this._role !== 'listener' || !this._singerUid) {
      return;
    }
    this._emitSignal({
      roomId: this._roomId,
      toUid: this._singerUid,
      sessionId: this._sessionId,
      kind: 'join-request',
      payload: { role: 'listener' },
    });
  }

  _scheduleJoinRetry() {
    this._clearJoinRetryTimer();
    if (this._role !== 'listener' || this._joinRetryCount >= MAX_JOIN_RETRIES) {
      return;
    }
    this._joinRetryTimer = setTimeout(() => {
      this._joinRetryTimer = null;
      if (
        this._role !== 'listener' ||
        !this._singerUid ||
        this._peers.has(this._singerUid)
      ) {
        return;
      }
      this._joinRetryCount += 1;
      this._sendJoinRequest();
      this._scheduleJoinRetry();
    }, JOIN_RETRY_INTERVAL_MS);
  }

  _clearJoinRetryTimer() {
    if (this._joinRetryTimer !== null) {
      clearTimeout(this._joinRetryTimer);
      this._joinRetryTimer = null;
    }
  }

  async _handleBroadcasterJoinRequest(listenerUid) {
    if (this._role !== 'broadcaster' || !this._outboundStream) {
      return;
    }

    // Replace existing peer connection if listener reconnected
    this._removePeer(listenerUid, { emit: false });

    const pc = new RTCPeerConnection({ iceServers: this._iceServers });
    const entry = {
      pc,
      remoteDescSet: false,
      pendingIce: [],
      connected: false,
      disconnectTimer: null,
    };

    const preQueuedIce = this._preOfferIce.get(listenerUid);
    if (preQueuedIce && preQueuedIce.length > 0) {
      entry.pendingIce.push(...preQueuedIce);
      this._preOfferIce.delete(listenerUid);
    }

    this._peers.set(listenerUid, entry);

    for (const track of this._outboundStream.getAudioTracks()) {
      pc.addTrack(track, this._outboundStream);
    }

    this._attachPeerListeners(listenerUid, entry);

    try {
      const offer = await pc.createOffer({
        offerToReceiveAudio: false,
        offerToReceiveVideo: false,
      });

      // Ensure broadcaster wasn't stopped or peer replaced while awaiting
      if (this._role !== 'broadcaster' || this._peers.get(listenerUid) !== entry) {
        return;
      }

      const enhancedOffer = {
        type: offer.type || 'offer',
        sdp: enhanceOpusSdp(offer.sdp),
      };

      await pc.setLocalDescription(enhancedOffer);

      if (this._role !== 'broadcaster' || this._peers.get(listenerUid) !== entry) {
        return;
      }

      this._emitSignal({
        roomId: this._roomId,
        toUid: listenerUid,
        sessionId: this._sessionId,
        kind: 'offer',
        payload: enhancedOffer,
      });
    } catch (err) {
      this._removePeer(listenerUid, { emit: true });
      this._error = err instanceof Error ? err.message : String(err);
      this._emitStatus();
    }
  }

  async _handleBroadcasterAnswer(listenerUid, payload) {
    const entry = this._peers.get(listenerUid);
    if (!entry || entry.pc.signalingState !== 'have-local-offer') {
      return;
    }

    const description = normalizeDescription(payload, 'answer');
    if (!description) {
      return;
    }

    try {
      await entry.pc.setRemoteDescription(description);
      if (this._peers.get(listenerUid) !== entry) {
        return;
      }
      entry.remoteDescSet = true;
      await this._flushPendingIce(entry);
    } catch {
      // Ignore stale or invalid answer
    }
  }

  async _handleListenerOffer(singerUid, payload) {
    if (this._role !== 'listener') {
      return;
    }

    const description = normalizeDescription(payload, 'offer');
    if (!description) {
      return;
    }

    this._clearJoinRetryTimer();
    this._removePeer(singerUid, { emit: false });
    this._teardownRemoteAudio();

    const pc = new RTCPeerConnection({ iceServers: this._iceServers });
    const entry = {
      pc,
      remoteDescSet: false,
      pendingIce: [],
      connected: false,
      disconnectTimer: null,
    };

    const preQueuedIce = this._preOfferIce.get(singerUid);
    if (preQueuedIce && preQueuedIce.length > 0) {
      entry.pendingIce.push(...preQueuedIce);
      this._preOfferIce.delete(singerUid);
    }

    this._peers.set(singerUid, entry);

    const audioEl = this._createRemoteAudioElement();
    this._remoteAudioEl = audioEl;

    pc.ontrack = async (event) => {
      if (this._role !== 'listener' || this._peers.get(singerUid) !== entry) {
        return;
      }
      const remoteStream =
        event.streams && event.streams[0]
          ? event.streams[0]
          : new MediaStream([event.track]);

      if (this._remoteAudioEl) {
        this._remoteAudioEl.srcObject = remoteStream;
        this._remoteAudioEl.volume = this._remoteVolume;
        try {
          await this._remoteAudioEl.play();
        } catch {
          // Offscreen document with AUDIO_PLAYBACK reason allows autoplay; ignore transient abort errors
        }
      }
    };

    this._attachPeerListeners(singerUid, entry);

    try {
      await pc.setRemoteDescription(description);
      if (this._role !== 'listener' || this._peers.get(singerUid) !== entry) {
        return;
      }
      entry.remoteDescSet = true;
      await this._flushPendingIce(entry);

      const answer = await pc.createAnswer();
      if (this._role !== 'listener' || this._peers.get(singerUid) !== entry) {
        return;
      }

      const enhancedAnswer = {
        type: answer.type || 'answer',
        sdp: enhanceOpusSdp(answer.sdp),
      };

      await pc.setLocalDescription(enhancedAnswer);
      if (this._role !== 'listener' || this._peers.get(singerUid) !== entry) {
        return;
      }

      this._emitSignal({
        roomId: this._roomId,
        toUid: singerUid,
        sessionId: this._sessionId,
        kind: 'answer',
        payload: enhancedAnswer,
      });
    } catch (err) {
      this._error = err instanceof Error ? err.message : String(err);
      this._state = 'error';
      this._emitStatus();
    }
  }

  async _handleIncomingIce(fromUid, payload) {
    const candidateInit = normalizeIceCandidate(payload);
    if (!candidateInit) {
      return;
    }

    const entry = this._peers.get(fromUid);
    if (!entry) {
      // Buffer ICE candidates that arrive slightly before offer/join-request
      const queue = this._preOfferIce.get(fromUid) || [];
      if (queue.length < 64) {
        queue.push(candidateInit);
        this._preOfferIce.set(fromUid, queue);
      }
      return;
    }

    if (!entry.remoteDescSet || !entry.pc.remoteDescription) {
      if (entry.pendingIce.length < 64) {
        entry.pendingIce.push(candidateInit);
      }
      return;
    }

    await this._addIceCandidateSafe(entry.pc, candidateInit);
  }

  async _flushPendingIce(entry) {
    if (!entry || entry.pendingIce.length === 0) {
      return;
    }
    const candidates = entry.pendingIce.splice(0, entry.pendingIce.length);
    for (const candidateInit of candidates) {
      await this._addIceCandidateSafe(entry.pc, candidateInit);
    }
  }

  async _addIceCandidateSafe(pc, candidateInit) {
    if (!pc || pc.signalingState === 'closed') {
      return;
    }
    try {
      await pc.addIceCandidate(candidateInit);
    } catch {
      // Ignore late or incompatible ICE candidates
    }
  }

  _attachPeerListeners(peerUid, entry) {
    const { pc } = entry;

    pc.onicecandidate = (event) => {
      if (this._peers.get(peerUid) !== entry || !event.candidate) {
        return;
      }
      const serialized = serializeIceCandidate(event.candidate);
      if (!serialized || !serialized.candidate) {
        return;
      }
      this._emitSignal({
        roomId: this._roomId,
        toUid: peerUid,
        sessionId: this._sessionId,
        kind: 'ice',
        payload: serialized,
      });
    };

    const handleStateChange = () => {
      if (this._peers.get(peerUid) !== entry) {
        return;
      }

      const connState = pc.connectionState;
      const iceState = pc.iceConnectionState;

      const isNowConnected =
        connState === 'connected' ||
        iceState === 'connected' ||
        iceState === 'completed';

      if (isNowConnected) {
        if (entry.disconnectTimer !== null) {
          clearTimeout(entry.disconnectTimer);
          entry.disconnectTimer = null;
        }
        const wasConnected = entry.connected;
        entry.connected = true;
        if (this._role === 'listener') {
          this._state = 'listening';
          this._error = null;
        } else if (this._role === 'broadcaster') {
          this._state = 'broadcasting';
        }
        if (!wasConnected) {
          this._emitStatus();
        }
        return;
      }

      if (
        connState === 'failed' ||
        connState === 'closed' ||
        iceState === 'failed' ||
        iceState === 'closed'
      ) {
        if (this._role === 'broadcaster') {
          this._removePeer(peerUid, { emit: true });
        } else if (this._role === 'listener') {
          entry.connected = false;
          this._state = 'error';
          this._error = '語音連線中斷';
          this._emitStatus();
        }
        return;
      }

      if (connState === 'disconnected' || iceState === 'disconnected') {
        if (entry.disconnectTimer === null) {
          entry.disconnectTimer = setTimeout(() => {
            entry.disconnectTimer = null;
            if (this._peers.get(peerUid) !== entry) {
              return;
            }
            const stillBad =
              pc.connectionState === 'disconnected' ||
              pc.connectionState === 'failed' ||
              pc.connectionState === 'closed' ||
              pc.iceConnectionState === 'disconnected' ||
              pc.iceConnectionState === 'failed';
            if (!stillBad) {
              return;
            }
            if (this._role === 'broadcaster') {
              this._removePeer(peerUid, { emit: true });
            } else if (this._role === 'listener') {
              entry.connected = false;
              this._state = 'reconnecting';
              this._emitStatus();
            }
          }, DISCONNECT_GRACE_MS);
        }
      }
    };

    pc.onconnectionstatechange = handleStateChange;
    pc.oniceconnectionstatechange = handleStateChange;
  }

  _removePeer(peerUid, { emit = true } = {}) {
    const entry = this._peers.get(peerUid);
    if (!entry) {
      return;
    }
    this._peers.delete(peerUid);

    if (entry.disconnectTimer !== null) {
      clearTimeout(entry.disconnectTimer);
      entry.disconnectTimer = null;
    }

    try {
      entry.pc.onicecandidate = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.oniceconnectionstatechange = null;
      entry.pc.ontrack = null;
      entry.pc.close();
    } catch {
      // Ignore already-closed RTCPeerConnection
    }

    if (emit) {
      this._emitStatus();
    }
  }

  _createRemoteAudioElement() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return null;
    }
    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.volume = this._remoteVolume;
    audioEl.style.display = 'none';
    if (document.body) {
      document.body.appendChild(audioEl);
    }
    return audioEl;
  }

  _teardownRemoteAudio() {
    if (!this._remoteAudioEl) {
      return;
    }
    const el = this._remoteAudioEl;
    this._remoteAudioEl = null;
    try {
      el.pause();
    } catch {
      // Ignore
    }
    try {
      el.srcObject = null;
    } catch {
      // Ignore
    }
    try {
      el.remove();
    } catch {
      // Ignore
    }
  }

  _cleanupInternal({ emitIdle }) {
    this._clearJoinRetryTimer();

    for (const peerUid of Array.from(this._peers.keys())) {
      this._removePeer(peerUid, { emit: false });
    }
    this._peers.clear();
    this._preOfferIce.clear();
    this._teardownRemoteAudio();

    this._outboundStream = null;
    this._role = 'idle';
    this._state = 'idle';
    this._roomId = null;
    this._sessionId = null;
    this._singerUid = null;
    this._error = null;
    this._joinRetryCount = 0;

    if (emitIdle) {
      this._emitStatus();
    }
  }

  _emitSignal(signalOut) {
    try {
      this._onSignalOut(signalOut);
    } catch {
      // Ignore callback errors
    }
  }

  _emitStatus() {
    try {
      this._onStatusChange(this.getStatus());
    } catch {
      // Ignore callback errors
    }
  }
}
