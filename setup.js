const DEFAULT_PBKDF2_ITERATIONS = 100000;

function encode(bytes) {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('Invalid base64url');
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

async function passwordKey(password, salt, iterations = DEFAULT_PBKDF2_ITERATIONS) {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
}

const loginForm = document.getElementById('login-form');
const passwordInput = document.getElementById('password');
const unlockButton = document.getElementById('unlock');
const status = document.getElementById('status');
const installTip = document.getElementById('install-tip');

const releaseUrl = new URL('./release.json', import.meta.url);
const revisionUrl = new URL('./revision.json', import.meta.url);
const releaseCache = 'wavebox-iphone-release-v2';
const AUTH_STORAGE_KEY = 'wavebox-iphone-pass-v2';
const AUTH_COOKIE_NAME = 'wavebox_auth';

function readCookie(name) {
  try {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : '';
  } catch {
    return '';
  }
}

function writeCookie(name, value) {
  try {
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax${secure}`;
  } catch {}
}

function clearCookie(name) {
  try {
    document.cookie = `${name}=; path=/; max-age=0; SameSite=Lax`;
  } catch {}
}

function openAuthDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('wavebox-iphone-device-v1', 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('keys')) {
        request.result.createObjectStore('keys');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function loadSavedPassword() {
  try {
    const fromLs = localStorage.getItem(AUTH_STORAGE_KEY);
    if (fromLs) return fromLs;
  } catch {}
  const fromCookie = readCookie(AUTH_COOKIE_NAME);
  if (fromCookie) return fromCookie;
  try {
    const db = await openAuthDb();
    return await new Promise((resolve, reject) => {
      const req = db.transaction('keys').objectStore('keys').get('pass-v2');
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : '');
      req.onerror = () => reject(req.error);
    });
  } catch {
    return '';
  }
}

async function savePassword(password) {
  try { localStorage.setItem(AUTH_STORAGE_KEY, password); } catch {}
  writeCookie(AUTH_COOKIE_NAME, password);
  try {
    const db = await openAuthDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('keys', 'readwrite');
      tx.objectStore('keys').put(password, 'pass-v2');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  } catch {}
}

async function clearSavedPassword() {
  try { localStorage.removeItem(AUTH_STORAGE_KEY); } catch {}
  clearCookie(AUTH_COOKIE_NAME);
  try {
    const db = await openAuthDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('keys', 'readwrite');
      tx.objectStore('keys').delete('pass-v2');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  } catch {}
}

async function timedFetch(url, wait) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), wait);
  try {
    return await fetch(url, { cache: 'no-store', signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function retrieveRelease() {
  const cache = await caches.open(releaseCache).catch(() => null);
  const cached = await cache?.match(releaseUrl).catch(() => null);
  const fallback = cached ? { response: cached, cache, fromCache: true } : null;
  if (fallback && !navigator.onLine) return fallback;

  try {
    const probe = new URL(revisionUrl);
    probe.searchParams.set('t', String(Date.now()));
    const revisionResponse = await timedFetch(probe, 6000);
    const revision = revisionResponse.ok ? await revisionResponse.json() : null;
    const digest = /^[\w-]{43}$/.test(revision?.sha256) ? revision.sha256 : null;
    const previousRevision = await cache?.match(revisionUrl);
    if (fallback && (!digest || digest === (await previousRevision?.json())?.sha256)) return fallback;

    const onlineUrl = new URL(releaseUrl);
    onlineUrl.searchParams.set('v', digest || String(Date.now()));
    const response = await timedFetch(onlineUrl, 25000);
    if (!response.ok) return fallback;
    if (digest) {
      const contents = await response.clone().arrayBuffer();
      const actual = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', contents)));
      if (actual !== digest) return fallback;
    }
    return { response, cache, revision: digest ? revision : null };
  } catch {
    return fallback;
  }
}

async function renderPlayer(payload) {
  const markup = document.createElement('template');
  markup.innerHTML = payload.html;
  const style = document.createElement('style');
  style.textContent = payload.css;
  document.getElementById('setup-style').replaceWith(style);
  document.body.replaceChildren(markup.content);

  const scriptUrl = URL.createObjectURL(new Blob([payload.script], { type: 'text/javascript' }));
  const script = document.createElement('script');
  script.src = scriptUrl;
  try {
    await new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = () => reject(new Error('Не удалось запустить плеер.'));
      document.body.append(script);
    });
  } finally {
    URL.revokeObjectURL(scriptUrl);
  }
}

async function decodePayloadBytes(buffer, encoding) {
  if (encoding === 'gzip') {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('Браузер не поддерживает распаковку выпуска.');
    }
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }
  return new TextDecoder().decode(buffer);
}

async function tryDecrypt(release, candidates) {
  const salt = decode(release.salt);
  const iv = decode(release.iv);
  const ciphertext = decode(release.ciphertext);
  const iterations = release.iterations || DEFAULT_PBKDF2_ITERATIONS;
  for (const pass of candidates) {
    try {
      const key = await passwordKey(pass, salt, iterations);
      const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
      return { decrypted, password: pass };
    } catch {}
  }
  return null;
}

async function unlockWithPassword(password, { silent = false } = {}) {
  unlockButton.disabled = true;
  passwordInput.disabled = true;
  status.textContent = silent ? 'Вхожу в Wavebox…' : 'Проверяю пароль…';
  try {
    const entry = await retrieveRelease();
    if (!entry) {
      status.textContent = 'Не удалось загрузить выпуск. Проверь интернет и попробуй ещё раз.';
      return false;
    }

    const release = await entry.response.clone().json();
    if (release.version !== 2 || release.auth !== 'password') {
      status.textContent = 'Старый кэш. Обнови страницу и попробуй ещё раз.';
      return false;
    }

    const candidates = [...new Set([password, password.trim(), password.trim().toLowerCase()].filter(Boolean))];
    const result = await tryDecrypt(release, candidates);
    if (!result) {
      if (silent) {
        await clearSavedPassword();
        status.textContent = 'Введи пароль для входа.';
      } else {
        status.textContent = 'Неверный пароль. Попробуй ещё раз.';
      }
      return false;
    }

    const payload = JSON.parse(await decodePayloadBytes(result.decrypted, release.encoding));
    if (![payload.html, payload.css, payload.script].every(value => typeof value === 'string' && value)) {
      throw new Error('Повреждён выпуск Wavebox.');
    }

    await savePassword(result.password);

    let offlineReady = Boolean(entry.fromCache);
    try {
      if (entry.cache && !entry.fromCache) {
        await entry.cache.delete(revisionUrl);
        await entry.cache.put(releaseUrl, entry.response);
        offlineReady = true;
        if (entry.revision) await entry.cache.put(revisionUrl, Response.json(entry.revision));
      }
    } catch {}

    globalThis.__WAVEBOX_OFFLINE_READY__ = offlineReady;
    await renderPlayer(payload);
    return true;
  } catch (err) {
    status.textContent = `Ошибка запуска: ${err?.message || 'проверь интернет и попробуй ещё раз.'}`;
    return false;
  } finally {
    unlockButton.disabled = false;
    passwordInput.disabled = false;
  }
}

loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  const value = passwordInput.value;
  if (!value) return;
  const ok = await unlockWithPassword(value);
  if (!ok) passwordInput.focus();
});

async function initialize() {
  const isStandalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  if (!isStandalone && installTip) installTip.hidden = false;
  navigator.serviceWorker?.register('./sw.js').catch(() => {});

  // Drop stale v1 release cache so iPhones upgrading from v5 never read an incompatible release.json.
  caches.delete('wavebox-iphone-release-v1').catch(() => {});

  const saved = await loadSavedPassword();
  if (saved) {
    const ok = await unlockWithPassword(saved, { silent: true });
    if (ok) return;
  }
  passwordInput.focus();
}

initialize().catch(() => {
  status.textContent = 'Введи пароль для входа.';
});
