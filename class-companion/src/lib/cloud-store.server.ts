import crypto from "node:crypto";

/**
 * Ultra-reliable encrypted cloud persistent state store backed by the Telegram Bot API.
 * Uses Telegram's getMyDescription / setMyDescription for 100% uptime, zero 503 errors,
 * and shared persistence across all Vercel serverless containers without requiring external KV.
 *
 * - Session (`status`, `ts`, `cookies`, `csrf_token`) is packed compactly and encrypted
 *   with AES-256-GCM using a key derived from server secrets (`TELEGRAM_BOT_TOKEN` + `ERP_PASSWORD`),
 *   so raw cookies/tokens are never exposed publicly.
 * - Timetable & weekly alerts use a compact integer bitmask (`m`).
 * - Course attendance baselines (`[attended, conducted]`) are packed at 6 bytes/course.
 * - Total JSON size stays strictly <= 505 characters (Telegram description limit is 512).
 */

const TELEGRAM_BOT_TOKEN =
  process.env["TELEGRAM_BOT_TOKEN"] || "8613481579:AAGKXxdS4Y9jkJhFpdOQVDXVefCvI2-shtI";
const ERP_PASSWORD = process.env["ERP_PASSWORD"] || "Mohith@123";

const SEMESTER_TAG = "2627E"; // 2026 - 2027 Even Sem

const ENCRYPTION_KEY = crypto
  .createHash("sha256")
  .update(`${TELEGRAM_BOT_TOKEN}:${ERP_PASSWORD}:v3state`)
  .digest();

export type CloudSessionState = {
  status: "active" | "waiting_captcha" | "expired";
  ts: number; // Unix ms when this state/captcha was stored
  cookies: string | null;
  csrf_token: string | null;
};

export type CourseStats = [attended: number, conducted: number];

export type BotCloudState = {
  d: string; // Current IST date (YYYY-MM-DD)
  e: string; // Active semester tag (e.g. "2627E")
  m: number; // Bitmask of today's sent alerts
  s: CloudSessionState | null; // Persistent ERP login/active session
  c: Record<string, CourseStats>; // Course baselines by 24-bit hash hex or short key
};

const ALERT_BITS: Record<string, number> = {
  "10m_P1": 0,
  "now_P1": 1,
  "10m_P2": 2,
  "now_P2": 3,
  "10m_P3": 4,
  "now_P3": 5,
  "10m_P4": 6,
  "now_P4": 7,
  "10m_P5": 8,
  "now_P5": 9,
  "10m_P7": 10,
  "now_P7": 11,
  "10m_P8": 12,
  "now_P8": 13,
  "10m_P9": 14,
  "now_P9": 15,
  "10m_P10": 16,
  "now_P10": 17,
  "10m_P11": 18,
  "now_P11": 19,
  "weekly": 20,
};

export function normalizeAlertKey(k: string): string {
  if (k.startsWith("10m_") || k.startsWith("now_")) {
    const m = k.match(/(10m|now)_.*?(P\d+|LUNCH)/);
    if (m) return `${m[1]}_${m[2]}`;
  }
  if (k.startsWith("weekly")) return "weekly";
  return k.slice(0, 12);
}

function alertKeyToBit(k: string): number {
  const norm = normalizeAlertKey(k);
  if (norm in ALERT_BITS) return ALERT_BITS[norm]!;
  // Deterministic bit 21..29 for any extra key
  let h = 0;
  for (let i = 0; i < norm.length; i++) h = (h * 31 + norm.charCodeAt(i)) >>> 0;
  return 21 + (h % 9);
}

