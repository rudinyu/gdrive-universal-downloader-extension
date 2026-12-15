// EME/CDM protected playback capture. DRM-protected HLS never yields
// downloadable ciphertext bytes, so the content is decrypted by the browser
// key system during real playback; the played output is recorded with
// MediaRecorder and saved as an ordinary file. Mirrors the hls-core.js UMD
// pattern so the module works in both extension pages and Jest (CommonJS).
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.GUDHlsDrm = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  class DrmError extends Error {
    constructor(message, code = 'DRM_UNSUPPORTED') {
      super(message);
      this.name = 'DrmError';
      this.code = code;
    }
  }

  const fail = (message, code) => { throw new DrmError(message, code); };

  // Probe order: Widevine first (Chrome, Firefox, Android), then FairPlay
  // (Safari), then PlayReady (Edge/Windows), and ClearKey last because it is
  // mainly useful for testing and known clear-key streams.
  const KEY_SYSTEMS = Object.freeze([
    { keySystem: 'com.widevine.alpha', label: 'Widevine' },
    { keySystem: 'com.widevine.widevine', label: 'Widevine (legacy)' },
    { keySystem: 'com.apple.fps.1_0', label: 'FairPlay' },
    { keySystem: 'com.apple.fps', label: 'FairPlay (legacy)' },
    { keySystem: 'com.microsoft.playready', label: 'PlayReady' },
    { keySystem: 'org.w3.clearkey', label: 'ClearKey' },
  ]);

  const KEY_SYSTEM_CONFIGS = [{
    videoCapabilities: [
      { contentType: 'video/mp4; codecs="avc1.42E01E"' },
      { contentType: 'video/webm; codecs="vp8"' },
    ],
    audioCapabilities: [
      { contentType: 'audio/mp4; codecs="mp4a.40.2"' },
      { contentType: 'audio/webm; codecs="opus"' },
    ],
  }];

  const labelForKeySystem = keySystem =>
    KEY_SYSTEMS.find(entry => entry.keySystem === keySystem)?.label || keySystem;

  const resolveEnvironment = options => {
    const overrides = options.environment || {};
    const has = name => Object.prototype.hasOwnProperty.call(overrides, name);
    return {
      navigator: has('navigator') ? overrides.navigator : (typeof navigator !== 'undefined' ? navigator : undefined),
      MediaRecorder: has('MediaRecorder') ? overrides.MediaRecorder : (typeof MediaRecorder !== 'undefined' ? MediaRecorder : undefined),
      fetch: has('fetch') ? overrides.fetch : (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined),
      URL: has('URL') ? overrides.URL : (typeof URL !== 'undefined' ? URL : undefined),
      TextEncoder: has('TextEncoder') ? overrides.TextEncoder : (typeof TextEncoder !== 'undefined' ? TextEncoder : undefined),
    };
  };

  const selectKeySystem = async (options = {}) => {
    const env = resolveEnvironment(options);
    if (typeof env.navigator?.requestMediaKeySystemAccess !== 'function') {
      fail('This browser has no EME key system support.', 'DRM_UNSUPPORTED');
    }
    const requested = typeof options.keySystem === 'string' && options.keySystem ? options.keySystem : null;
    const candidates = requested ? [requested] : KEY_SYSTEMS.map(entry => entry.keySystem);
    for (const keySystem of candidates) {
      try {
        const access = await env.navigator.requestMediaKeySystemAccess(keySystem, KEY_SYSTEM_CONFIGS);
        if (access) return { keySystem, access };
      } catch { /* unsupported or denied; try the next key system */ }
    }
    fail(requested
      ? `The key system "${requested}" is not available in this browser.`
      : 'No DRM key system is available in this browser.', 'DRM_UNSUPPORTED');
  };

  const RECORDER_MIME_TYPES = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];

  const pickRecorderOptions = (MediaRecorder, mimeType) => {
    if (typeof MediaRecorder?.isTypeSupported !== 'function') return mimeType ? { mimeType } : {};
    const candidates = mimeType ? [mimeType, ...RECORDER_MIME_TYPES] : RECORDER_MIME_TYPES;
    for (const type of candidates) {
      if (MediaRecorder.isTypeSupported(type)) return { mimeType: type };
    }
    return {};
  };

  const captureStreamFor = video => {
    if (typeof video.captureStream === 'function') return video.captureStream();
    if (typeof video.mozCaptureStream === 'function') return video.mozCaptureStream();
    return null;
  };

  const toBase64Url = bytes => {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };

  // TextEncoder is unavailable in some test environments (jsdom); fall back
  // to the legacy URI encoding trick so the module still works there.
  const encodeUtf8 = (value, env) => {
    const TextEncoderApi = env?.TextEncoder ?? (typeof TextEncoder !== 'undefined' ? TextEncoder : undefined);
    if (typeof TextEncoderApi === 'function') return new TextEncoderApi().encode(value);
    const binary = unescape(encodeURIComponent(value));
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  };

  const toBytes = value => {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    return null;
  };

  const parseKeyMaterial = value => {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const text = String(value ?? '').trim();
    const hex = text.startsWith('0x') || text.startsWith('0X') ? text.slice(2) : text;
    if (/^[0-9a-fA-F]+$/.test(hex) && hex.length % 2 === 0 && hex.length > 0) {
      return Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));
    }
    fail(`A Clear key or key ID is malformed: "${text.slice(0, 40)}".`, 'DRM_KEY');
  };

  const buildClearKeySet = (clearKeys, env) => {
    const entries = Object.entries(clearKeys).map(([kid, key]) => ({
      kty: 'oct',
      k: toBase64Url(parseKeyMaterial(key)),
      kid: toBase64Url(parseKeyMaterial(kid)),
    }));
    if (!entries.length) fail('The Clear key map has no entries.', 'DRM_KEY');
    return encodeUtf8(JSON.stringify({ keys: entries }), env);
  };

  const requestLicenseBytes = async (challenge, options, env) => {
    if (typeof options.licenseRequest === 'function') {
      const bytes = toBytes(await options.licenseRequest({ challenge, licenseUrl: options.licenseUrl || '', fetch: env.fetch }));
      if (!bytes) fail('The license request returned no usable license.', 'DRM_LICENSE');
      return bytes;
    }
    if (!options.licenseUrl) fail('This DRM stream needs a license URL. Set one in the popup or job.', 'DRM_LICENSE');
    if (typeof env.fetch !== 'function') fail('No fetch is available to request the DRM license.', 'DRM_LICENSE');
    const response = await env.fetch(options.licenseUrl, { method: 'POST', body: challenge, credentials: 'include' });
    if (!response || typeof response.arrayBuffer !== 'function') fail('The license response could not be read.', 'DRM_LICENSE');
    return new Uint8Array(await response.arrayBuffer());
  };

  const extensionForMime = mimeType => {
    const type = String(mimeType || '').split(';')[0].trim().toLowerCase();
    if (type === 'video/mp4') return 'mp4';
    if (type === 'video/ogg') return 'ogv';
    if (type === 'video/x-matroska') return 'mkv';
    return 'webm';
  };

  // Mirrors hls-core.js sanitizeOutputFilename, but the extension follows the
  // recorder's actual mime type instead of always being .mp4.
  const outputFilename = (value, mimeType) => {
    let name = (value ?? '').toString().split(/[\\/]/).pop() || '';
    name = name.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
    name = name.replace(/\.[a-z0-9]{1,10}$/i, '').replace(/\.+$/, '').slice(0, 150).trim();
    return `${name || 'video'}.${extensionForMime(mimeType)}`;
  };

  const saveCapturedContent = async (capture, options = {}) => {
    if (!capture?.blob) fail('There is no captured content to save.', 'DRM_INPUT');
    if (!options.downloads?.download) fail('Browser downloads are unavailable.', 'DRM_DOWNLOAD');
    const env = resolveEnvironment(options);
    const urlApi = env.URL || URL;
    const objectUrl = urlApi.createObjectURL(capture.blob);
    try {
      const downloadId = await options.downloads.download({ url: objectUrl, filename: capture.filename, saveAs: false });
      return { ...capture, saved: true, downloadId };
    } finally {
      urlApi.revokeObjectURL?.(objectUrl);
    }
  };

  const captureProtectedContent = async (options = {}) => {
    const env = resolveEnvironment(options);
    const video = options.video;
    if (!video || typeof video.play !== 'function' || typeof video.addEventListener !== 'function') {
      fail('A video element is required to capture DRM-protected content.', 'DRM_INPUT');
    }
    if (!options.mediaUrl) fail('A media URL is required to capture DRM-protected content.', 'DRM_INPUT');
    const signal = options.signal;
    const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    if (signal?.aborted) fail('Capture cancelled.', 'DRM_CANCELLED');
    if (!env.MediaRecorder) fail('This browser cannot record the captured output (MediaRecorder is unavailable).', 'DRM_CAPTURE');

    onStatus('Selecting a DRM key system…');
    const { keySystem, access } = await selectKeySystem(options);
    if (signal?.aborted) fail('Capture cancelled.', 'DRM_CANCELLED');
    onStatus(`Creating a ${labelForKeySystem(keySystem)} session…`);
    let mediaKeys;
    try { mediaKeys = await access.createMediaKeys(); }
    catch { fail('The DRM key system could not create media keys.', 'DRM_KEY_SYSTEM'); }
    if (!mediaKeys || typeof mediaKeys.createSession !== 'function') {
      fail('The DRM key system could not create media keys.', 'DRM_KEY_SYSTEM');
    }

    if (typeof video.setMediaKeys === 'function') video.setMediaKeys(mediaKeys);
    else video.mediaKeys = mediaKeys;

    const session = mediaKeys.createSession('temporary');
    const chunks = [];
    const tracked = [];
    const track = (target, type, handler) => {
      target.addEventListener(type, handler);
      tracked.push([target, type, handler]);
    };
    let finishCapture;
    const finished = new Promise((resolve, reject) => { finishCapture = { resolve, reject }; });
    // A rejection must stay observed even while playback is still starting.
    void finished.catch(() => {});
    let captureSettled = false;
    const settleCapture = error => {
      if (captureSettled) return;
      captureSettled = true;
      error ? finishCapture.reject(error) : finishCapture.resolve();
    };

    track(session, 'message', event => {
      const challenge = event?.message;
      void (async () => {
        try {
          if (!challenge) fail('The license challenge was empty.', 'DRM_LICENSE');
          const license = options.clearKeys
            ? buildClearKeySet(options.clearKeys, env)
            : await requestLicenseBytes(challenge, options, env);
          session.update(license);
        } catch (error) {
          settleCapture(error instanceof DrmError
            ? error
            : new DrmError(`The DRM license request failed. ${error?.message || ''}`, 'DRM_LICENSE'));
        }
      })();
    });
    track(session, 'keystatuschange', event => {
      const keystatus = event?.keystatus ?? event?.target?.keystatus;
      if (keystatus === 'internal-error') {
        settleCapture(new DrmError('The DRM key system reported an internal error.', 'DRM_KEY'));
      }
    });
    track(video, 'error', () => {
      settleCapture(new DrmError(video.error?.message || 'The protected stream could not be played.', 'DRM_PLAYBACK'));
    });
    track(video, 'timeupdate', () => {
      onProgress({ capturedSeconds: Number(video.currentTime) || 0, duration: Number(video.duration) || 0 });
    });
    track(video, 'ended', () => settleCapture(null));
    let requestGenerated = false;
    const generateRequest = (initDataType, initData) => {
      if (requestGenerated || !initData) return;
      requestGenerated = true;
      try { session.generateRequest(initDataType || 'cenc', initData); }
      catch { requestGenerated = false; }
    };
    if (options.initData) generateRequest(options.initDataType, options.initData);
    else {
      track(video, 'needkey', event => generateRequest(event?.initDataType, event?.initData));
      track(video, 'encrypted', event => generateRequest(event?.initDataType, event?.initData));
    }

    const onAbort = () => settleCapture(new DrmError('Capture cancelled.', 'DRM_CANCELLED'));
    signal?.addEventListener('abort', onAbort, { once: true });

    let recorder = null;
    let recorderStopped = false;
    const stopRecorder = () => {
      if (recorder && !recorderStopped) {
        recorderStopped = true;
        try { recorder.stop(); } catch { recorder.onstop?.(); }
      }
    };

    try {
      video.src = options.mediaUrl;
      const stream = captureStreamFor(video);
      if (!stream) fail('The video element cannot provide a capture stream.', 'DRM_CAPTURE');
      recorder = new env.MediaRecorder(stream, pickRecorderOptions(env.MediaRecorder, options.mimeType));
      recorder.ondataavailable = event => {
        const data = event?.data;
        if (data && data.size > 0) chunks.push(data);
      };
      const stopped = new Promise(resolve => {
        recorder.onstop = () => { recorderStopped = true; resolve(); };
      });
      try { recorder.start(); }
      catch { fail('The MediaRecorder could not start recording.', 'DRM_CAPTURE'); }
      onStatus('Recording the decrypted playback…');
      try {
        await video.play();
      } catch (error) {
        stopRecorder();
        fail(error?.name === 'NotAllowedError'
          ? 'Autoplay was blocked. Start the capture again from a click on this page.'
          : `Playback failed. ${error?.message || ''}`, 'DRM_PLAYBACK');
      }
      await finished;
      stopRecorder();
      await stopped;
      const blob = new Blob(chunks, { type: recorder.mimeType || 'video/webm' });
      const filename = outputFilename(options.filename, recorder.mimeType);
      const result = { blob, bytes: blob.size, filename, keySystem, mimeType: recorder.mimeType || '' };
      if (options.downloads?.download) {
        onStatus('Saving the captured file…');
        const urlApi = env.URL || URL;
        const objectUrl = urlApi.createObjectURL(blob);
        try {
          result.downloadId = await options.downloads.download({ url: objectUrl, filename, saveAs: false });
          result.saved = true;
        } finally {
          urlApi.revokeObjectURL?.(objectUrl);
        }
      }
      return result;
    } finally {
      for (const [target, type, handler] of tracked) target.removeEventListener(type, handler);
      signal?.removeEventListener('abort', onAbort);
      stopRecorder();
      session.close?.()?.catch?.(() => {});
    }
  };

  return {
    DrmError,
    KEY_SYSTEMS,
    labelForKeySystem,
    selectKeySystem,
    captureProtectedContent,
    saveCapturedContent,
    outputFilename,
  };
});
