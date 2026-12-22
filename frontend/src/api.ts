export class ApiError extends Error { constructor(message: string, public status: number) { super(message); } }
let csrf = '';
type RequestOptions = { signal?: AbortSignal; timeoutMs?: number };
export async function api<T>(path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? 15000);
  try {
    const response = await fetch(`/api${path}`, { credentials: 'same-origin', signal: controller.signal,
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Out-Request': '1', 'X-CSRF-Token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(error => {
      if (controller.signal.aborted) throw error;
      if (response.ok) throw new ApiError('The server returned an incomplete response. Please try again.', 502);
      return { detail: 'Service unavailable' };
    });
    if (!response.ok) {
      throw new ApiError(typeof data.detail === 'string' ? data.detail : 'Request failed', response.status);
    }
    if (data.csrf) csrf = data.csrf;
    return data as T;
  } catch (error) {
    if (timedOut) throw new ApiError('The server took too long to respond. Please try again.', 408);
    if (error instanceof TypeError && !controller.signal.aborted) throw new ApiError('Connection interrupted. Please check your internet connection.', 0);
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}
export type Account = { user: { id: string; username: string; is_admin: boolean }; csrf: string };

export type BrowserSession = { user: Account['user'] | null; csrf: string; guest: boolean };
