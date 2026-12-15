const Drm = require('../drm.js');
// jsdom provides neither TextEncoder nor TextDecoder, so source them from
// Node's util module exactly like test/hlsPage.test.js does.
const { TextDecoder, TextEncoder } = require('util');

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const hexToBytes = hex => Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));

const base64Url = bytes => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

class FakeEventTarget {
  constructor() { this._listeners = new Map(); }
  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }
  removeEventListener(type, handler) {
    const list = this._listeners.get(type);
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }
  dispatch(type, event = {}) {
    for (const handler of [...(this._listeners.get(type) || [])]) handler(event);
  }
  listenerCount(type) { return (this._listeners.get(type) || []).length; }
}

const makeFakeEnvironment = ({
  keySystems = ['com.widevine.alpha'],
  licenseBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
  licenseFetchImpl,
  recorderTypes = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'],
} = {}) => {
  const fetch = jest.fn(licenseFetchImpl || (async () => ({
    arrayBuffer: async () => licenseBytes.buffer.slice(licenseBytes.byteOffset, licenseBytes.byteOffset + licenseBytes.byteLength),
  })));
  const session = new FakeEventTarget();
  session.update = jest.fn();
  session.close = jest.fn(() => Promise.resolve());
  session.generateRequest = jest.fn();
  const mediaKeys = { createSession: jest.fn(() => session) };
  const access = { createMediaKeys: jest.fn(async () => mediaKeys) };
  const navigator = {
    requestMediaKeySystemAccess: jest.fn(async keySystem => {
      if (!keySystems.includes(keySystem)) throw new Error(`Unsupported key system: ${keySystem}`);
      return access;
    }),
  };
  const recorderInstances = [];
  class FakeMediaRecorder {
    constructor(stream, recorderOptions) {
      this.stream = stream;
      this.mimeType = recorderOptions?.mimeType || '';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
      recorderInstances.push(this);
    }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])], { type: this.mimeType }) });
      this.onstop?.();
    }
  }
  FakeMediaRecorder.isTypeSupported = type => recorderTypes.includes(type);
  const video = new FakeEventTarget();
  video.play = jest.fn(() => Promise.resolve());
  video.captureStream = jest.fn(() => ({ id: 'stream' }));
  video.setMediaKeys = jest.fn();
  video.error = null;
  const environment = {
    navigator,
    MediaRecorder: FakeMediaRecorder,
    fetch,
    URL: { createObjectURL: jest.fn(() => 'blob:captured'), revokeObjectURL: jest.fn() },
    TextEncoder,
  };
  return { environment, fetch, session, mediaKeys, access, navigator, video, recorderInstances, FakeMediaRecorder };
};

describe('drm.js key system selection', () => {
  test('probes Widevine first and returns its access', async () => {
    const fake = makeFakeEnvironment({ keySystems: ['com.widevine.alpha'] });
    const result = await Drm.selectKeySystem({ environment: fake.environment });
    expect(result.keySystem).toBe('com.widevine.alpha');
    expect(result.access).toBe(fake.access);
  });

  test('falls through to FairPlay when Widevine is unavailable', async () => {
    const fake = makeFakeEnvironment({ keySystems: ['com.apple.fps.1_0'] });
    const result = await Drm.selectKeySystem({ environment: fake.environment });
    expect(result.keySystem).toBe('com.apple.fps.1_0');
    expect(fake.navigator.requestMediaKeySystemAccess.mock.calls[0][0]).toBe('com.widevine.alpha');
  });

  test('keySystem option overrides probing', async () => {
    const fake = makeFakeEnvironment({ keySystems: ['com.widevine.alpha', 'com.microsoft.playready'] });
    const result = await Drm.selectKeySystem({ environment: fake.environment, keySystem: 'com.microsoft.playready' });
    expect(result.keySystem).toBe('com.microsoft.playready');
    expect(fake.navigator.requestMediaKeySystemAccess).toHaveBeenCalledTimes(1);
  });

  test('fails with DRM_UNSUPPORTED when no key system answers', async () => {
    const fake = makeFakeEnvironment({ keySystems: [] });
    await expect(Drm.selectKeySystem({ environment: fake.environment })).rejects.toMatchObject({ code: 'DRM_UNSUPPORTED' });
  });

  test('fails with DRM_UNSUPPORTED when the browser has no EME at all', async () => {
    await expect(Drm.selectKeySystem({ environment: {} })).rejects.toMatchObject({ code: 'DRM_UNSUPPORTED' });
  });
});

