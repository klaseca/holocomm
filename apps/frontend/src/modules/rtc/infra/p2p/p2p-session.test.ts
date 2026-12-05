import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { DEFAULT_RTC_MEDIA_SETTINGS } from '../../application/media-settings.ts'
import type { RtcSignal } from '../../domain/rtc-signal.ts'
import { P2pSession } from './p2p-session.ts'

const connections: FakePeerConnection[] = []

class FakePeerConnection {
  connectionState: RTCPeerConnectionState = 'new'

  localDescription: RTCSessionDescription | null = null

  remoteDescription: RTCSessionDescription | null = null

  readonly addedCandidates: RTCIceCandidateInit[] = []

  readonly replacementTracks: Array<MediaStreamTrack | null> = []

  readonly senderParameters: RTCRtpSendParameters[] = []

  readonly offerOptions: Array<RTCOfferOptions | undefined> = []

  dataChannelCreated = false

  restartIce = vi.fn()

  readonly listeners = new Map<string, Array<(event: never) => void>>()

  readonly transceivers: Array<Pick<RTCRtpTransceiver, 'direction' | 'sender'>> = []

  constructor() {
    connections.push(this)
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const listeners = this.listeners.get(type) ?? []

    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  addTransceiver(): Pick<RTCRtpTransceiver, 'direction' | 'sender'> {
    const senderIndex = this.transceivers.length

    const initialParameters = { encodings: [{}] } as RTCRtpSendParameters

    this.senderParameters[senderIndex] = initialParameters

    const transceiver = {
      direction: 'sendrecv' as RTCRtpTransceiverDirection,
      sender: {
        getParameters: () => this.senderParameters[senderIndex] ?? initialParameters,
        replaceTrack: async (track: MediaStreamTrack | null) => {
          this.replacementTracks.push(track)
        },
        setParameters: async (parameters: RTCRtpSendParameters) => {
          this.senderParameters[senderIndex] = parameters
        },
      } as RTCRtpSender,
    }

    this.transceivers.push(transceiver)

    return transceiver
  }

  createDataChannel(): Pick<RTCDataChannel, 'close'> {
    this.dataChannelCreated = true

    return { close() {} }
  }

  async createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    this.offerOptions.push(options)

    return { type: 'offer', sdp: 'offer-sdp' }
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'answer-sdp' }
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description as RTCSessionDescription
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description as RTCSessionDescription

    if (description.type === 'offer' && this.transceivers.length === 0) {
      this.addTransceiver()
      this.addTransceiver()
      this.addTransceiver()
    }
  }

  getTransceivers(): RTCRtpTransceiver[] {
    return this.transceivers as RTCRtpTransceiver[]
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(candidate)
  }

  close(): void {}

  emitConnectionState(state: RTCPeerConnectionState): void {
    this.connectionState = state
    for (const listener of this.listeners.get('connectionstatechange') ?? []) {
      listener(new Event('connectionstatechange') as never)
    }
  }

  emitTrack(track: MediaStreamTrack, transceiverIndex: number): void {
    const event = {
      streams: [],
      track,
      transceiver: this.transceivers[transceiverIndex],
    }

    for (const listener of this.listeners.get('track') ?? []) {
      listener(event as never)
    }
  }
}

