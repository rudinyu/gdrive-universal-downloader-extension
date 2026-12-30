const fs = require('fs');
const path = require('path');
const vm = require('vm');

const pageSource = fs.readFileSync(path.join(__dirname, '../video-page.js'), 'utf8');
const pageHtml = fs.readFileSync(path.join(__dirname, '../video.html'), 'utf8');
const jobId = '123e4567-e89b-42d3-a456-426614174000';
const MP4 = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

const respond = ({ status = 200, type = 'video/mp4', chunks = [MP4], length, onRead } = {}) => {
  const queue = [...chunks];
  const headers = {
    'content-type': type,
    'content-length': length === undefined ? String(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)) : length,
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[name] ?? null },
    body: {
      cancel: jest.fn(async () => {}),
      getReader: () => ({
        read: async () => {
          onRead?.();
          return queue.length ? { done: false, value: queue.shift() } : { done: true };
        },
        cancel: jest.fn(async () => {}),
      }),
    },
  };
};

let restoreUrl = null;
const mount = ({ fetchImpl, items = [{ src: 'https://cdn.example/a.mp4', filename: 'a.mp4' }], downloadState = 'complete', job = {}, maxBytes = 1e9 }) => {
  document.body.innerHTML = pageHtml.slice(pageHtml.indexOf('<main>'), pageHtml.indexOf('</main>') + 7);
  const listeners = new Set();
  const written = [];
  const storage = {
    getJob: jest.fn(async () => ({ id: jobId, mode: 'video', items, referer: 'https://site.example/', ...job })),
    putJob: jest.fn(async () => {}),
    updateJob: jest.fn(async () => {}),
    deleteJob: jest.fn(async () => {}),
    createOutput: jest.fn(async () => { written.length = 0; return { kind: 'idb', maxBytes }; }),
    appendOutputChunk: jest.fn(async (_id, _offset, bytes) => { written.push({ data: bytes }); }),
    finishOutput: jest.fn(async () => ({ kind: 'idb', chunks: written })),
  };
  const platform = {
    storage,
    network: { fetch: jest.fn(fetchImpl) },
    tabs: { getCurrentId: jest.fn(async () => 42) },
    rules: {
      available: true,
      getSessionRules: jest.fn(async () => []),
      addSessionRules: jest.fn(async () => {}),
      removeSessionRules: jest.fn(async () => {}),
    },
    lifecycle: { onPageClose: jest.fn() },
    downloads: {
      // The state event fires before download() resolves, as it can for small files.
      download: jest.fn(async () => {
        listeners.forEach(listener => listener({ id: 7, state: { current: downloadState } }));
        return 7;
      }),
      cancel: jest.fn(async () => {}),
      onChanged: { addListener: l => listeners.add(l), removeListener: l => listeners.delete(l) },
    },
  };
  const previous = [URL.createObjectURL, URL.revokeObjectURL];
  restoreUrl = () => { [URL.createObjectURL, URL.revokeObjectURL] = previous; };
  URL.createObjectURL = jest.fn(() => 'blob:video');
  URL.revokeObjectURL = jest.fn();
  window.GUDHlsPlatform = platform;
  vm.runInNewContext(pageSource, {
    window, document, URL, URLSearchParams, AbortController, Blob, Uint8Array,
    setTimeout, clearTimeout, setInterval, clearInterval,
    location: { search: `?job=${jobId}` },
  });
  return { platform, storage };
};

