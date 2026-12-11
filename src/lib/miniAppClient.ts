import WebApp from '@twa-dev/sdk';

const TG_INIT_CACHE_KEY = 'edil_tg_init_data_v1';
const TAB_TESTER_ID_KEY = 'edil_tab_tester_id_v1';
const PREVIEW_ROLE_CACHE_KEY = 'edil_preview_meta_v1';

let inMemoryInitData = '';

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        initData?: string;
        ready?: () => void;
        expand?: () => void;
      };
    };
  }
}

function extractTelegramInitDataFromRuntime(): string {
  try {
    const nativeInit = window.Telegram?.WebApp?.initData?.trim();
    if (nativeInit) {
      window.Telegram?.WebApp?.ready?.();
      window.Telegram?.WebApp?.expand?.();
      window.sessionStorage.setItem(TG_INIT_CACHE_KEY, nativeInit);
      return nativeInit;
    }
  } catch {
    // Ignore window.Telegram access errors outside Telegram
  }

  try {
    if (WebApp.initData && WebApp.initData.trim().length > 0) {
      WebApp.ready();
      WebApp.expand();
      const sdkInit = WebApp.initData.trim();
      window.sessionStorage.setItem(TG_INIT_CACHE_KEY, sdkInit);
      return sdkInit;
    }
  } catch {
    // Running outside Telegram client
  }

  try {
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const searchParams = new URLSearchParams(window.location.search);
    const fromUrl =
      hashParams.get('tgWebAppData') ?? searchParams.get('tgWebAppData') ?? '';
    if (fromUrl.trim().length > 0) {
      window.sessionStorage.setItem(TG_INIT_CACHE_KEY, fromUrl.trim());
      return fromUrl.trim();
    }

    const tgParamsRaw = window.sessionStorage.getItem('__telegram__initParams');
    if (tgParamsRaw) {
      const parsed = JSON.parse(tgParamsRaw) as { tgWebAppData?: string };
      if (parsed.tgWebAppData && parsed.tgWebAppData.trim().length > 0) {
        window.sessionStorage.setItem(TG_INIT_CACHE_KEY, parsed.tgWebAppData.trim());
        return parsed.tgWebAppData.trim();
      }
    }

    const cached = window.sessionStorage.getItem(TG_INIT_CACHE_KEY);
    if (cached && cached.trim().length > 0) {
      return cached.trim();
    }
  } catch {
    // Storage unavailable
  }

  return '';
}

export function getTelegramInitData(): string {
  if (inMemoryInitData) {
    return inMemoryInitData;
  }
  return extractTelegramInitDataFromRuntime();
}

export function setPreviewInitData(initData: string): void {
  inMemoryInitData = initData;
}

export function hasTelegramClientContext(): boolean {
  return Boolean(extractTelegramInitDataFromRuntime());
}

export function isTelegramBrowserWithoutInitData(): boolean {
  if (hasTelegramClientContext()) {
    return false;
  }
  try {
    const platform = (window.Telegram?.WebApp as { platform?: string } | undefined)
      ?.platform;
    if (platform && platform !== 'unknown') {
      return true;
    }
    if (typeof navigator !== 'undefined' && /Telegram/i.test(navigator.userAgent)) {
      return true;
    }
  } catch {
    // Ignore UA / window access errors
  }
  return false;
}

export function getOrCreateTabTesterId(): string {
  try {
    const existing = window.sessionStorage.getItem(TAB_TESTER_ID_KEY);
    if (existing && existing.trim().length > 0) {
      return existing.trim();
    }
    const fresh = crypto.randomUUID();
    window.sessionStorage.setItem(TAB_TESTER_ID_KEY, fresh);
    return fresh;
  } catch {
    return crypto.randomUUID();
  }
}

export function rotateTabTesterId(): string {
  inMemoryInitData = '';
  try {
    const fresh = crypto.randomUUID();
    window.sessionStorage.setItem(TAB_TESTER_ID_KEY, fresh);
    return fresh;
  } catch {
    return crypto.randomUUID();
  }
}