describe('captureProtectedContent', () => {
  const baseOptions = fake => ({
    video: fake.video,
    mediaUrl: 'https://cdn.example/protected/index.m3u8',
    licenseUrl: 'https://license.example/getLicense',
    environment: fake.environment,
  });

  test('captures a Widevine playback: license exchange, recording, progress, and save', async () => {
    const fake = makeFakeEnvironment();
    const downloads = { download: jest.fn(async () => 42) };
    const onStatus = jest.fn();
    const onProgress = jest.fn();
    const promise = Drm.captureProtectedContent({
      ...baseOptions(fake),
      filename: 'My Stream',
      downloads,
      onStatus,
      onProgress,
    });
    await flush();
    expect(fake.navigator.requestMediaKeySystemAccess).toHaveBeenCalled();
    expect(fake.video.setMediaKeys).toHaveBeenCalled();
    expect(fake.video.src).toBe('https://cdn.example/protected/index.m3u8');
    expect(fake.video.play).toHaveBeenCalled();
    expect(fake.recorderInstances).toHaveLength(1);
    const recorder = fake.recorderInstances[0];
    expect(recorder.mimeType).toBe('video/webm;codecs=vp9,opus');
    expect(onStatus).toHaveBeenCalled();

    fake.session.dispatch('message', { message: new Uint8Array([1, 2, 3]) });
    await flush();
    expect(fake.fetch).toHaveBeenCalledWith('https://license.example/getLicense',
      expect.objectContaining({ method: 'POST', body: new Uint8Array([1, 2, 3]) }));
    expect(fake.session.update).toHaveBeenCalledWith(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

    fake.video.currentTime = 12;
    fake.video.duration = 30;
    fake.video.dispatch('timeupdate');
    expect(onProgress).toHaveBeenCalledWith({ capturedSeconds: 12, duration: 30 });

    fake.video.dispatch('ended');
    const result = await promise;
    expect(result.keySystem).toBe('com.widevine.alpha');
    expect(result.bytes).toBe(3);
    expect(result.filename).toBe('My Stream.webm');
    expect(result.saved).toBe(true);
    expect(result.downloadId).toBe(42);
    expect(downloads.download).toHaveBeenCalledWith(expect.objectContaining({ filename: 'My Stream.webm', saveAs: false }));
    expect(fake.session.close).toHaveBeenCalled();
    expect(fake.session.listenerCount('message')).toBe(0);
    expect(fake.video.listenerCount('timeupdate')).toBe(0);
  });

  test('ClearKey updates the session from a key map without a license fetch', async () => {
    const fake = makeFakeEnvironment({ keySystems: ['org.w3.clearkey'] });
    const kidHex = '00112233445566778899aabbccddeeff';
    const keyHex = 'ffeeddccbbaa99887766554433221100';
    const promise = Drm.captureProtectedContent({
      ...baseOptions(fake),
      licenseUrl: '',
      clearKeys: { [kidHex]: keyHex },
    });
    await flush();
    fake.session.dispatch('message', { message: new Uint8Array([9]) });
    await flush();
    expect(fake.fetch).not.toHaveBeenCalled();
    expect(fake.session.update).toHaveBeenCalledTimes(1);
    const keySet = JSON.parse(new TextDecoder().decode(fake.session.update.mock.calls[0][0]));
    expect(keySet.keys).toEqual([{
      kty: 'oct',
      k: base64Url(hexToBytes(keyHex)),
      kid: base64Url(hexToBytes(kidHex)),
    }]);
    fake.video.dispatch('ended');
    const result = await promise;
    expect(result.filename).toMatch(/\.webm$/);
  });

  test('a failing license fetch rejects with DRM_LICENSE', async () => {
    const fake = makeFakeEnvironment({ licenseFetchImpl: async () => { throw new Error('network down'); } });
    const promise = Drm.captureProtectedContent(baseOptions(fake));
    await flush();
    fake.session.dispatch('message', { message: new Uint8Array([1]) });
    await expect(promise).rejects.toMatchObject({ code: 'DRM_LICENSE' });
    expect(fake.session.close).toHaveBeenCalled();
  });

  test('a missing license URL rejects with DRM_LICENSE', async () => {
    const fake = makeFakeEnvironment();
    const promise = Drm.captureProtectedContent({ ...baseOptions(fake), licenseUrl: '' });
    await flush();
    fake.session.dispatch('message', { message: new Uint8Array([1]) });
    await expect(promise).rejects.toMatchObject({ code: 'DRM_LICENSE' });
  });

  test('abort rejects with DRM_CANCELLED and closes the session', async () => {
    const fake = makeFakeEnvironment();
    const controller = new AbortController();
    const promise = Drm.captureProtectedContent({ ...baseOptions(fake), signal: controller.signal });
    await flush();
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: 'DRM_CANCELLED' });
    expect(fake.session.close).toHaveBeenCalled();
    expect(fake.recorderInstances[0].state).toBe('inactive');
  });

  test('fails with DRM_CAPTURE when MediaRecorder is unavailable', async () => {
    const fake = makeFakeEnvironment();
    await expect(Drm.captureProtectedContent({
      ...baseOptions(fake),
      environment: { ...fake.environment, MediaRecorder: null },
    })).rejects.toMatchObject({ code: 'DRM_CAPTURE' });
  });

  test('an internal keystatuschange rejects with DRM_KEY', async () => {
    const fake = makeFakeEnvironment();
    const promise = Drm.captureProtectedContent(baseOptions(fake));
    await flush();
    fake.session.dispatch('keystatuschange', { keystatus: 'internal-error' });
    await expect(promise).rejects.toMatchObject({ code: 'DRM_KEY' });
    expect(fake.session.close).toHaveBeenCalled();
  });

  test('a blocked play() rejects with DRM_PLAYBACK', async () => {
    const fake = makeFakeEnvironment();
    fake.video.play = jest.fn(() => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })));
    await expect(Drm.captureProtectedContent(baseOptions(fake))).rejects.toMatchObject({ code: 'DRM_PLAYBACK' });
  });

  test('a custom licenseRequest supplies the license bytes', async () => {
    const fake = makeFakeEnvironment();
    const licenseRequest = jest.fn(async ({ challenge, licenseUrl }) => {
      expect(licenseUrl).toBe('https://license.example/getLicense');
      expect(challenge).toEqual(new Uint8Array([7, 7]));
      return new Uint8Array([5, 5, 5]);
    });
    const promise = Drm.captureProtectedContent({ ...baseOptions(fake), licenseRequest });
    await flush();
    fake.session.dispatch('message', { message: new Uint8Array([7, 7]) });
    await flush();
    expect(licenseRequest).toHaveBeenCalled();
    expect(fake.fetch).not.toHaveBeenCalled();
    expect(fake.session.update).toHaveBeenCalledWith(new Uint8Array([5, 5, 5]));
    fake.video.dispatch('ended');
    await promise;
  });

  test('initData generates the license request immediately', async () => {
    const fake = makeFakeEnvironment();
    const initData = new Uint8Array([0x08, 0x04]);
    const promise = Drm.captureProtectedContent({ ...baseOptions(fake), initData });
    await flush();
    expect(fake.session.generateRequest).toHaveBeenCalledWith('cenc', initData);
    fake.session.dispatch('message', { message: new Uint8Array([1]) });
    await flush();
    expect(fake.session.update).toHaveBeenCalledTimes(1);
    fake.video.dispatch('ended');
    await promise;
  });

  test('a needkey event generates the license request', async () => {
    const fake = makeFakeEnvironment();
    const promise = Drm.captureProtectedContent(baseOptions(fake));
    await flush();
    const initData = new Uint8Array([0x0a]);
    fake.video.dispatch('needkey', { initDataType: 'cenc', initData });
    expect(fake.session.generateRequest).toHaveBeenCalledWith('cenc', initData);
    fake.session.dispatch('message', { message: new Uint8Array([1]) });
    await flush();
    expect(fake.session.update).toHaveBeenCalledTimes(1);
    fake.video.dispatch('ended');
    await promise;
  });

  test('a missing video element fails with DRM_INPUT', async () => {
    await expect(Drm.captureProtectedContent({ mediaUrl: 'https://x.example/a.m3u8', environment: {} }))
      .rejects.toMatchObject({ code: 'DRM_INPUT' });
    await expect(Drm.captureProtectedContent({ environment: {} }))
      .rejects.toMatchObject({ code: 'DRM_INPUT' });
  });
});