beforeEach(() => {
  connections.length = 0
  vi.stubGlobal('RTCPeerConnection', FakePeerConnection)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('p2pSession', () => {
  test('creates a data channel and sends an offer for a joining peer', async () => {
    const sent: Array<{ peerId: string, payload: RtcSignal }> = []

    const session = new P2pSession({
      send(peerId, payload) {
        sent.push({ peerId, payload })

        return true
      },
    }, {})

    await session.joinPeer('bob')

    expect(connections[0]?.dataChannelCreated).toBe(true)
    expect(sent).toEqual([{ peerId: 'bob', payload: { kind: 'offer', sdp: 'offer-sdp' } }])
  })

  test('queues an early ICE candidate and replies to an offer with an answer', async () => {
    const sent: RtcSignal[] = []

    const session = new P2pSession({
      send(_peerId, payload) {
        sent.push(payload)

        return true
      },
    }, {})

    await session.handleSignal('alice', {
      kind: 'ice-candidate',
      candidate: 'candidate-1',
      sdpMid: '0',
      sdpMLineIndex: 0,
    })
    await session.handleSignal('alice', {
      kind: 'ice-candidate',
      candidate: 'candidate-1',
      sdpMid: '0',
      sdpMLineIndex: 0,
    })
    expect(connections[0]?.addedCandidates).toEqual([])

    await session.handleSignal('alice', { kind: 'offer', sdp: 'offer-sdp' })

    expect(connections[0]?.addedCandidates).toEqual([{
      candidate: 'candidate-1',
      sdpMid: '0',
      sdpMLineIndex: 0,
      usernameFragment: undefined,
    }])
    expect(sent).toEqual([{ kind: 'answer', sdp: 'answer-sdp' }])
  })

  test('answers on the offered transceivers and publishes the local microphone', async () => {
    const track = createMediaTrack('audio')

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn().mockResolvedValue({
          getAudioTracks: () => [track],
          getTracks: () => [track],
        }),
      },
    })

    const session = new P2pSession({ send: () => true }, {})

    await session.enableMicrophone()
    await session.handleSignal('alice', { kind: 'offer', sdp: 'offer-sdp' })

    expect(connections[0]?.transceivers).toHaveLength(3)
    expect(connections[0]?.transceivers.map(transceiver => transceiver.direction)).toEqual([
      'sendrecv',
      'sendrecv',
      'sendrecv',
    ])
    expect(connections[0]?.replacementTracks).toEqual([track, null, null])
  })

  test('publishes and mutes a microphone track without renegotiating', async () => {
    const track = {
      enabled: true,
      kind: 'audio',
      readyState: 'live',
      stop: vi.fn(),
    } as unknown as MediaStreamTrack

    const stream = {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream

    const getUserMedia = vi.fn().mockResolvedValue(stream)

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia,
      },
    })

    const session = new P2pSession({ send: () => true }, {})

    const states: string[] = []

    const localStreams: Array<MediaStream | undefined> = []

    session.subscribeMicrophone(state => states.push(state))
    session.subscribeLocalAudio(localStream => localStreams.push(localStream))
    await session.joinPeer('bob')

    await session.enableMicrophone()
    await session.disableMicrophone()

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        autoGainControl: true,
        channelCount: { ideal: 1 },
        echoCancellation: true,
        noiseSuppression: true,
        sampleRate: { ideal: 48_000 },
      },
      video: false,
    })
    expect(connections[0]?.replacementTracks).toEqual([track])
    expect(track.enabled).toBe(false)
    expect(states).toEqual(['requesting', 'enabled', 'muted'])
    expect(localStreams).toEqual([stream])
  })

  test('reports denied microphone permission', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError')),
      },
    })

    const session = new P2pSession({ send: () => true }, {})

    const states: string[] = []

    session.subscribeMicrophone(state => states.push(state))

    await expect(session.enableMicrophone()).rejects.toMatchObject({ reason: 'denied' })
    expect(states).toEqual(['requesting', 'denied'])
  })

  test('stops a microphone stream that resolves after the session closes', async () => {
    const track = createMediaTrack('audio')

    const stream = createDeferredMediaStream([track])

    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: vi.fn().mockReturnValue(stream.promise) },
    })

    const session = new P2pSession({ send: () => true }, {})

    const states: string[] = []

    session.subscribeMicrophone(state => states.push(state))

    const enabling = session.enableMicrophone()

    await session.close()
    stream.resolve()
    await enabling

    expect(track.stop.mock.calls).toHaveLength(1)
    expect(states).toEqual(['requesting', 'off'])
  })

  test('publishes and stops a screen track without renegotiating', async () => {
    const track = createMediaTrack('video')

    const audioTrack = createMediaTrack('audio')

    const stream = {
      getVideoTracks: () => [track],
      getAudioTracks: () => [audioTrack],
      getTracks: () => [track, audioTrack],
    } as unknown as MediaStream

    const getDisplayMedia = vi.fn().mockResolvedValue(stream)

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia,
      },
    })

    const session = new P2pSession({ send: () => true }, {})

    const states: string[] = []

    const localStreams: Array<MediaStream | undefined> = []

    session.subscribeScreenShare(state => states.push(state))
    session.subscribeLocalScreen(localStream => localStreams.push(localStream))
    await session.joinPeer('bob')

    await session.startScreenShare()
    await session.stopScreenShare()

    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30, max: 30 },
      },
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
        sampleRate: { ideal: 48_000 },
      },
    })
    expect(connections[0]?.senderParameters[0]?.encodings[0]?.maxBitrate).toBe(64_000)
    expect(connections[0]?.senderParameters[1]?.encodings[0]?.maxBitrate).toBe(5_000_000)
    expect(connections[0]?.senderParameters[2]?.encodings[0]?.maxBitrate).toBe(256_000)
    expect(track.contentHint).toBe('detail')
    expect(connections[0]?.senderParameters[1]?.degradationPreference).toBeUndefined()
    expect(connections[0]?.replacementTracks).toEqual([track, audioTrack, null, null])
    expect(track.stop.mock.calls).toHaveLength(1)
    expect(audioTrack.stop.mock.calls).toHaveLength(1)
    expect(states).toEqual(['requesting', 'sharing', 'off'])
    expect(localStreams).toEqual([stream, undefined])
  })

  test('applies optional processing and bitrate to shared audio', async () => {
    const track = createMediaTrack('video')

    const audioTrack = createMediaTrack('audio')

    const getDisplayMedia = vi.fn().mockResolvedValue({
      getVideoTracks: () => [track],
      getAudioTracks: () => [audioTrack],
      getTracks: () => [track, audioTrack],
    })

    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })

    const session = new P2pSession({ send: () => true }, {}, {
      mediaSettings: {
        ...DEFAULT_RTC_MEDIA_SETTINGS,
        screenAudio: {
          autoGainControl: true,
          enabled: true,
          echoCancellation: true,
          maxBitrate: 128_000,
          noiseSuppression: true,
          restrictOwnAudio: false,
          stereo: false,
        },
      },
    })

    await session.joinPeer('bob')

    await session.startScreenShare()

    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30, max: 30 },
      },
      audio: {
        autoGainControl: true,
        channelCount: { ideal: 1 },
        echoCancellation: true,
        noiseSuppression: true,
        sampleRate: { ideal: 48_000 },
      },
    })
    expect(connections[0]?.senderParameters[2]?.encodings[0]?.maxBitrate).toBe(128_000)
  })

  test.each(['rejected', 'ignored'] as const)(
    'requests a new screen when a live audio processing change is %s',
    async (result) => {
      const video = createMediaTrack('video')

      const audio = Object.assign(createMediaTrack('audio'), {
        applyConstraints: result === 'rejected'
          ? vi.fn().mockRejectedValue(new DOMException('Cannot satisfy constraints', 'OverconstrainedError'))
          : vi.fn().mockResolvedValue(undefined),
        getSettings: () => ({ echoCancellation: false }),
      })

      const nextVideo = createMediaTrack('video')

      const nextAudio = createMediaTrack('audio')

      const first = createDeferredMediaStream([video, audio])

      const next = createDeferredMediaStream([nextVideo, nextAudio])

      first.resolve()
      next.resolve()

      const getDisplayMedia = vi.fn<typeof navigator.mediaDevices.getDisplayMedia>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(next.promise)

      vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })

      const session = new P2pSession({ send: () => true }, {}, {
        mediaSettings: {
          ...DEFAULT_RTC_MEDIA_SETTINGS,
          screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: false },
        },
      })

      const streams: Array<MediaStream | undefined> = []

      session.subscribeLocalScreen(stream => streams.push(stream))
      await session.joinPeer('bob')
      await session.startScreenShare()
      await session.setMediaSettings({
        ...DEFAULT_RTC_MEDIA_SETTINGS,
        screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: true },
      })

      expect(getDisplayMedia).toHaveBeenCalledTimes(2)
      expect(video.stop.mock.calls).toHaveLength(1)
      expect(audio.stop.mock.calls).toHaveLength(1)

      const requestedAudio = getDisplayMedia.mock.calls.at(-1)?.[0]?.audio

      expect(requestedAudio).toMatchObject({ echoCancellation: true })
      expect(connections[0]?.replacementTracks.slice(-2)).toEqual([nextVideo, nextAudio])
      expect(streams.map(stream => stream?.getVideoTracks()[0])).toEqual([
        video,
        undefined,
        nextVideo,
      ])
      await session.close()
    },
  )

  test('keeps a screen capture when audio processing applies live or only bitrate changes', async () => {
    const video = createMediaTrack('video')

    const audio = Object.assign(createMediaTrack('audio'), {
      applyConstraints: vi.fn().mockResolvedValue(undefined),
      getSettings: () => ({ echoCancellation: true, channelCount: 2 }),
    })

    const stream = createDeferredMediaStream([video, audio])

    stream.resolve()

    const getDisplayMedia = vi.fn().mockReturnValue(stream.promise)

    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })

    const session = new P2pSession({ send: () => true }, {}, {
      mediaSettings: {
        ...DEFAULT_RTC_MEDIA_SETTINGS,
        screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: false },
      },
    })

    const settings = {
      ...DEFAULT_RTC_MEDIA_SETTINGS,
      screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: true },
    }

    await session.joinPeer('bob')
    await session.startScreenShare()
    await session.setMediaSettings(settings)
    await session.setMediaSettings({
      ...settings,
      screenAudio: { ...settings.screenAudio, maxBitrate: 128_000 },
    })

    expect(getDisplayMedia).toHaveBeenCalledTimes(1)
    expect(audio.applyConstraints.mock.calls).toHaveLength(1)
    expect(video.stop.mock.calls).toHaveLength(0)
    expect(audio.stop.mock.calls).toHaveLength(0)
    expect(connections[0]?.senderParameters[2]?.encodings[0]?.maxBitrate).toBe(128_000)
    await session.close()
  })

  test.each([[true, true], [true, false], [false, false]])(
    'recaptures for own audio restriction only when browser (%s) and source (%s) support it',
    async (browserSupported, sourceSupported) => {
      const video = createMediaTrack('video')

      const audio = Object.assign(createMediaTrack('audio'), {
        getCapabilities: () => ({ restrictOwnAudio: sourceSupported ? [true, false] : [false] }),
      })

      const first = createDeferredMediaStream([video, audio])

      const next = createDeferredMediaStream([createMediaTrack('video'), createMediaTrack('audio')])

      first.resolve()
      next.resolve()

      const getDisplayMedia = vi.fn<typeof navigator.mediaDevices.getDisplayMedia>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(next.promise)

      vi.stubGlobal('navigator', {
        mediaDevices: {
          getDisplayMedia,
          getSupportedConstraints: () => browserSupported ? { restrictOwnAudio: true } : {},
        },
      })

      const session = new P2pSession({ send: () => true }, {}, {
        mediaSettings: {
          ...DEFAULT_RTC_MEDIA_SETTINGS,
          screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: false },
        },
      })

      await session.joinPeer('bob')
      await session.startScreenShare()
      await session.setMediaSettings({
        ...DEFAULT_RTC_MEDIA_SETTINGS,
        screenAudio: {
          ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio,
          echoCancellation: false,
          restrictOwnAudio: true,
        },
      })

      const recaptured = browserSupported && sourceSupported

      expect(getDisplayMedia).toHaveBeenCalledTimes(recaptured ? 2 : 1)
      expect(video.stop.mock.calls).toHaveLength(recaptured ? 1 : 0)
      expect(audio.stop.mock.calls).toHaveLength(recaptured ? 1 : 0)

      const constraints = getDisplayMedia.mock.calls.at(-1)?.[0]?.audio

      if (browserSupported) {
        expect(constraints).toMatchObject({ restrictOwnAudio: recaptured })
      } else {
        expect(constraints).not.toHaveProperty('restrictOwnAudio')
      }

      expect(constraints).toMatchObject({ echoCancellation: false })
      await session.close()
    },
  )

  test('preserves capture-time own audio restriction when applying other audio settings', async () => {
    const audio = Object.assign(createMediaTrack('audio'), {
      applyConstraints: vi.fn().mockResolvedValue(undefined),
      getSettings: () => ({ echoCancellation: true }),
      getCapabilities: () => ({ restrictOwnAudio: [true, false] }),
    })

    const stream = createDeferredMediaStream([createMediaTrack('video'), audio])

    stream.resolve()

    const getDisplayMedia = vi.fn().mockReturnValue(stream.promise)

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia,
        getSupportedConstraints: () => ({ restrictOwnAudio: true }),
      },
    })

    const session = new P2pSession({ send: () => true }, {}, {
      mediaSettings: {
        ...DEFAULT_RTC_MEDIA_SETTINGS,
        screenAudio: {
          ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio,
          echoCancellation: false,
          restrictOwnAudio: true,
        },
      },
    })

    await session.startScreenShare()
    await session.setMediaSettings({
      ...DEFAULT_RTC_MEDIA_SETTINGS,
      screenAudio: {
        ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio,
        restrictOwnAudio: true,
        echoCancellation: true,
      },
    })

    expect(getDisplayMedia).toHaveBeenCalledTimes(1)
    expect(audio.applyConstraints.mock.calls[0]?.[0]).toMatchObject({
      restrictOwnAudio: true,
      echoCancellation: true,
    })
    await session.close()
  })

  test('toggles captured screen audio without reopening the picker or stopping video', async () => {
    const video = createMediaTrack('video')

    const audio = createMediaTrack('audio')

    const stream = createDeferredMediaStream([video, audio])

    stream.resolve()

    const getDisplayMedia = vi.fn().mockReturnValue(stream.promise)

    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })

    const session = new P2pSession({ send: () => true }, {})

    await session.joinPeer('bob')
    await session.startScreenShare()
    await session.setMediaSettings({
      ...DEFAULT_RTC_MEDIA_SETTINGS,
      screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, enabled: false },
    })

    expect(audio.enabled).toBe(false)
    expect(connections[0]?.replacementTracks.at(-1)).toBe(null)

    await session.setMediaSettings(DEFAULT_RTC_MEDIA_SETTINGS)

    expect(audio.enabled).toBe(true)
    expect(getDisplayMedia).toHaveBeenCalledTimes(1)
    expect(connections[0]?.replacementTracks.at(-1)).toBe(audio)
    expect(video.stop.mock.calls).toHaveLength(0)
    expect(audio.stop.mock.calls).toHaveLength(0)

    audio.end()
    await session.setMediaSettings(DEFAULT_RTC_MEDIA_SETTINGS)

    expect(getDisplayMedia).toHaveBeenCalledTimes(1)
    expect(video.stop.mock.calls).toHaveLength(0)
    await session.close()
  })

  test('requests a new capture when enabling audio omitted at the start', async () => {
    const video = createMediaTrack('video')

    const first = createDeferredMediaStream([video])

    const next = createDeferredMediaStream([createMediaTrack('video'), createMediaTrack('audio')])

    first.resolve()
    next.resolve()

    const getDisplayMedia = vi.fn<typeof navigator.mediaDevices.getDisplayMedia>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(next.promise)

    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })

    const session = new P2pSession({ send: () => true }, {}, {
      mediaSettings: {
        ...DEFAULT_RTC_MEDIA_SETTINGS,
        screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, enabled: false },
      },
    })

    await session.startScreenShare()
    await session.setMediaSettings(DEFAULT_RTC_MEDIA_SETTINGS)

    expect(getDisplayMedia).toHaveBeenCalledTimes(2)
    expect(getDisplayMedia.mock.calls[0]?.[0]?.audio).toBe(false)
    expect(getDisplayMedia.mock.calls[1]?.[0]?.audio).toMatchObject({ echoCancellation: true })
    expect(video.stop.mock.calls).toHaveLength(1)
    await session.close()
  })

  test('cleans up when replacement screen selection is cancelled', async () => {
    const video = createMediaTrack('video')

    const audio = Object.assign(createMediaTrack('audio'), {
      applyConstraints: vi.fn().mockRejectedValue(new DOMException('', 'OverconstrainedError')),
    })

    const stream = createDeferredMediaStream([video, audio])

    stream.resolve()

    const getDisplayMedia = vi.fn()
      .mockReturnValueOnce(stream.promise)
      .mockRejectedValueOnce(new DOMException('Cancelled', 'NotAllowedError'))

    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })

    const session = new P2pSession({ send: () => true }, {}, {
      mediaSettings: {
        ...DEFAULT_RTC_MEDIA_SETTINGS,
        screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: false },
      },
    })

    const states: string[] = []

    const streams: Array<MediaStream | undefined> = []

    session.subscribeScreenShare(state => states.push(state))
    session.subscribeLocalScreen(value => streams.push(value))
    await session.joinPeer('bob')
    await session.startScreenShare()
    await session.setMediaSettings({
      ...DEFAULT_RTC_MEDIA_SETTINGS,
      screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: true },
    })

    expect(states.at(-1)).toBe('denied')
    expect(streams.at(-1)).toBeUndefined()
    expect(video.stop.mock.calls).toHaveLength(1)
    expect(audio.stop.mock.calls).toHaveLength(1)
    expect(connections[0]?.replacementTracks.slice(-2)).toEqual([null, null])
    await session.close()
  })

  test('does not restart a screen share stopped while audio constraints are pending', async () => {
    let finishConstraints: (() => void) | undefined

    const audio = Object.assign(createMediaTrack('audio'), {
      applyConstraints: vi.fn(async () => new Promise<void>((resolve) => {
        finishConstraints = resolve
      })),
      getSettings: () => ({ echoCancellation: false }),
    })

    const stream = createDeferredMediaStream([createMediaTrack('video'), audio])

    stream.resolve()

    const getDisplayMedia = vi.fn().mockReturnValue(stream.promise)

    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } })

    const session = new P2pSession({ send: () => true }, {}, {
      mediaSettings: {
        ...DEFAULT_RTC_MEDIA_SETTINGS,
        screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: false },
      },
    })

    await session.startScreenShare()

    const updating = session.setMediaSettings({
      ...DEFAULT_RTC_MEDIA_SETTINGS,
      screenAudio: { ...DEFAULT_RTC_MEDIA_SETTINGS.screenAudio, echoCancellation: true },
    })

    await session.stopScreenShare()
    finishConstraints?.()
    await updating

    expect(getDisplayMedia).toHaveBeenCalledTimes(1)
    expect(audio.stop.mock.calls).toHaveLength(1)
  })

  test('cleans up when the browser-native screen sharing control stops', async () => {
    const track = createMediaTrack('video')

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia: vi.fn().mockResolvedValue({
          getVideoTracks: () => [track],
          getAudioTracks: () => [],
          getTracks: () => [track],
        }),
      },
    })

    const session = new P2pSession({ send: () => true }, {})

    const states: string[] = []

    session.subscribeScreenShare(state => states.push(state))
    await session.joinPeer('bob')
    await session.startScreenShare()

    track.end()

    await vi.waitFor(() => expect(states.at(-1)).toBe('off'))
    expect(connections[0]?.replacementTracks.at(-1)).toBe(null)
  })

  test('stops a screen stream that resolves after the session closes', async () => {
    const track = createMediaTrack('video')

    const stream = createDeferredMediaStream([track])

    vi.stubGlobal('navigator', {
      mediaDevices: { getDisplayMedia: vi.fn().mockReturnValue(stream.promise) },
    })

    const session = new P2pSession({ send: () => true }, {})

    const states: string[] = []

    session.subscribeScreenShare(state => states.push(state))

    const sharing = session.startScreenShare()

    await session.close()
    stream.resolve()
    await sharing

    expect(track.stop.mock.calls).toHaveLength(1)
    expect(states).toEqual(['requesting', 'off'])
  })

  test('reports a peer that does not connect before the RTC timeout', async () => {
    vi.useFakeTimers()

    const session = new P2pSession({ send: () => true }, {}, { connectionTimeoutMs: 100 })

    const states: string[] = []

    session.subscribePeerState((_peerId, state) => states.push(state))

    await session.joinPeer('bob')
    await vi.advanceTimersByTimeAsync(100)

    expect(states).toEqual(['connecting', 'failed'])
    await session.close()
  })

  test('restarts ICE for an initiating peer after the connection fails', async () => {
    vi.useFakeTimers()

    const sent: RtcSignal[] = []

    const session = new P2pSession({
      send(_peerId, payload) {
        sent.push(payload)

        return true
      },
    }, {})

    await session.joinPeer('bob')

    connections[0]?.emitConnectionState('failed')
    await vi.advanceTimersByTimeAsync(0)

    expect(connections[0]?.restartIce).toHaveBeenCalledOnce()
    expect(connections[0]?.offerOptions).toEqual([undefined, { iceRestart: true }])
    expect(sent).toHaveLength(2)
    await session.close()
  })

  test('adds shared audio to the remote screen stream instead of microphone audio', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream)

    const session = new P2pSession({ send: () => true }, {})

    const screens: MediaStream[] = []

    const microphoneStreams: MediaStream[] = []

    session.subscribeRemoteScreen((_peerId, stream) => {
      if (stream != null) {
        screens.push(stream)
      }
    })
    session.subscribeRemoteAudio((_peerId, stream) => {
      if (stream != null) {
        microphoneStreams.push(stream)
      }
    })
    await session.handleSignal('alice', { kind: 'offer', sdp: 'offer-sdp' })

    connections[0]?.emitTrack(createMediaTrack('video'), 1)
    connections[0]?.emitTrack(createMediaTrack('audio'), 2)

    expect(screens).toHaveLength(1)
    expect(screens[0]?.getTracks().map(track => track.kind)).toEqual(['video', 'audio'])
    expect(microphoneStreams).toEqual([])
  })

  test('publishes a received microphone track as remote audio', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream)

    const session = new P2pSession({ send: () => true }, {})

    const remoteStreams: MediaStream[] = []

    session.subscribeRemoteAudio((_peerId, stream) => {
      if (stream != null) {
        remoteStreams.push(stream)
      }
    })
    await session.handleSignal('alice', { kind: 'offer', sdp: 'offer-sdp' })

    connections[0]?.emitTrack(createMediaTrack('audio'), 0)

    expect(remoteStreams).toHaveLength(1)
    expect(remoteStreams[0]?.getTracks().map(track => track.kind)).toEqual(['audio'])
  })

  test('keeps the remote screen through temporary mute and unmute events', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream)

    const session = new P2pSession({ send: () => true }, {})

    const screens: Array<MediaStream | undefined> = []

    session.subscribeRemoteScreen((_peerId, stream) => screens.push(stream))
    await session.handleSignal('alice', { kind: 'offer', sdp: 'offer-sdp' })

    const track = createMediaTrack('video')

    connections[0]?.emitTrack(track, 1)

    const stream = screens[0]

    expect(stream?.getTracks()).toEqual([track])

    for (let interruption = 0; interruption < 3; interruption++) {
      Object.defineProperty(track, 'muted', { value: true })
      track.dispatchEvent(new Event('mute'))
      expect(screens.at(-1)).toBe(stream)
      Object.defineProperty(track, 'muted', { value: false })
      track.dispatchEvent(new Event('unmute'))
      expect(screens.at(-1)).toBe(stream)
    }

    expect(screens).not.toContain(undefined)
    track.end()
    expect(screens.at(-1)).toBeUndefined()
    expect(stream?.getVideoTracks()).toEqual([])
    await session.close()
  })

  test.each([true, false])('receives a replacement video track when the previous track ends first: %s', async (endsFirst) => {
    vi.stubGlobal('MediaStream', FakeMediaStream)

    const session = new P2pSession({ send: () => true }, {})

    const screens: Array<MediaStream | undefined> = []

    session.subscribeRemoteScreen((_peerId, stream) => screens.push(stream))
    await session.handleSignal('alice', { kind: 'offer', sdp: 'offer-sdp' })

    const previous = createMediaTrack('video')

    const replacement = createMediaTrack('video')

    connections[0]?.emitTrack(previous, 1)

    if (endsFirst) {
      previous.end()
      expect(screens.at(-1)).toBeUndefined()
    }

    // A stopped video transceiver can disappear from getTransceivers().
    connections[0]?.transceivers.splice(1, 1)
    connections[0]?.addTransceiver()
    connections[0]?.emitTrack(replacement, 2)

    const stream = screens.at(-1)

    if (!endsFirst) {
      previous.end()
      expect(screens).not.toContain(undefined)
    }

    expect(stream?.getVideoTracks()).toEqual([replacement])
    expect(screens.at(-1)).toBe(stream)
    replacement.end()
    expect(screens.at(-1)).toBeUndefined()
    await session.close()
  })

  test('waits for the first frames of a remote screen and removes it when the peer leaves', async () => {
    vi.stubGlobal('MediaStream', FakeMediaStream)

    const session = new P2pSession({ send: () => true }, {})

    const screens: Array<MediaStream | undefined> = []

    session.subscribeRemoteScreen((_peerId, stream) => screens.push(stream))
    await session.handleSignal('alice', { kind: 'offer', sdp: 'offer-sdp' })

    const track = createMediaTrack('video')

    Object.defineProperty(track, 'muted', { value: true })
    connections[0]?.emitTrack(track, 1)
    expect(screens).toEqual([])
    Object.defineProperty(track, 'muted', { value: false })
    track.dispatchEvent(new Event('unmute'))
    expect(screens[0]?.getTracks()).toEqual([track])
    await session.leavePeer('alice')
    expect(screens.at(-1)).toBeUndefined()
    await session.close()
  })
})