export function getSavedPreviewMeta(): {
  role: 'player' | 'admin';
  displayName?: string;
} | null {
  try {
    const raw = window.sessionStorage.getItem(PREVIEW_ROLE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { role?: string; displayName?: string };
    if (parsed.role === 'player' || parsed.role === 'admin') {
      return { role: parsed.role, displayName: parsed.displayName };
    }
    return null;
  } catch {
    return null;
  }
}

export function savePreviewMeta(
  meta: { role: 'player' | 'admin'; displayName?: string } | null,
): void {
  try {
    if (!meta) {
      window.sessionStorage.removeItem(PREVIEW_ROLE_CACHE_KEY);
    } else {
      window.sessionStorage.setItem(PREVIEW_ROLE_CACHE_KEY, JSON.stringify(meta));
    }
  } catch {
    // Ignore storage restriction
  }
}

export async function requestOptionalTelegramContact(): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      if (typeof WebApp.requestContact !== 'function') {
        resolve(null);
        return;
      }
      WebApp.requestContact((shared: boolean) => {
        resolve(shared ? 'SHARED_VIA_TELEGRAM' : null);
      });
    } catch {
      resolve(null);
    }
  });
}

export async function tgFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const initData = getTelegramInitData();
  const headers = new Headers(options.headers);
  if (initData) {
    headers.set('X-Telegram-Init-Data', initData);
  }
  if (typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...options, headers });
  const json = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(json.error || `Request failed (${res.status})`);
  }
  return json;
}

// ============================================================================
// Browser WebCrypto Draw Verifier (reproduces server HMAC-SHA256 + Fisher-Yates)
// ============================================================================

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim();
  const buffer = new ArrayBuffer(clean.length / 2);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function verifyDrawInBrowser(bundle: {
  seedHex: string;
  seedHash: string;
  beaconRandomness: string;
  listHash: string;
  tickets: Array<{ ticketNumber: number; anonymousOwnerId: string }>;
  winners: Array<{ rank: number; ticketNumber: number | null }>;
}): Promise<{ verified: boolean; reproducedTickets: number[] }> {
  const seedBytes = hexToBytes(bundle.seedHex);
  const computedSeedHash = bytesToHex(
    await crypto.subtle.digest('SHA-256', seedBytes),
  );
  if (computedSeedHash !== bundle.seedHash) {
    throw new Error('Server seed hash mismatch.');
  }

  const sorted = [...bundle.tickets].sort(
    (a, b) => a.ticketNumber - b.ticketNumber,
  );
  const encodedList = new TextEncoder().encode(JSON.stringify(sorted));
  const computedListHash = bytesToHex(
    await crypto.subtle.digest('SHA-256', encodedList),
  );
  if (computedListHash !== bundle.listHash) {
    throw new Error('Ticket list hash mismatch.');
  }

  const hmacKey = await crypto.subtle.importKey(
    'raw',
    seedBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const masterSeed = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      hmacKey,
      new TextEncoder().encode(`${bundle.beaconRandomness}:${bundle.listHash}`),
    ),
  );

  let counter = 0;
  let block = new Uint8Array(0);
  let offset = 0;

  async function nextUint32(): Promise<number> {
    if (offset + 4 > block.length) {
      const combined = new Uint8Array(masterSeed.length + 4);
      combined.set(masterSeed, 0);
      new DataView(combined.buffer).setUint32(masterSeed.length, counter++, false);
      block = new Uint8Array(await crypto.subtle.digest('SHA-256', combined));
      offset = 0;
    }
    const val = new DataView(block.buffer, block.byteOffset + offset, 4).getUint32(
      0,
      false,
    );
    offset += 4;
    return val;
  }

  async function nextBelow(bound: number): Promise<number> {
    const maxUnbiased = Math.floor(0x1_0000_0000 / bound) * bound;
    while (true) {
      const candidate = await nextUint32();
      if (candidate < maxUnbiased) {
        return candidate % bound;
      }
    }
  }

  const pool = [...sorted];
  const reproducedTickets: number[] = [];
  for (let i = pool.length - 1; i >= pool.length - 3; i--) {
    const j = await nextBelow(i + 1);
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
    reproducedTickets.push(pool[i].ticketNumber);
  }

  const expected = [...bundle.winners]
    .sort((a, b) => a.rank - b.rank)
    .map((w) => w.ticketNumber);

  if (
    expected.length !== reproducedTickets.length ||
    reproducedTickets.some((num, idx) => num !== expected[idx])
  ) {
    throw new Error('Reproduced winners do not match published winners.');
  }

  return { verified: true, reproducedTickets };
}
