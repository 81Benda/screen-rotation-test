// Talking to the NovaStar VNNOX OpenAPI (NovaCloud). Kept apart from index.ts so it can be
// tested without Deno.
//
// Every request carries AppKey, Nonce, CurTime and CheckSum headers. CheckSum is the SHA-256
// (hex) of AppSecret + Nonce + CurTime. CurTime is the time in seconds.
// Player status: POST /v2/player/current/online-status with {"playerSns": [...]} (or playerIds);
// each player in the answer has playerId, sn, onlineStatus and lastOnlineTime.
// Not yet checked against a real VNNOX account: the field names follow NovaCloud's docs, and
// readPlayers accepts the usual variations.

export type PlayerStatus = { sn: string; online: boolean; lastOnline: string | null };

const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');

export async function signHeaders(appKey: string, appSecret: string, now = Date.now(), nonce?: string) {
  const n = nonce ?? hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
  const curTime = String(Math.floor(now / 1000));
  const sum = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(appSecret + n + curTime)));
  return { AppKey: appKey, Nonce: n, CurTime: curTime, CheckSum: sum, 'Content-Type': 'application/json' };
}

// onlineStatus: 1 / true / "online" = online. Anything else = offline.
const isOnline = (v: unknown) => v === 1 || v === true || (typeof v === 'string' && /^(1|true|online)$/i.test(v.trim()));

// lastOnlineTime may be epoch ms, epoch seconds or a date string. Returns ISO, or null.
export function toIso(v: unknown): string | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v))) {
    const n = Number(v);
    const d = new Date(n < 1e12 ? n * 1000 : n);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(String(v).replace(' ', 'T'));
  return isNaN(d.getTime()) ? null : d.toISOString();
}

// Finds the list of players in an answer: the body itself, or under data / rows / list.
export function readPlayers(body: unknown): PlayerStatus[] {
  const pick = (x: any): any[] | null => {
    if (Array.isArray(x)) return x;
    if (x && typeof x === 'object') {
      for (const k of ['data', 'rows', 'list', 'players', 'result']) {
        const r = pick(x[k]);
        if (r) return r;
      }
    }
    return null;
  };
  return (pick(body) || [])
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({
      sn: String(p.sn ?? p.playerSn ?? p.SN ?? '').trim(),
      online: isOnline(p.onlineStatus ?? p.online ?? p.status),
      lastOnline: toIso(p.lastOnlineTime ?? p.lastOnline ?? null),
    }))
    .filter((p) => p.sn);
}

// An error the API reported in a 200 answer: {"status": 10001, "msg": "..."} and the like.
export function apiError(body: any): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const code = body.status ?? body.code ?? body.errorCode;
  if (code == null || code === 0 || code === 200 || code === '0' || code === '200') return null;
  return String(body.msg ?? body.message ?? body.errorMsg ?? 'VNNOX error ' + code);
}

export async function fetchStatus(host: string, appKey: string, appSecret: string, sns: string[], batch = 100): Promise<PlayerStatus[]> {
  const out: PlayerStatus[] = [];
  for (let i = 0; i < sns.length; i += batch) {
    const res = await fetch(`https://${host}/v2/player/current/online-status`, {
      method: 'POST',
      headers: await signHeaders(appKey, appSecret),
      body: JSON.stringify({ playerSns: sns.slice(i, i + batch) }),
    });
    const text = await res.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) throw new Error(`VNNOX ${res.status}: ${text.slice(0, 200)}`);
    const err = apiError(body);
    if (err) throw new Error('VNNOX: ' + err);
    out.push(...readPlayers(body));
  }
  return out;
}
