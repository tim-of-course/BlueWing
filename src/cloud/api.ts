import { apiVersion } from './protocol';

let memberId: string | undefined;
let expired: (() => void) | undefined;
let service: { origin: string; token: string } | undefined;
/** The uploader runs outside the site, with a link in place of a cookie. */
export function connectApi(origin: string, token: string) {
  service = { origin, token };
}
// A different tab can replace a cookie between opening a project and saving.
export function bindMember(id: string, onExpired?: () => void) {
  memberId = id;
  expired = onExpired;
}
export function currentMember() {
  return memberId;
}

export class CloudError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
export async function request(
  path: string,
  method = 'GET',
  input?: unknown,
  headers?: HeadersInit,
) {
  const values = new Headers(headers);
  values.set('x-bluewing-api', apiVersion);
  values.set('x-bluewing-members-v1', '1');
  values.set('x-bluewing-members-v2', '1');
  if (memberId) values.set('x-bluewing-member', memberId);
  if (service) values.set('authorization', 'Bearer ' + service.token);
  const init: RequestInit = {
    method,
    headers: values,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  };
  if (input instanceof Blob) init.body = input;
  else if (input instanceof Uint8Array)
    init.body = input as Uint8Array<ArrayBuffer>;
  else if (input !== undefined) {
    values.set('content-type', 'application/json');
    init.body = JSON.stringify(input);
  }
  const response = await fetch((service?.origin ?? '') + '/api/' + path, init);
  if (!response.ok) {
    if (response.status === 401) expired?.();
    const data = (await response.json().catch(() => ({}))) as {
      error?: string;
      details?: unknown;
    };
    throw new CloudError(
      data.error ?? `Cloud request failed (${String(response.status)})`,
      response.status,
      data.details,
    );
  }
  return response;
}
export async function api<T>(
  path: string,
  method = 'GET',
  input?: unknown,
  headers?: HeadersInit,
): Promise<T> {
  return (await (await request(path, method, input, headers)).json()) as T;
}
/** Retry safe reads or writes that carry an operation or upload identity. */
export async function retry<T>(action: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      // Rate limits last a minute. Surface the server's retry guidance to
      // the editor instead of replaying a large upload twice within a second.
      if (attempt >= 2 || (error instanceof CloudError && error.status < 500))
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 350 * 3 ** attempt));
    }
  }
}
