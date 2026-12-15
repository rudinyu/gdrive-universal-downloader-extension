const {
  RECORDER_MIME_TYPES,
  startRecording,
  cancelRecording,
  handleStartMessage,
  install,
} = require('../recorder.js');

const makeChromeApi = sent => ({
  runtime: {
    sendMessage: jest.fn(message => { sent.push(message); }),
  },
});

// Stand-in for a page <video>: records listeners so tests can fire 'ended'
// and 'error' synchronously, and exposes play()/captureStream() spies.
const makeFakeVideo = (overrides = {}) => {
  const listeners = new Map();
  const video = {
    videoWidth: 1920,
    videoHeight: 1080,
    src: 'blob:https://watch.example/main',
    currentSrc: '',
    currentTime: 7,
    duration: 42,
    error: null,
    captureStream: jest.fn(() => ({ captured: true })),
    play: jest.fn(() => Promise.resolve()),
    addEventListener: jest.fn((name, handler) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(handler);
    }),
    removeEventListener: jest.fn((name, handler) => { listeners.get(name)?.delete(handler); }),
    trigger(name) { [...(listeners.get(name) || [])].forEach(handler => handler()); },
    ...overrides,
  };
  return video;
};

// Stand-in for MediaRecorder: start() is a no-op, stop() fires onstop
// synchronously, and isTypeSupported can be restricted per test.
const makeFakeMediaRecorder = ({ supportedTypes = null, startImpl = null } = {}) => {
  class FakeMediaRecorder {
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || 'video/webm';
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() { startImpl?.(); }
    stop() { this.onstop?.(); }
  }
  if (supportedTypes) FakeMediaRecorder.isTypeSupported = type => supportedTypes.includes(type);
  return FakeMediaRecorder;
};

const makeEnvironment = (videos, MediaRecorder) => ({
  document: { querySelectorAll: selector => (selector === 'video' ? videos : []) },
  MediaRecorder,
});

test('probes WebM first and MP4 last', () => {
  expect(RECORDER_MIME_TYPES).toEqual([
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ]);
});

test('records the largest video, rewinds it, and answers with started after play()', async () => {
  const sent = [];
  const smallVideo = makeFakeVideo({ videoWidth: 320, videoHeight: 180 });
  const largeVideo = makeFakeVideo({ videoWidth: 1920, videoHeight: 1080 });
  const sendResponse = jest.fn();

  const result = startRecording('job-largest', makeChromeApi(sent), sendResponse,
    makeEnvironment([smallVideo, largeVideo], makeFakeMediaRecorder()));

  expect(result).toBe(true);
  expect(largeVideo.captureStream).toHaveBeenCalledTimes(1);
  expect(largeVideo.currentTime).toBe(0);
  expect(largeVideo.play).toHaveBeenCalledTimes(1);
  expect(smallVideo.play).not.toHaveBeenCalled();
  expect(sent).toEqual([]);

  // The started response arrives on a microtask after play() resolves.
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(sendResponse).toHaveBeenCalledWith({ started: true });
});

test('completes with a Blob when the video ends', () => {
  const sent = [];
  const video = makeFakeVideo();
  const sendResponse = jest.fn();

  startRecording('job-ended', makeChromeApi(sent), sendResponse,
    makeEnvironment([video], makeFakeMediaRecorder()));
  video.trigger('ended');

  const complete = sent.find(message => message.gudRecorder === 'complete');
  expect(complete).toBeDefined();
  expect(complete.jobId).toBe('job-ended');
  expect(complete.blob).toBeInstanceOf(Blob);
  expect(complete.mimeType).toBe('video/webm');
  expect(video.removeEventListener).toHaveBeenCalledWith('ended', expect.any(Function));
});

test('reports no-video when the page has no video element', () => {
  const sendResponse = jest.fn();
  const result = startRecording('job-empty', makeChromeApi([]), sendResponse,
    makeEnvironment([], makeFakeMediaRecorder()));

  expect(result).toBe(false);
  expect(sendResponse).toHaveBeenCalledWith({ error: 'no-video' });
});

test('reports no-capture-stream when the video cannot provide a capture stream', () => {
  const sent = [];
  const video = makeFakeVideo({ captureStream: undefined });
  const sendResponse = jest.fn();

  const result = startRecording('job-nostream', makeChromeApi(sent), sendResponse,
    makeEnvironment([video], makeFakeMediaRecorder()));

  expect(result).toBe(false);
  expect(sendResponse).toHaveBeenCalledWith({ error: 'no-capture-stream' });
  expect(sent[0]).toMatchObject({ gudRecorder: 'failed', jobId: 'job-nostream' });
});