describe('outputFilename', () => {
  test('uses the recorder mime type for the extension', () => {
    expect(Drm.outputFilename('My Stream', 'video/webm;codecs=vp9,opus')).toBe('My Stream.webm');
    expect(Drm.outputFilename('My Stream', 'video/mp4')).toBe('My Stream.mp4');
    expect(Drm.outputFilename('My Stream.mp4', 'video/webm')).toBe('My Stream.webm');
    expect(Drm.outputFilename('', 'video/webm')).toBe('video.webm');
    expect(Drm.outputFilename(undefined, 'video/ogg')).toBe('video.ogv');
  });
});

describe('saveCapturedContent', () => {
  test('saves a capture through the downloads API', async () => {
    const fake = makeFakeEnvironment();
    const downloads = { download: jest.fn(async () => 9) };
    const capture = {
      blob: new Blob([new Uint8Array([1, 2])], { type: 'video/webm' }),
      bytes: 2,
      filename: 'Saved.webm',
      keySystem: 'com.widevine.alpha',
      mimeType: 'video/webm',
    };
    const result = await Drm.saveCapturedContent(capture, { downloads, environment: fake.environment });
    expect(result.saved).toBe(true);
    expect(result.downloadId).toBe(9);
    expect(downloads.download).toHaveBeenCalledWith({ url: 'blob:captured', filename: 'Saved.webm', saveAs: false });
    expect(fake.environment.URL.revokeObjectURL).toHaveBeenCalledWith('blob:captured');
  });

  test('fails with DRM_INPUT when there is no blob', async () => {
    const fake = makeFakeEnvironment();
    await expect(Drm.saveCapturedContent(null, { downloads: { download: jest.fn() }, environment: fake.environment }))
      .rejects.toMatchObject({ code: 'DRM_INPUT' });
  });
});

describe('UMD export', () => {
  test('attaches the GUDHlsDrm global', () => {
    expect(globalThis.GUDHlsDrm).toBeDefined();
    expect(globalThis.GUDHlsDrm.captureProtectedContent).toBe(Drm.captureProtectedContent);
  });
});