const text = id => document.getElementById(id).textContent;
const settled = async () => {
  for (let i = 0; i < 100; i++) {
    if (document.getElementById('cancelBtn').classList.contains('hidden')) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error('The video page did not settle.');
};

afterEach(() => {
  restoreUrl?.();
  restoreUrl = null;
  delete window.GUDHlsPlatform;
  document.body.innerHTML = '';
});

test('fetches with the source page Referer, saves the file and removes the rule', async () => {
  const { platform, storage } = mount({ fetchImpl: async () => respond() });
  await settled();

  const [rule] = platform.rules.addSessionRules.mock.calls[0][0];
  expect(rule.action.requestHeaders).toEqual([{ header: 'Referer', operation: 'set', value: 'https://site.example/' }]);
  expect(rule.condition).toEqual({ tabIds: [42], resourceTypes: ['xmlhttprequest'] });
  expect(platform.rules.removeSessionRules).toHaveBeenCalledWith([rule.id]);
  expect(platform.downloads.download).toHaveBeenCalledWith({ url: 'blob:video', filename: 'a.mp4', saveAs: false });
  expect(text('status')).toBe('1 of 1 saved.');
  expect(storage.deleteJob).toHaveBeenLastCalledWith(jobId);
});

test('reports HTTP 403 without saving, then retries', async () => {
  let status = 403;
  const { platform } = mount({ fetchImpl: async () => respond({ status, type: 'text/html' }) });
  await settled();
  expect(text('items')).toContain('HTTP 403');
  expect(text('status')).toBe('0 of 1 saved.');
  expect(platform.downloads.download).not.toHaveBeenCalled();

  platform.network.fetch.mockImplementation(async () => respond());
  document.getElementById('retryBtn').click();
  await settled();
  expect(text('status')).toBe('1 of 1 saved.');
});

const bytesOf = value => Uint8Array.from(value, char => char.charCodeAt(0));
test.each([
  ['an HTML content type', { type: 'text/html; charset=UTF-8' }, 'text/html instead of a video'],
  ['HTML labelled as video', { chunks: [bytesOf('<!DOCTYPE html>denied')] }, 'web page or error message'],
  ['a playlist labelled as video', { chunks: [bytesOf('#EXTM3U\n')] }, 'streaming playlist'],
  ['an empty body', { chunks: [], length: null }, 'empty file'],
  ['a truncated body', { length: '999' }, 'before the whole video arrived'],
])('rejects %s', async (_name, response, message) => {
  const { platform } = mount({ fetchImpl: async () => respond(response) });
  await settled();
  expect(text('items')).toContain(message);
  expect(platform.downloads.download).not.toHaveBeenCalled();
});

test('rejects a file larger than browser storage before reading it', async () => {
  const { storage } = mount({ fetchImpl: async () => respond(), maxBytes: 5 });
  await settled();
  expect(text('items')).toContain('browser storage limit');
  expect(storage.appendOutputChunk).not.toHaveBeenCalled();
});

test('retries without credentials only when the browser rejects the fetch', async () => {
  const { platform } = mount({
    fetchImpl: async (_url, options) => {
      if (options.credentials === 'include') throw new TypeError('Failed to fetch');
      return respond();
    },
  });
  await settled();
  expect(platform.network.fetch.mock.calls.map(call => call[1].credentials)).toEqual(['include', 'omit']);
  expect(text('status')).toBe('1 of 1 saved.');
});

test('continues with the remaining files after one fails', async () => {
  const { platform } = mount({
    items: [{ src: 'https://cdn.example/a.mp4', filename: 'a.mp4' }, { src: 'https://cdn.example/b.mp4', filename: 'b.mp4' }],
    fetchImpl: async url => respond(url.endsWith('a.mp4') ? { status: 404 } : {}),
  });
  await settled();
  expect(text('status')).toBe('1 of 2 saved.');
  expect(platform.downloads.download).toHaveBeenCalledTimes(1);
});

test('cancelling stops the queue', async () => {
  const { platform } = mount({
    items: [{ src: 'https://cdn.example/a.mp4', filename: 'a.mp4' }, { src: 'https://cdn.example/b.mp4', filename: 'b.mp4' }],
    fetchImpl: async () => respond({ onRead: () => document.getElementById('cancelBtn').click() }),
  });
  await settled();
  expect(platform.network.fetch).toHaveBeenCalledTimes(1);
  expect(platform.downloads.download).not.toHaveBeenCalled();
  expect(text('status')).toContain('Download cancelled');
});

test('does not report success when the browser interrupts the save', async () => {
  mount({ fetchImpl: async () => respond(), downloadState: 'interrupted' });
  await settled();
  expect(text('items')).toContain('could not save the file');
  expect(text('status')).toBe('0 of 1 saved.');
});

test('refuses jobs that are not video jobs', async () => {
  const { platform } = mount({ fetchImpl: async () => respond(), job: { mode: 'dash' } });
  await settled();
  expect(text('status')).toContain('was not found');
  expect(platform.network.fetch).not.toHaveBeenCalled();
});

describe('openVideoJob', () => {
  const { openVideoJob } = require('../popup.js');
  const previousCrypto = global.crypto;
  beforeAll(() => { Object.defineProperty(global, 'crypto', { configurable: true, value: { randomUUID: () => jobId } }); });
  afterAll(() => { Object.defineProperty(global, 'crypto', { configurable: true, value: previousCrypto }); });

  const setup = createExtensionPage => {
    window.GUDHlsPlatform = { storage: { putJob: jest.fn(async () => {}), deleteJob: jest.fn(async () => {}) }, tabs: { createExtensionPage } };
    return window.GUDHlsPlatform;
  };

  test('stores the job and keeps video URLs out of the tab address', async () => {
    const platform = setup(jest.fn(async () => {}));
    await openVideoJob([{ src: 'https://cdn.example/a.mp4?token=x', filename: '../a.mp4', type: 'video' }]);
    expect(platform.storage.putJob).toHaveBeenCalledWith(expect.objectContaining({
      id: jobId, mode: 'video', items: [{ src: 'https://cdn.example/a.mp4?token=x', filename: 'a.mp4' }],
    }));
    expect(platform.tabs.createExtensionPage).toHaveBeenCalledWith(`video.html?job=${jobId}`);
  });

  test('removes the job when the tab cannot open', async () => {
    const platform = setup(jest.fn(async () => { throw new Error('no tab'); }));
    await expect(openVideoJob([{ src: 'https://cdn.example/a.mp4', filename: 'a.mp4' }])).rejects.toThrow('no tab');
    expect(platform.storage.deleteJob).toHaveBeenCalledWith(jobId);
  });
});