test('cancels an active recording and reports unknown jobs', () => {
  const sent = [];
  const video = makeFakeVideo();
  const chromeApi = makeChromeApi(sent);
  startRecording('job-cancel', chromeApi, jest.fn(),
    makeEnvironment([video], makeFakeMediaRecorder()));

  const sendResponse = jest.fn();
  cancelRecording('job-cancel', chromeApi, sendResponse);
  expect(sendResponse).toHaveBeenCalledWith({ cancelled: true });
  expect(sent).toContainEqual(expect.objectContaining({ gudRecorder: 'cancelled', jobId: 'job-cancel' }));

  // The cancelled session is gone, so a second cancel reports unknown-job.
  cancelRecording('job-cancel', chromeApi, sendResponse);
  expect(sendResponse).toHaveBeenLastCalledWith({ error: 'unknown-job' });
});

test('reports autoplay-blocked when play() rejects with NotAllowedError', async () => {
  const sent = [];
  const error = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  const video = makeFakeVideo({ play: jest.fn(() => Promise.reject(error)) });
  const sendResponse = jest.fn();

  startRecording('job-blocked', makeChromeApi(sent), sendResponse,
    makeEnvironment([video], makeFakeMediaRecorder()));
  await new Promise(resolve => setTimeout(resolve, 0));

  expect(sendResponse).toHaveBeenCalledWith({
    error: 'autoplay-blocked',
    message: 'Autoplay was blocked. Press play on the video page, then start again.',
  });
  expect(sent[0]).toMatchObject({ gudRecorder: 'failed', jobId: 'job-blocked' });
  expect(sent[0].message).toContain('Autoplay was blocked');
});

test('uses MP4 when the browser supports only video/mp4', () => {
  const sent = [];
  const video = makeFakeVideo();

  startRecording('job-mp4', makeChromeApi(sent), jest.fn(),
    makeEnvironment([video], makeFakeMediaRecorder({ supportedTypes: ['video/mp4'] })));
  video.trigger('ended');

  const complete = sent.find(message => message.gudRecorder === 'complete');
  expect(complete.mimeType).toBe('video/mp4');
  expect(complete.blob.type).toBe('video/mp4');
});

test('sends progress messages every second while recording', () => {
  jest.useFakeTimers();
  try {
    const sent = [];
    const video = makeFakeVideo();
    startRecording('job-progress', makeChromeApi(sent), jest.fn(),
      makeEnvironment([video], makeFakeMediaRecorder()));

    video.currentTime = 3;
    jest.advanceTimersByTime(1000);

    expect(sent).toContainEqual({
      gudRecorder: 'progress',
      jobId: 'job-progress',
      capturedSeconds: 3,
      duration: 42,
    });
  } finally {
    jest.useRealTimers();
  }
});

test('routes start and cancel messages through handleStartMessage', async () => {
  const sent = [];
  const video = makeFakeVideo();
  const chromeApi = makeChromeApi(sent);
  const environment = makeEnvironment([video], makeFakeMediaRecorder());
  const sendResponse = jest.fn();

  expect(handleStartMessage({ gudRecorder: 'start', jobId: 'job-route' }, sendResponse, chromeApi, environment)).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(sendResponse).toHaveBeenCalledWith({ started: true });

  expect(handleStartMessage({ gudRecorder: 'cancel', jobId: 'job-route' }, sendResponse, chromeApi, environment)).toBe(false);
  expect(sendResponse).toHaveBeenLastCalledWith({ cancelled: true });
  expect(sent).toContainEqual(expect.objectContaining({ gudRecorder: 'cancelled', jobId: 'job-route' }));

  expect(handleStartMessage({ gudRecorder: 'unknown', jobId: 'job-route' }, sendResponse, chromeApi, environment)).toBe(false);
  expect(handleStartMessage(null, sendResponse, chromeApi, environment)).toBe(false);
});

test('install registers the message handler on chrome.runtime.onMessage', () => {
  const addListener = jest.fn();
  install({ runtime: { onMessage: { addListener }, sendMessage: jest.fn() } });
  expect(addListener).toHaveBeenCalledTimes(1);
});
