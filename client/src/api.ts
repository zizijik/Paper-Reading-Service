// Thin fetch wrapper + local persistence helpers.
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? (opts.body ? 'POST' : 'GET'),
      headers: opts.body instanceof FormData || !opts.body ? undefined : { 'content-type': 'application/json' },
      body: opts.body instanceof FormData ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin', signal: opts.signal,
    });
  } catch (e: any) {
    if (e?.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', '서버에 연결할 수 없습니다. 네트워크 상태를 확인하세요.');
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('pr:unauthorized'));
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? `요청 실패 (${res.status})`);
  }
  return data as T;
}

export function uploadPdf(file: File, onProgress: (pct: number) => void): Promise<any> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/docs');
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => {
      let data: any = null; try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(xhr.status, data?.error ?? 'upload_failed', data?.message ?? `업로드 실패 (${xhr.status})`));
    };
    xhr.onerror = () => reject(new ApiError(0, 'network', '업로드 중 연결이 끊겼습니다. 다시 시도하세요.'));
    const fd = new FormData(); fd.append('file', file, file.name);
    xhr.send(fd);
  });
}

export const store = {
  get<T>(key: string, fallback: T): T {
    try { const v = localStorage.getItem(`pr:${key}`); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; }
  },
  set(key: string, value: unknown) {
    try { localStorage.setItem(`pr:${key}`, JSON.stringify(value)); } catch { /* storage full or blocked */ }
  },
  del(key: string) { try { localStorage.removeItem(`pr:${key}`); } catch { /* ignore */ } },
};

export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
