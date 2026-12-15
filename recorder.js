// Page-player capture for DASH (MPD) jobs. Chrome's native <video> plays
// .m3u8 but not .mpd, and the extension vendors no DASH muxer, while a DASH
// page's own MSE player already handles DASH + EME + decryption. So the
// extension records that player's decrypted output in real time through
// captureStream() + MediaRecorder — the same UX as drm.js
// captureProtectedContent. Mirrors the drm.js UMD pattern so the module
// works both as a content script and in Jest (CommonJS).
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.GUDRecorder = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Probe order matches drm.js RECORDER_MIME_TYPES: best VP9/Opus first,
  // then VP8/Opus, plain WebM, and MP4 last for browsers without WebM.
  const RECORDER_MIME_TYPES = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];

  const pickRecorderOptions = (MediaRecorderApi, mimeType) => {
    if (typeof MediaRecorderApi?.isTypeSupported !== 'function') return mimeType ? { mimeType } : {};
    const candidates = mimeType ? [mimeType, ...RECORDER_MIME_TYPES] : RECORDER_MIME_TYPES;
    for (const type of candidates) {
      if (MediaRecorderApi.isTypeSupported(type)) return { mimeType: type };
    }
    return {};
  };

  const captureStreamFor = video => {
    if (typeof video.captureStream === 'function') return video.captureStream();
    if (typeof video.mozCaptureStream === 'function') return video.mozCaptureStream();
    return null;
  };

  // Active recordings keyed by job ID. A Map keeps cancel/complete lookups
  // O(1) and lets a re-start replace the previous session cleanly.
  const sessions = new Map();

  const stopRecorder = session => {
    if (session.recorder && !session.recorderStopped) {
      session.recorderStopped = true;
      try { session.recorder.stop(); } catch { session.recorder.onstop?.(); }
    }
  };

  const notify = (chromeApi, message) => {
    try { chromeApi?.runtime?.sendMessage?.(message)?.catch?.(() => {}); }
    catch { /* the extension tab may be gone; recorder messages are best-effort */ }
  };

  const selectVideo = environment => {
    const doc = environment?.document ?? (typeof document !== 'undefined' ? document : undefined);
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const videos = [...doc.querySelectorAll('video')];
    if (!videos.length) return null;
    // Prefer the largest video: DASH pages often keep hidden preview or
    // trailer players in the DOM next to the main player.
    const sized = videos
      .map(video => ({ video, area: (video.videoWidth || 0) * (video.videoHeight || 0) }))
      .filter(entry => entry.area > 0)
      .sort((a, b) => b.area - a.area);
    if (sized.length) return sized[0].video;
    return videos.find(video => video.src || video.currentSrc) || null;
  };

  const startRecording = (jobId, chromeApi, sendResponse, environment = {}) => {
    const video = selectVideo(environment);
    if (!video) {
      sendResponse?.({ error: 'no-video' });
      return false;
    }

    // A re-start replaces any earlier session for this job so timers and
    // listeners never accumulate.
    const previous = sessions.get(jobId);
    if (previous) {
      previous.cancelled = true;
      stopRecorder(previous);
    }

    const chunks = [];
    const session = {
      jobId,
      video,
      recorder: null,
      recorderStopped: false,
      progressTimer: null,
      settled: false,
      cancelled: false,
    };
    sessions.set(jobId, session);

    const settle = (kind, payload) => {
      if (session.settled) return;
      session.settled = true;
      if (session.progressTimer !== null) clearInterval(session.progressTimer);
      session.progressTimer = null;
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
      sessions.delete(jobId);
      notify(chromeApi, { gudRecorder: kind, jobId, ...(payload || {}) });
    };

    const finishRecording = () => {
      const mimeType = session.recorder?.mimeType || 'video/webm';
      settle('complete', { blob: new Blob(chunks, { type: mimeType }), mimeType });
    };

    const onEnded = () => {
      stopRecorder(session);
      // The recorder's onstop assembles the final Blob and settles the job;
      // stopRecorder may fire onstop synchronously or asynchronously.
    };

    const onError = () => {
      settle('failed', { message: video.error?.message || 'The video element reported a playback error.' });
      stopRecorder(session);
    };

    const stream = captureStreamFor(video);
    if (!stream) {
      settle('failed', { message: 'The video element cannot provide a capture stream.' });
      sendResponse?.({ error: 'no-capture-stream' });
      return false;
    }

    let recorder = null;
    try {
      const MediaRecorderApi = environment?.MediaRecorder ?? (typeof MediaRecorder !== 'undefined' ? MediaRecorder : undefined);
      recorder = new MediaRecorderApi(stream, pickRecorderOptions(MediaRecorderApi, null));
      session.recorder = recorder;
      recorder.ondataavailable = event => {
        const data = event?.data;
        if (data && data.size > 0) chunks.push(data);
      };
      recorder.onstop = () => {
        if (session.cancelled) settle('cancelled');
        else finishRecording();
      };
      try { recorder.start(); }
      catch { throw new Error('The MediaRecorder could not start recording.'); }
    } catch (error) {
      stopRecorder(session);
      settle('failed', { message: error?.message || 'The MediaRecorder could not start recording.' });
      sendResponse?.({ error: 'recorder-failed', message: error?.message || '' });
      return false;
    }

    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);

    session.progressTimer = setInterval(() => {
      const capturedSeconds = Number(video.currentTime) || 0;
      const duration = Number(video.duration);
      notify(chromeApi, {
        gudRecorder: 'progress',
        jobId,
        capturedSeconds,
        // Live streams report Infinity/NaN durations; 0 lets the UI fall back
        // to a plain "recording" label instead of a broken percentage.
        duration: Number.isFinite(duration) ? duration : 0,
      });
    }, 1000);

    video.currentTime = 0;
    Promise.resolve(video.play())
      .then(() => { sendResponse?.({ started: true }); })
      .catch(error => {
        const notAllowed = error?.name === 'NotAllowedError';
        const message = notAllowed
          ? 'Autoplay was blocked. Press play on the video page, then start again.'
          : `Playback failed. ${error?.message || ''}`;
        // Settle before stopping: stopRecorder may fire onstop synchronously,
        // and finishRecording must not win the race against the failure.
        settle('failed', { message });
        stopRecorder(session);
        sendResponse?.({ error: notAllowed ? 'autoplay-blocked' : 'play-failed', message });
      });

    return true;
  };

  const cancelRecording = (jobId, chromeApi, sendResponse) => {
    const session = sessions.get(jobId);
    if (!session) {
      sendResponse?.({ error: 'unknown-job' });
      return false;
    }
    session.cancelled = true;
    stopRecorder(session);
    sendResponse?.({ cancelled: true });
    return false;
  };

  const handleStartMessage = (message, sendResponse, chromeApi, environment) => {
    if (!message || typeof message !== 'object') return false;
    if (message.gudRecorder === 'start' && typeof message.jobId === 'string') {
      return startRecording(message.jobId, chromeApi, sendResponse, environment);
    }
    if (message.gudRecorder === 'cancel' && typeof message.jobId === 'string') {
      return cancelRecording(message.jobId, chromeApi, sendResponse);
    }
    return false;
  };

  const install = (chromeApi, environment = {}) => {
    chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) =>
      handleStartMessage(message, sendResponse, chromeApi, environment));
  };

  // Auto-install only where the runtime message API exists (content script
  // and extension page). Jest's chrome mock has no onMessage, so tests drive
  // the exports directly.
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
    install(chrome);
  }

  return {
    RECORDER_MIME_TYPES,
    startRecording,
    cancelRecording,
    handleStartMessage,
    install,
  };
});