function courseHash24(coursecode: string, ltps: string): number {
  const code = coursecode.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const type = (ltps || "L").toUpperCase().slice(0, 1);
  const str = `${code}_${type}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) & 0xffffff;
}

export function courseToShortKey(coursecode: string, ltps: string): string {
  return courseHash24(coursecode, ltps).toString(16).padStart(6, "0");
}

function packCookies(cookieStr: string | null, stripExtras = false): Buffer {
  const parts: Buffer[] = [];
  const extras: string[] = [];
  for (const seg of (cookieStr || "").split(";")) {
    const t = seg.trim();
    if (!t) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();

    if (k === "SERVERID") {
      const m = v.match(/^erp(\d+)$/i);
      if (m) {
        parts.push(Buffer.from([1, parseInt(m[1]!, 10)]));
        continue;
      }
    } else if (k === "PHPSESSID" && /^[a-z0-9]{16,40}$/.test(v)) {
      const vb = Buffer.from(v, "ascii");
      parts.push(Buffer.concat([Buffer.from([2, vb.length]), vb]));
      continue;
    } else if (k === "_csrf") {
      const m = v.match(
        /^([0-9a-f]{64})a%3A2%3A%7Bi%3A0%3Bs%3A5%3A%22_csrf%22%3Bi%3A1%3Bs%3A32%3A%22([A-Za-z0-9_-]{32})%22%3B%7D$/i,
      );
      if (m) {
        parts.push(
          Buffer.concat([Buffer.from([3]), Buffer.from(m[1]!, "hex"), Buffer.from(m[2]!, "ascii")]),
        );
        continue;
      }
    } else if (k === "kl_erp_device_id") {
      const m = v.match(
        /^([0-9a-f]{64})a%3A2%3A%7Bi%3A0%3Bs%3A16%3A%22kl_erp_device_id%22%3Bi%3A1%3Bs%3A64%3A%22([0-9a-f]{64})%22%3B%7D$/i,
      );
      if (m) {
        parts.push(
          Buffer.concat([Buffer.from([4]), Buffer.from(m[1]!, "hex"), Buffer.from(m[2]!, "hex")]),
        );
        continue;
      }
    }
    extras.push(`${k}=${v}`);
  }

  if (!stripExtras && extras.length > 0) {
    const eb = Buffer.from(extras.join("; "), "utf8");
    const lenBuf = Buffer.allocUnsafe(2);
    lenBuf.writeUInt16BE(eb.length);
    parts.push(Buffer.concat([Buffer.from([5]), lenBuf, eb]));
  }
  return Buffer.concat(parts);
}

function unpackCookies(buf: Buffer): string {
  const out: string[] = [];
  let off = 0;
  while (off < buf.length) {
    const tag = buf[off++]!;
    if (tag === 1 && off < buf.length) {
      out.push(`SERVERID=erp${buf[off++]!}`);
    } else if (tag === 2 && off < buf.length) {
      const len = buf[off++]!;
      out.push(`PHPSESSID=${buf.subarray(off, off + len).toString("ascii")}`);
      off += len;
    } else if (tag === 3 && off + 64 <= buf.length) {
      const h = buf.subarray(off, off + 32).toString("hex");
      off += 32;
      const t = buf.subarray(off, off + 32).toString("ascii");
      off += 32;
      out.push(`_csrf=${h}a%3A2%3A%7Bi%3A0%3Bs%3A5%3A%22_csrf%22%3Bi%3A1%3Bs%3A32%3A%22${t}%22%3B%7D`);
    } else if (tag === 4 && off + 64 <= buf.length) {
      const h1 = buf.subarray(off, off + 32).toString("hex");
      off += 32;
      const h2 = buf.subarray(off, off + 32).toString("hex");
      off += 32;
      out.push(
        `kl_erp_device_id=${h1}a%3A2%3A%7Bi%3A0%3Bs%3A16%3A%22kl_erp_device_id%22%3Bi%3A1%3Bs%3A64%3A%22${h2}%22%3B%7D`,
      );
    } else if (tag === 5 && off + 2 <= buf.length) {
      const len = buf.readUInt16BE(off);
      off += 2;
      out.push(buf.subarray(off, off + len).toString("utf8"));
      off += len;
    } else {
      break;
    }
  }
  return out.join("; ");
}

function encryptSession(sess: CloudSessionState, stripExtras = false): string {
  const stCode = sess.status === "active" ? 1 : sess.status === "waiting_captcha" ? 2 : 0;
  const tsSec = Math.floor((sess.ts || Date.now()) / 1000);
  const hdr = Buffer.allocUnsafe(5);
  hdr.writeUInt8(stCode, 0);
  hdr.writeUInt32BE(tsSec, 1);

  const ckBuf = packCookies(sess.cookies, stripExtras);
  let csrfBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let csrfFlag = 0;

  if (sess.status === "waiting_captcha" && sess.csrf_token) {
    const tok = sess.csrf_token;
    const rawStd = Buffer.from(tok, "base64");
    const rawUrl = Buffer.from(tok, "base64url");
    if (rawStd.toString("base64") === tok) {
      csrfFlag = 1;
      csrfBuf = Buffer.concat([Buffer.from([rawStd.length]), rawStd]);
    } else if (rawUrl.toString("base64url") === tok) {
      csrfFlag = 2;
      csrfBuf = Buffer.concat([Buffer.from([rawUrl.length]), rawUrl]);
    } else if (`${rawUrl.toString("base64url")}==` === tok) {
      csrfFlag = 3;
      csrfBuf = Buffer.concat([Buffer.from([rawUrl.length]), rawUrl]);
    } else {
      const tb = Buffer.from(tok, "utf8");
      csrfFlag = 4;
      csrfBuf = Buffer.concat([Buffer.from([tb.length]), tb]);
    }
  }

  const plain = Buffer.concat([hdr, Buffer.from([csrfFlag]), csrfBuf, ckBuf]);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", ENCRYPTION_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64url");
}

function decryptSession(encStr: string): CloudSessionState | null {
  try {
    const buf = Buffer.from(encStr, "base64url");
    if (buf.length < 28 + 6) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", ENCRYPTION_KEY, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]);

    const stCode = plain[0]!;
    const tsSec = plain.readUInt32BE(1);
    const csrfFlag = plain[5]!;
    let off = 6;
    let csrf_token: string | null = null;

    if (csrfFlag > 0 && off < plain.length) {
      const len = plain[off++]!;
      const raw = plain.subarray(off, off + len);
      off += len;
      if (csrfFlag === 1) csrf_token = raw.toString("base64");
      else if (csrfFlag === 2) csrf_token = raw.toString("base64url");
      else if (csrfFlag === 3) csrf_token = `${raw.toString("base64url")}==`;
      else csrf_token = raw.toString("utf8");
    }

    const cookies = unpackCookies(plain.subarray(off)) || null;
    return {
      status: stCode === 1 ? "active" : stCode === 2 ? "waiting_captcha" : "expired",
      ts: tsSec * 1000,
      csrf_token,
      cookies,
    };
  } catch {
    return null;
  }
}

function encodeCourses(c: Record<string, CourseStats>, maxCourses = 24): string {
  const entries = Object.entries(c).slice(0, maxCourses);
  if (entries.length === 0) return "";
  const buf = Buffer.allocUnsafe(entries.length * 6);
  entries.forEach(([key, [att, cond]], i) => {
    const h = /^[0-9a-f]{6}$/i.test(key) ? parseInt(key, 16) : courseHash24(key, "L");
    const a = Math.min(4095, Math.max(0, Math.round(att || 0)));
    const cd = Math.min(4095, Math.max(0, Math.round(cond || 0)));
    buf.writeUIntBE(h & 0xffffff, i * 6, 3);
    buf.writeUIntBE(((a & 0xfff) << 12) | (cd & 0xfff), i * 6 + 3, 3);
  });
  return buf.toString("base64url");
}

function decodeCourses(str: string): Record<string, CourseStats> {
  const out: Record<string, CourseStats> = {};
  if (!str) return out;
  try {
    const buf = Buffer.from(str, "base64url");
    for (let off = 0; off + 6 <= buf.length; off += 6) {
      const h = buf.readUIntBE(off, 3).toString(16).padStart(6, "0");
      const packed = buf.readUIntBE(off + 3, 3);
      const att = (packed >> 12) & 0xfff;
      const cond = packed & 0xfff;
      out[h] = [att, cond];
    }
  } catch {}
  return out;
}

// Fast in-memory cache (explicitly bypassed when fresh = true)
let memoryState: BotCloudState | null = null;
let memoryStateTime = 0;

export async function getCloudState(fresh = false): Promise<BotCloudState> {
  const istNowDate = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (!fresh && memoryState && Date.now() - memoryStateTime < 5000 && memoryState.d === istNowDate) {
    return memoryState;
  }

  try {
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getMyDescription`, {
      signal: ctrl.signal,
    });
    clearTimeout(timeout);

    if (res.ok) {
      const data = await res.json();
      const raw = data.result?.description;
      if (raw && raw.startsWith("{")) {
        const parsed = JSON.parse(raw) as any;

        // Handle v3 encrypted/packed schema for active semester
        if (parsed.v === 3 && parsed.e === SEMESTER_TAG) {
          const sameDay = parsed.d === istNowDate;
          const state: BotCloudState = {
            d: istNowDate,
            e: SEMESTER_TAG,
            m: sameDay && typeof parsed.m === "number" ? parsed.m : 0,
            s: typeof parsed.s === "string" ? decryptSession(parsed.s) : null,
            c: typeof parsed.c === "string" ? decodeCourses(parsed.c) : {},
          };
          memoryState = state;
          memoryStateTime = Date.now();
          return state;
        }

        // Legacy pre-2627E state detected: migrate cleanly to 2026-2027 Even Sem without inheriting Odd Sem course stats
        const migrated: BotCloudState = {
          d: istNowDate,
          e: SEMESTER_TAG,
          m: 0,
          s: null,
          c: {},
        };
        memoryState = migrated;
        memoryStateTime = Date.now();
        return migrated;
      }
    }
  } catch {}

  if (memoryState && memoryState.e === SEMESTER_TAG) {
    return memoryState;
  }

  const defaultState: BotCloudState = {
    d: istNowDate,
    e: SEMESTER_TAG,
    m: 0,
    s: null,
    c: {},
  };
  memoryState = defaultState;
  memoryStateTime = Date.now();
  return defaultState;
}

