// Talking to the NovaStar VNNOX OpenAPI (NovaCloud). Kept apart from index.ts so it can be
// tested without Deno. Checked against a real account on the EU server (open-eu.vnnox.com,
// 19.12.2026).
//
// Every request carries AppKey, Nonce, CurTime and CheckSum headers. CheckSum is the SHA-256
// (hex) of AppSecret + Nonce + CurTime. CurTime is the time in seconds.
// Players: GET /v2/player/list?start=0&count=100 (at most 100 a page) answers
//   {"pageInfo": {"start", "count"}, "total": 283, "rows": [{"playerId", "name", "sn",
//    "productName", "onlineStatus": 1 | 0, "lastOnlineTime": "2026-12-19 20:24:26", ...}]}
// lastOnlineTime is in the server's time zone (UTC+1 on the EU server), with no zone in it.
// Errors: HTTP 400/401 with {"error": {"code", "message"}}.
// (POST /v2/player/current/online-status also exists, but one serial number that is not in
// the account fails the whole request, so the list is used instead.)

export type Player = { id: string; sn: string; name: string; product: string; online: boolean; lastOnline: string | null };

const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');

export async function signHeaders(appKey: string, appSecret: string, now = Date.now(), nonce?: string) {
  const n = nonce ?? hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
  const curTime = String(Math.floor(now / 1000));
  const sum = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(appSecret + n + curTime)));
  return { AppKey: appKey, Nonce: n, CurTime: curTime, CheckSum: sum, 'Content-Type': 'application/json' };
}

// onlineStatus: 1 / true / "online" = online. Anything else = offline.
const isOnline = (v: unknown) => v === 1 || v === true || (typeof v === 'string' && /^(1|true|online)$/i.test(v.trim()));

// "2026-12-19 20:24:26" read as if it were UTC (ms), or null.
export function wallMs(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?$/.test(v.trim())) return null;
  const ms = Date.parse(v.trim().replace(' ', 'T') + 'Z');
  return isNaN(ms) ? null : ms;
}

// The server's time zone offset, from the players that are online now: their lastOnlineTime is
// "now" in that zone. Rounded to 15 minutes. With none online, UTC+1 (the EU server).
export function serverOffsetMs(rows: any[], now = Date.now()): number {
  const seen = rows.filter((r) => isOnline(r.onlineStatus)).map((r) => wallMs(r.lastOnlineTime)).filter((x): x is number => x != null);
  if (!seen.length) return 3600000;
  const q = 900000;
  return Math.round((Math.max(...seen) - now) / q) * q;
}

export function readPlayers(rows: any[], now = Date.now()): Player[] {
  const off = serverOffsetMs(rows, now);
  return rows.filter((p) => p && typeof p === 'object').map((p) => {
    const w = wallMs(p.lastOnlineTime);
    return {
      id: String(p.playerId ?? ''),
      sn: String(p.sn ?? '').trim(),
      name: String(p.name ?? ''),
      product: String(p.productName ?? ''),
      online: isOnline(p.onlineStatus),
      lastOnline: w == null ? null : new Date(w - off).toISOString(),
    };
  }).filter((p) => p.sn);
}

// {"error": {"code", "message"}}, or {"status": 10001, "msg"} and the like. null = no error.
export function apiError(body: any): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (body.error) return typeof body.error === 'object' ? String(body.error.message ?? body.error.code ?? 'VNNOX error') : String(body.error);
  const code = body.status ?? body.code ?? body.errorCode;
  if (code == null || code === 0 || code === 200 || code === '0' || code === '200') return null;
  return String(body.msg ?? body.message ?? body.errorMsg ?? 'VNNOX error ' + code);
}

// One request: GET, or POST when there is a body. Throws on an error answer.
export async function request(host: string, appKey: string, appSecret: string, path: string, payload?: unknown) {
  const res = await fetch(`https://${host}${path}`, {
    headers: await signHeaders(appKey, appSecret),
    ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) }),
  });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  const err = apiError(body);
  if (!res.ok || err) throw new Error(`VNNOX ${res.status}: ${err ?? text.slice(0, 200)}`);
  return body;
}

// Every player of the account, 100 a page. complete = as many different players arrived as Vnnox
// says there are. Only then does a player that is not in the list really not exist.
export async function listAll(host: string, appKey: string, appSecret: string): Promise<{ players: Player[]; complete: boolean }> {
  let total = 0;
  const rows: any[] = [];
  for (let start = 0; start < 20000; start += 100) {
    const body = await request(host, appKey, appSecret, `/v2/player/list?start=${start}&count=100`);
    const page = Array.isArray(body?.rows) ? body.rows : [];
    rows.push(...page);
    total = Number(body?.total ?? 0);
    if (page.length < 100 || rows.length >= total) break;
  }
  const ids = new Set(rows.map((r) => r?.playerId).filter(Boolean));
  return { players: readPlayers(rows), complete: total > 0 && ids.size >= total };
}

export const listPlayers = async (host: string, appKey: string, appSecret: string) => (await listAll(host, appKey, appSecret)).players;

// Serial numbers are compared without case and spaces (Vnnox shows some with a dot at the end).
export const snKey = (sn: unknown) => String(sn ?? '').trim().toLowerCase();
