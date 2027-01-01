// Recording of what the player plays. HTMLMediaElement.captureStream() gives the audio, read as AudioData with
// MediaStreamTrackProcessor, which needs no AudioContext (and so no click on the page). The capture keeps working while the
// element is muted and after the live audio graph took the element over.

type CapturableMedia = HTMLMediaElement & { captureStream?: () => MediaStream };

/**
 * AudioData objects (128 frames, 2.7 ms each) held while the page thread is busy; Chrome drops the oldest when full, and its
 * default of 10 is only 27 ms. 4096 is about 11 s and 4 MB of stereo, and the queue is normally nearly empty.
 */
const MAX_BUFFER_SIZE = 4096;

export interface Capture {
  audio: ReadableStreamDefaultReader<AudioData>;
  stop(): void;
}

export function openCapture(video: HTMLMediaElement): Capture {
  const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => { readable: ReadableStream<AudioData> } }).MediaStreamTrackProcessor;
  const capture = (video as CapturableMedia).captureStream;
  if (!Processor || !capture) throw new Error('This browser cannot record the player (captureStream / MediaStreamTrackProcessor)');
  let stream: MediaStream;
  try {
    stream = capture.call(video);
  } catch (e) {
    throw new Error(`The player cannot be recorded: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  const [track] = stream.getAudioTracks();
  if (!track) throw new Error('The video has no audio to record');
  const audio = new Processor({ track, maxBufferSize: MAX_BUFFER_SIZE }).readable.getReader();
  return {
    audio,
    stop() {
      void audio.cancel().catch(() => {});
      for (const t of stream.getTracks()) t.stop();
    },
  };
}

/** The first two channels of an AudioData as planar floats (a mono source is used for both). */
export function planar(data: AudioData): [Float32Array, Float32Array] {
  const n = data.numberOfFrames;
  const l = new Float32Array(n);
  data.copyTo(l, { planeIndex: 0, format: 'f32-planar' });
  if (data.numberOfChannels < 2) return [l, l.slice()];
  const r = new Float32Array(n);
  data.copyTo(r, { planeIndex: 1, format: 'f32-planar' });
  return [l, r];
}