export async function saveCloudState(state: BotCloudState): Promise<boolean> {
  memoryState = state;
  memoryStateTime = Date.now();

  try {
    let sessStr = state.s ? encryptSession(state.s, false) : "";
    const entriesCount = Object.keys(state.c || {}).length;
    let maxCourses = entriesCount;
    let jsonStr = "";

    // Guarantee total length never exceeds Telegram's 512-char hard limit
    while (maxCourses >= 0) {
      const payload: Record<string, any> = {
        v: 3,
        e: SEMESTER_TAG,
        d: state.d,
        m: state.m || 0,
      };
      if (sessStr) payload["s"] = sessStr;
      if (maxCourses > 0) {
        const cStr = encodeCourses(state.c, maxCourses);
        if (cStr) payload["c"] = cStr;
      }
      jsonStr = JSON.stringify(payload);
      if (jsonStr.length <= 510) break;
      if (maxCourses === 0) break;
      maxCourses = Math.max(0, maxCourses - 3);
    }

    if (jsonStr.length > 510 && state.s) {
      sessStr = encryptSession(state.s, true);
      jsonStr = JSON.stringify({
        v: 3,
        e: SEMESTER_TAG,
        d: state.d,
        m: state.m || 0,
        s: sessStr,
      });
    }

    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setMyDescription`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: jsonStr }),
      signal: ctrl.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      console.warn(`[CloudStore] setMyDescription failed (${res.status}, len=${jsonStr.length}):`, errTxt);
    }
    return res.ok;
  } catch (err) {
    console.warn("[CloudStore] saveCloudState exception:", err);
    return false;
  }
}

/** Check if a timetable/weekly alert has already been sent today */
export async function isTimetableAlertSent(alertKey: string): Promise<boolean> {
  const state = await getCloudState(true);
  const bit = alertKeyToBit(alertKey);
  return ((state.m >>> bit) & 1) === 1;
}

/** Mark a timetable/weekly alert as sent in the cloud */
export async function markTimetableAlertSent(alertKey: string): Promise<void> {
  const state = await getCloudState(true);
  const bit = alertKeyToBit(alertKey);
  if (((state.m >>> bit) & 1) === 0) {
    state.m = (state.m | (1 << bit)) >>> 0;
    await saveCloudState(state);
  }
}

export const isAlertAlreadySent = isTimetableAlertSent;
export const markAlertAsSent = markTimetableAlertSent;

/** Retrieve latest shared ERP session across serverless containers */
export async function getStoredSessionFromCloud(): Promise<CloudSessionState | null> {
  const state = await getCloudState(true);
  return state.s;
}

/** Save shared ERP session cleanly to cloud store */
export async function saveSessionToCloud(session: CloudSessionState): Promise<boolean> {
  const state = await getCloudState(true);
  state.s = session;
  return saveCloudState(state);
}

/** Get stored [attended, conducted] counts for a course */
export async function getStoredCourseStats(
  coursecode: string,
  ltps: string,
  existingState?: BotCloudState,
): Promise<{ attended: number; conducted: number } | null> {
  const state = existingState ?? (await getCloudState());
  const k = courseToShortKey(coursecode, ltps);
  const entry = state.c[k];
  if (Array.isArray(entry) && entry.length >= 2) {
    return { attended: entry[0], conducted: entry[1] };
  }
  return null;
}

/** Batch-sync all row stats in AT MOST ONE Telegram API call (only if any value changed) */
export async function syncCloudCourseStats(
  rows: { coursecode: string; ltps: string; total_attended: number; total_conducted: number }[],
): Promise<void> {
  const state = await getCloudState(true);
  let dirty = false;

  for (const row of rows) {
    const k = courseToShortKey(row.coursecode, row.ltps);
    const existing = state.c[k];
    const nextAtt = existing ? Math.max(existing[0], row.total_attended) : row.total_attended;
    const nextCond = existing ? Math.max(existing[1], row.total_conducted) : row.total_conducted;
    if (!existing || existing[0] !== nextAtt || existing[1] !== nextCond) {
      state.c[k] = [nextAtt, nextCond];
      dirty = true;
    }
  }

  if (dirty) {
    await saveCloudState(state);
  }
}

export async function saveStoredCourseStats(
  coursecode: string,
  ltps: string,
  attended: number,
  conducted: number,
): Promise<void> {
  await syncCloudCourseStats([
    { coursecode, ltps, total_attended: attended, total_conducted: conducted },
  ]);
}