class FakeMediaStream {
  private readonly tracks: MediaStreamTrack[]

  constructor(tracks: MediaStreamTrack[] = []) {
    this.tracks = [...tracks]
  }

  addTrack(track: MediaStreamTrack): void {
    this.tracks.push(track)
  }

  getTracks(): MediaStreamTrack[] {
    return [...this.tracks]
  }

  getVideoTracks(): MediaStreamTrack[] {
    return this.tracks.filter(track => track.kind === 'video')
  }

  removeTrack(track: MediaStreamTrack): void {
    const index = this.tracks.indexOf(track)

    if (index >= 0) {
      this.tracks.splice(index, 1)
    }
  }
}

let trackSequence = 0

function createMediaTrack(
  kind: 'audio' | 'video',
): MediaStreamTrack & { end: () => void, stop: ReturnType<typeof vi.fn> } {
  const track = Object.assign(new EventTarget(), {
    enabled: true,
    id: `${kind}-${++trackSequence}`,
    kind,
    muted: false,
    readyState: 'live',
    stop: vi.fn(),
    end() {
      track.readyState = 'ended'
      track.dispatchEvent(new Event('ended'))
    },
  })

  return track as unknown as MediaStreamTrack & {
    end: () => void
    stop: ReturnType<typeof vi.fn>
  }
}

function createDeferredMediaStream(tracks: MediaStreamTrack[]) {
  let resolvePromise: ((stream: MediaStream) => void) | undefined

  const stream = {
    getAudioTracks: () => tracks.filter(track => track.kind === 'audio'),
    getVideoTracks: () => tracks.filter(track => track.kind === 'video'),
    getTracks: () => tracks,
  } as unknown as MediaStream

  const promise = new Promise<MediaStream>((resolve) => {
    resolvePromise = resolve
  })

  return {
    promise,
    resolve: () => resolvePromise?.(stream),
  }
}
