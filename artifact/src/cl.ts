// Access to the Claude artifact runtime (window.claude.use) and small helpers.
declare global { interface Window { claude?: { use(name: string): Promise<any> } } }

const caps = new Map<string, Promise<any>>();
/** Resolve a runtime capability namespace, or null when this view cannot use it. */
export function cap<T = any>(name: string): Promise<T | null> {
  if (!caps.has(name)) {
    const c = window.claude;
    caps.set(name, c ? c.use(name).then((v) => v ?? null, () => null) : Promise.resolve(null));
  }
  return caps.get(name)!;
}

export const local = {
  get<T>(key: string, fallback: T): T { try { const v = localStorage.getItem(`pr:${key}`); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } },
  set(key: string, value: unknown) { try { localStorage.setItem(`pr:${key}`, JSON.stringify(value)); } catch { /* storage blocked or full */ } },
  del(key: string) { try { localStorage.removeItem(`pr:${key}`); } catch { /* ignore */ } },
};

export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Viewer-facing text for a failed Claude request (sample capability). */
export function sampleErrorText(e: any): string {
  switch (e?.code) {
    case 'cancelled': return '중지했습니다.';
    case 'not_granted': return 'Claude 사용을 허용하지 않아 진행할 수 없습니다. 페이지를 다시 열면 다시 물어봅니다.';
    case 'rate_limited': return 'Claude 사용량 한도에 도달했습니다. 잠시 후 “이어서 번역”을 누르세요.';
    case 'prompt_too_large': return '보낼 내용이 너무 깁니다. 구간을 나눠 다시 시도하세요.';
    case 'invalid_json': return 'Claude 응답 형식을 해석하지 못했습니다. 이 구간을 다시 시도하세요.';
    case 'images_unavailable': return '이 화면에서는 이미지를 Claude에게 보낼 수 없습니다.';
    case 'sampling_disabled': return '이 계정에서 Claude 요청이 비활성화되어 있습니다.';
    case 'refused': return 'Claude가 이 구간 처리를 거절했습니다.';
    default: return `Claude 요청 실패 (${e?.code ?? 'unknown'})`;
  }
}
