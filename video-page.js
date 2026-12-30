// Downloads directly linked, unprotected video files in a durable extension tab.
// A cross-origin <a download> click navigates to the file instead of saving it,
// and the browser's standalone player then re-requests it with a Referer that
// hotlink-protected CDNs reject. Fetching here keeps the source page's Referer.
(function () {
  'use strict';

  const Platform = window.GUDHlsPlatform;
  const Storage = Platform?.storage;
  const itemList = document.getElementById('items');
  const progress = document.getElementById('progress');
  const cancelBtn = document.getElementById('cancelBtn');
  const retryBtn = document.getElementById('retryBtn');
  const status = document.getElementById('status');
  const jobId = new URLSearchParams(location.search).get('job') || '';

  const STALL_TIMEOUT_MS = 30 * 1000;
  const SAVE_TIMEOUT_MS = 30 * 60 * 1000;
  const HEARTBEAT_MS = 60 * 1000;
  const WRITE_BYTES = 1024 * 1024;

  class VideoError extends Error {}
  let job = null;
  let entries = [];
  let controller = null;
  let ruleId = null;

  const setStatus = (message, kind = '') => {
    status.textContent = message;
    status.className = kind;
  };
  const formatMB = bytes => `${(bytes / 1048576).toFixed(1)} MB`;
  const assertNotCancelled = signal => {
    if (signal.aborted) throw new VideoError('Download cancelled.');
  };

  const addRefererRule = async () => {
    if (!job.referer || !Platform.rules.available) return;
    try {
      const tabId = await Platform.tabs.getCurrentId();
      if (!Number.isInteger(tabId)) return;
      const used = new Set((await Platform.rules.getSessionRules() || []).map(rule => rule.id));
      let id = 500000 + Math.floor(Math.random() * 400000);
      while (used.has(id)) id++;
      // Scoped to this tab rather than one host, so redirects keep the Referer
      // exactly as they do when the page's own player loads the file.
      await Platform.rules.addSessionRules([{
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: job.referer }] },
        condition: { tabIds: [tabId], resourceTypes: ['xmlhttprequest'] },
      }]);
      ruleId = id;
    } catch { /* Sites without hotlink protection still work. */ }
  };

  const removeRefererRule = async () => {
    if (ruleId === null) return;
    const id = ruleId;
    ruleId = null;
    try { await Platform.rules.removeSessionRules([id]); } catch { /* best effort */ }
  };

  const request = async (url, signal) => {
    const options = { credentials: 'include', signal };
    try {
      return await Platform.network.fetch(url, options);
    } catch (error) {
      if (signal.aborted || error?.name !== 'TypeError') throw error;
      // CDNs answering "Access-Control-Allow-Origin: *" reject credentials.
      return Platform.network.fetch(url, { ...options, credentials: 'omit' });
    }
  };

  const assertVideoType = contentType => {
    const type = contentType.split(';')[0].trim().toLowerCase();
    if (/mpegurl|dash\+xml/.test(type)) throw new VideoError('The server returned a streaming playlist, not a video file.');
    if (type.startsWith('text/') || type.startsWith('image/') || /(?:json|xml|javascript)$/.test(type)) {
      throw new VideoError(`The server returned ${type} instead of a video.`);
    }
    return type;
  };

  // Some servers label error pages as video/mp4, so check the content as well.
  const assertVideoContent = bytes => {
    const head = String.fromCharCode(...bytes.subarray(0, 64)).replace(/^\u00ef\u00bb\u00bf/, '').trimStart();
    if (head.startsWith('#EXTM3U')) throw new VideoError('The server returned a streaming playlist, not a video file.');
    if (/^(?:<|\{")/.test(head)) throw new VideoError('The server returned a web page or error message instead of a video.');
  };

  const joinChunks = (chunks, length) => {
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  };

  const save = async (blob, filename, signal) => {
    const url = URL.createObjectURL(blob);
    const early = new Map();
    let id = null;
    let settle;
    const ended = new Promise(resolve => { settle = resolve; });
    const onChanged = delta => {
      const state = delta.state?.current;
      if (state !== 'complete' && state !== 'interrupted') return;
      if (delta.id === id) settle(state);
      else early.set(delta.id, state);
    };
    const onAbort = () => {
      if (id !== null) Platform.downloads.cancel(id).catch(() => {});
      settle('cancelled');
    };
    const timer = setTimeout(() => settle('timeout'), SAVE_TIMEOUT_MS);
    Platform.downloads.onChanged.addListener(onChanged);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      id = await Platform.downloads.download({ url, filename, saveAs: false });
      if (signal.aborted) onAbort();
      if (early.has(id)) settle(early.get(id));
      const state = await ended;
      assertNotCancelled(signal);
      if (state !== 'complete') throw new VideoError('The browser could not save the file.');
    } finally {
      clearTimeout(timer);
      Platform.downloads.onChanged.removeListener(onChanged);
      signal.removeEventListener('abort', onAbort);
      URL.revokeObjectURL(url);
    }
  };

  const downloadItem = async (entry, signal) => {
    // A separate controller lets a stalled connection fail without cancelling
    // the remaining files.
    const transfer = new AbortController();
    const abortTransfer = () => transfer.abort();
    signal.addEventListener('abort', abortTransfer, { once: true });
    let stalled = false;
    let timer = null;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { stalled = true; transfer.abort(); }, STALL_TIMEOUT_MS);
    };
    let reader = null;
    try {
      // Drops the previous file's output, including IndexedDB chunks.
      await Storage.deleteJob(jobId);
      await Storage.putJob({ ...job, status: 'running' });
      assertNotCancelled(signal);
      touch();
      const response = await request(entry.item.src, transfer.signal);
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        throw new VideoError(response.status === 403
          ? 'The server refused access (HTTP 403). The link may have expired, or the site may block downloads.'
          : `The server returned HTTP ${response.status}.`);
      }
      const type = assertVideoType(response.headers.get('content-type') || '');
      const declared = response.headers.get('content-encoding') ? 0 : Number(response.headers.get('content-length')) || 0;
      const output = await Storage.createOutput(jobId);
      const tooLarge = () => new VideoError(`The video is larger than the ${formatMB(output.maxBytes)} browser storage limit.`);
      if (declared > output.maxBytes) throw tooLarge();

      reader = response.body.getReader();
      let chunks = [];
      let buffered = 0;
      let written = 0;
      const flush = async () => {
        if (!buffered) return;
        const bytes = joinChunks(chunks, buffered);
        if (written === 0) assertVideoContent(bytes);
        if (written + buffered > output.maxBytes) throw tooLarge();
        clearTimeout(timer); // Slow disks are not network stalls.
        await Storage.appendOutputChunk(jobId, written, bytes);
        touch();
        written += buffered;
        chunks = [];
        buffered = 0;
      };
      while (true) {
        const { done, value } = await reader.read();
        assertNotCancelled(signal);
        if (done) break;
        touch();
        chunks.push(value);
        buffered += value.byteLength;
        if (buffered >= WRITE_BYTES) await flush();
        const received = written + buffered;
        if (declared) progress.value = Math.min(100, Math.floor((received / declared) * 100));
        entry.show(`${formatMB(received)}${declared ? ` / ${formatMB(declared)}` : ''}`);
      }
      await flush();
      clearTimeout(timer);
      if (!written) throw new VideoError('The server returned an empty file.');
      if (declared && written !== declared) throw new VideoError('The connection closed before the whole video arrived.');

      const finished = await Storage.finishOutput(jobId);
      assertNotCancelled(signal);
      const mime = type || 'application/octet-stream';
      const blob = finished.kind === 'opfs'
        ? finished.file.slice(0, finished.file.size, mime)
        : new Blob(finished.chunks.map(chunk => chunk.data), { type: mime });
      entry.show('Saving…');
      await save(blob, entry.item.filename, signal);
      entry.done = true;
      entry.show(`Saved · ${formatMB(written)}`, 'ok');
    } catch (error) {
      reader?.cancel().catch(() => {});
      transfer.abort();
      if (signal.aborted) throw new VideoError('Download cancelled.');
      if (stalled) throw new VideoError('No data arrived for 30 seconds.');
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abortTransfer);
    }
  };

  const describeError = error => {
    if (error instanceof VideoError || /^HLS_(?:QUOTA|STORAGE|LIMIT)$/.test(error?.code || '')) return error.message;
    return 'The download failed. Check the connection and that the link is still available.';
  };

  const run = async () => {
    if (controller) return;
    controller = new AbortController();
    const { signal } = controller;
    cancelBtn.disabled = false;
    cancelBtn.classList.remove('hidden');
    retryBtn.classList.add('hidden');
    const heartbeat = setInterval(() => {
      void Storage.updateJob(jobId, { heartbeatAt: Date.now() }).catch(() => {});
    }, HEARTBEAT_MS);
    try {
      await addRefererRule();
      for (const entry of entries) {
        if (entry.done || signal.aborted) continue;
        progress.value = 0;
        setStatus(`Downloading ${entry.item.filename}…`);
        try { await downloadItem(entry, signal); }
        catch (error) { entry.show(describeError(error), 'error'); }
      }
    } finally {
      clearInterval(heartbeat);
      await removeRefererRule();
      // The in-memory job is enough for Retry; drop URLs and partial output.
      await Storage.deleteJob(jobId).catch(() => {});
      const saved = entries.filter(entry => entry.done).length;
      const complete = saved === entries.length;
      setStatus(signal.aborted && !complete
        ? `Download cancelled. ${saved} of ${entries.length} saved.`
        : `${saved} of ${entries.length} saved.`, complete ? 'ok' : 'error');
      cancelBtn.classList.add('hidden');
      retryBtn.classList.toggle('hidden', complete);
      controller = null;
    }
  };

  const load = async () => {
    if (!Storage) throw new VideoError('Extension storage is unavailable.');
    if (!/^[0-9a-f-]{30,40}$/i.test(jobId)) throw new VideoError('This download link is invalid.');
    job = await Storage.getJob(jobId);
    const items = job?.mode === 'video' && Array.isArray(job.items) ? job.items : [];
    if (!items.length) throw new VideoError('This download was not found. Start it again from the extension popup.');
    entries = items.map(item => {
      const row = document.createElement('li');
      const name = document.createElement('div');
      const result = document.createElement('div');
      name.textContent = item.filename;
      row.append(name, result);
      itemList.append(row);
      const show = (message, kind = '') => {
        result.textContent = message;
        result.className = `result ${kind}`.trim();
      };
      show('Waiting');
      return { item, show, done: false };
    });
    await run();
  };

  cancelBtn.addEventListener('click', () => {
    cancelBtn.disabled = true;
    controller?.abort();
  });
  retryBtn.addEventListener('click', () => { void run(); });
  Platform?.lifecycle.onPageClose(() => {
    controller?.abort();
    void removeRefererRule();
    void Storage?.deleteJob(jobId).catch(() => {});
  });

  load().catch(error => {
    setStatus(describeError(error), 'error');
    cancelBtn.classList.add('hidden');
  });
})();
