import { createFileRoute } from "@tanstack/react-router";
import fs from "node:fs";
import path from "node:path";

type TelegramUpdate = {
  update_id?: number;
  message?: {
    text?: string;
    chat?: { id?: number | string };
    reply_to_message?: { photo?: unknown[]; caption?: string; text?: string };
  };
  edited_message?: {
    text?: string;
    chat?: { id?: number | string };
  };
};

// Deduplicate Telegram retries of the same update_id within a warm container
const processedUpdateIds = new Set<number>();
const LAST_UPDATE_FILE = fs.existsSync("/tmp")
  ? path.join("/tmp", ".tg-seen-updates.json")
  : path.join(process.cwd(), ".tg-seen-updates.json");

function isDuplicateUpdate(updateId?: number): boolean {
  if (!updateId) return false;
  if (processedUpdateIds.has(updateId)) return true;
  try {
    if (fs.existsSync(LAST_UPDATE_FILE)) {
      const list = JSON.parse(fs.readFileSync(LAST_UPDATE_FILE, "utf-8"));
      if (Array.isArray(list) && list.includes(updateId)) {
        processedUpdateIds.add(updateId);
        return true;
      }
    }
  } catch {}
  return false;
}

function markUpdateProcessed(updateId?: number) {
  if (!updateId) return;
  processedUpdateIds.add(updateId);
  try {
    let list: number[] = [];
    if (fs.existsSync(LAST_UPDATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LAST_UPDATE_FILE, "utf-8"));
      if (Array.isArray(parsed)) list = parsed;
    }
    if (!list.includes(updateId)) {
      list.push(updateId);
      fs.writeFileSync(LAST_UPDATE_FILE, JSON.stringify(list.slice(-50)), "utf-8");
    }
  } catch {}
}

export const Route = createFileRoute("/api/public/telegram-webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const {
          admin,
          getSession,
          saveSession,
          sendTelegram,
          startErpLogin,
          submitErpLogin,
          fetchAttendanceHtml,
          parseAttendanceTable,
          checkAndNotifyAttendanceChanges,
          saveCachedSnapshots,
          getCachedSnapshots,
          getCachedHistory,
          sendWeeklyAttendanceReport,
          isSupabaseConfigured,
          TELEGRAM_CHAT_ID,
          ERP_USERNAME,
          ERP_PASSWORD,
          CURRENT_ACADEMIC_YEAR,
          CURRENT_SEMESTER_ID,
          CURRENT_SEMESTER_LABEL,
        } = await import("@/lib/erp.server");

        let update: TelegramUpdate;
        try {
          update = (await request.json()) as TelegramUpdate;
        } catch {
          return Response.json({ ok: true, ignored: "invalid body" });
        }

        if (isDuplicateUpdate(update.update_id)) {
          return Response.json({ ok: true, ignored: "duplicate update_id" });
        }
        markUpdateProcessed(update.update_id);

        const chatId = update.message?.chat?.id ?? update.edited_message?.chat?.id;
        if (chatId && String(chatId) !== String(TELEGRAM_CHAT_ID)) {
          return Response.json({ ok: true, ignored: "unauthorized chat" });
        }

        const raw = update.message?.text ?? update.edited_message?.text ?? "";
        const trimmed = raw.trim();
        if (!trimmed) return Response.json({ ok: true, ignored: "no text" });

        const db = isSupabaseConfigured() ? admin() : null;
        const session = await getSession(db);
        const isWaitingCaptcha = session?.status === "waiting_captcha";
        const isReplyToPhoto = Boolean(update.message?.reply_to_message?.photo);
        const startsWithSlash = trimmed.startsWith("/");

        // 1. /bunk command
        if (/^\/bunk\b/i.test(trimmed)) {
          const { calculateBunkDrop, formatBunkTelegramHtml } = await import("@/lib/bunk-calculator");
          const { getTimetable } = await import("@/lib/timetable");
          const currentTimetable = await getTimetable(db);
          const result = await calculateBunkDrop(trimmed, db ?? undefined, currentTimetable);
          await sendTelegram(formatBunkTelegramHtml(result));
          return Response.json({ ok: true, command: "bunk", result });
        }

        // 2. /login command (always fetch fresh CAPTCHA)
        if (/^\/login\b/i.test(trimmed) || (!isWaitingCaptcha && !isReplyToPhoto && /^login$/i.test(trimmed))) {
          await sendTelegram(`🔄 Fetching fresh ERP login CAPTCHA for ${CURRENT_SEMESTER_LABEL}...`);
          const res = await startErpLogin();
          return Response.json({ ok: true, command: "login", status: res.ok });
        }

        // 3. Explicit slash commands (or exact bare words only when NOT waiting for CAPTCHA)
        const allowBare = !isWaitingCaptcha && !isReplyToPhoto;

        if (/^\/(next|class|room|where|timetable)\b/i.test(trimmed) || (allowBare && /^(next|class|room|where|timetable)$/i.test(trimmed))) {
          const { PERIODS, istNow, getTimetable } = await import("@/lib/timetable");
          const { day, minutes } = istNow();
          if (!day) {
            await sendTelegram("🏖️ It's Sunday! No classes scheduled today.");
            return Response.json({ ok: true, command: "next", day: null });
          }

          const timetable = await getTimetable(db);
          const daySchedule = timetable[day] || {};

          let currentSlot: any = null;
          let nextSlot: any = null;
          let minsUntilNext = 0;

          for (const period of PERIODS) {
            if (period.isBreak) continue;
            const slot = daySchedule[period.key];
            if (!slot) continue;

            if (minutes >= period.start && minutes < period.end) {
              currentSlot = { period, slot };
            } else if (minutes < period.start && !nextSlot) {
              nextSlot = { period, slot };
              minsUntilNext = period.start - minutes;
            }
          }

          if (nextSlot) {
            const venueInfo = nextSlot.slot.venue ? ` (${nextSlot.slot.venue})` : "";
            const timeDesc =
              minsUntilNext <= 10
                ? `starting in ${minsUntilNext} mins`
                : `at ${Math.floor(nextSlot.period.start / 60)}:${String(nextSlot.period.start % 60).padStart(2, "0")}`;
            await sendTelegram(
              `📚 <b>Next Class Today (${day}):</b>\n` +
                `Period ${nextSlot.period.label.replace("P", "")} ${timeDesc}: ${nextSlot.slot.coursecode} · ${nextSlot.slot.section} · Room ${nextSlot.slot.room}${venueInfo}`,
            );
          } else if (currentSlot) {
            const venueInfo = currentSlot.slot.venue ? ` (${currentSlot.slot.venue})` : "";
            await sendTelegram(
              `📚 <b>Current Class:</b> Period ${currentSlot.period.label.replace("P", "")}: ${currentSlot.slot.coursecode} · ${currentSlot.slot.section} · Room ${currentSlot.slot.room}${venueInfo}\n\n` +
                `🎉 No more classes scheduled after this today!`,
            );
          } else {
            await sendTelegram(`🎉 All classes for today (${day}) are finished!`);
          }
          return Response.json({ ok: true, command: "next" });
        }

        if (/^\/(weekly|report|averages|overall)\b/i.test(trimmed) || (allowBare && /^(weekly|report|averages|overall)$/i.test(trimmed))) {
          const repResult = await sendWeeklyAttendanceReport();
          return Response.json({ ok: repResult.ok, command: "weekly", messageId: repResult.messageId });
        }

        if (/^\/present\b/i.test(trimmed) || (allowBare && /^present$/i.test(trimmed))) {
          let hist = getCachedHistory();
          if (db && isSupabaseConfigured()) {
            try {
              const { data: histData } = await db.from("attendance_history").select("*").limit(10);
              if (histData && histData.length > 0) hist = histData;
            } catch { }
          }
          const recentPresent = (hist ?? []).filter((h) => h.status === "present").slice(0, 5);
          const presentTxt =
            recentPresent.length > 0
              ? recentPresent
                  .map((h) => `• <b>${h.coursedesc || h.coursecode}</b>: 🟢 <b>PRESENT</b> (${h.note || ""})`)
                  .join("\n")
              : "• No classes marked present yet for Even Sem.";

          await sendTelegram(
            `🟢 <b>Recent Present Marks:</b>\n\n` +
              `${presentTxt}\n\n` +
              `💡 <i>Real-time alert cards are dispatched automatically whenever a class is marked on ERP.</i>`,
          );
          return Response.json({ ok: true, command: "present" });
        }

        if (/^\/(attendance|status|today|check|help)\b/i.test(trimmed) || (allowBare && /^(attendance|status|today|check|help)$/i.test(trimmed))) {
          let rows = getCachedSnapshots();
          let hist = getCachedHistory();
          if (db && isSupabaseConfigured()) {
            try {
              const { data } = await db.from("attendance_snapshot").select("*");
              if (data && data.length > 0) rows = data;
              const { data: histData } = await db.from("attendance_history").select("*").limit(10);
              if (histData && histData.length > 0) hist = histData;
            } catch { }
          }
          if (rows.length === 0 && session?.status === "active" && session.cookies) {
            try {
              const att = await fetchAttendanceHtml(session.cookies, {
                preferredYear: CURRENT_ACADEMIC_YEAR,
                preferredSemester: CURRENT_SEMESTER_ID,
              });
              if (att.ok) {
                const parsed = parseAttendanceTable(att.html);
                if (parsed.length > 0) {
                  await checkAndNotifyAttendanceChanges(parsed, db);
                  rows = parsed;
                  hist = getCachedHistory();
                }
              }
            } catch { }
          }

          const conducted = (rows ?? []).reduce((s, r) => s + (r.total_conducted || 0), 0);
          const attended = (rows ?? []).reduce((s, r) => s + (r.total_attended || 0), 0);
          const absent = Math.max(conducted - attended, 0);
          const pctVal = conducted > 0 ? ((attended / conducted) * 100).toFixed(1) : "0.0";

          const recentPresent = (hist ?? []).filter((h) => h.status === "present").slice(0, 5);
          const presentTxt =
            recentPresent.length > 0
              ? recentPresent.map((h) => `• <b>${h.coursedesc || h.coursecode}</b>: 🟢 <b>PRESENT</b>`).join("\n")
              : rows.length > 0
                ? "• All tracked courses in sync."
                : "• No Even Sem classes synced yet — use <code>/login</code> or <code>/sync</code>.";

          await sendTelegram(
            `📊 <b>Class Companion Status (${CURRENT_SEMESTER_LABEL})</b>\n` +
              `• Overall Attendance: <b>${pctVal}%</b> (${attended}/${conducted} classes)\n` +
              `• Total Absent Hours: <b>${absent}</b>\n` +
              `• ERP Session: ${session?.status === "active" ? "✅ Active" : session?.status === "waiting_captcha" ? "⏳ Waiting CAPTCHA" : "⚠️ Needs Login (/login)"}\n\n` +
              `🟢 <b>Recent Present Marks:</b>\n` +
              `${presentTxt}\n\n` +
              `💡 <b>Commands available:</b>\n` +
              `• <code>/next</code> — check your next class, room & timing\n` +
              `• <code>/present</code> — view recent present courses\n` +
              `• <code>/report</code> — generate overall subject averages report\n` +
              `• <code>/login</code> — request fresh ERP login CAPTCHA\n` +
              `• <code>/bunk dd-mm-yyyy day</code> — calculate bunk drop\n` +
              `• <code>/sync</code> — trigger live ERP sync`,
          );
          return Response.json({ ok: true, command: "status" });
        }

        if (/^\/sync\b/i.test(trimmed) || (allowBare && /^sync$/i.test(trimmed))) {
          if (!session || !session.cookies || session.status !== "active") {
            await sendTelegram("⚠️ ERP session is not active. Starting fresh login...");
            await startErpLogin();
            return Response.json({ ok: false, error: "session not active" });
          }
          const att = await fetchAttendanceHtml(session.cookies, {
            preferredYear: CURRENT_ACADEMIC_YEAR,
            preferredSemester: CURRENT_SEMESTER_ID,
          });
          if (att.ok) {
            if (att.cookies && att.cookies !== session.cookies) {
              await saveSession(db, { cookies: att.cookies, status: "active" });
            }
            const rows = parseAttendanceTable(att.html);
            if (rows.length > 0) {
              await checkAndNotifyAttendanceChanges(rows, db);
              const conducted = rows.reduce((s, r) => s + r.total_conducted, 0);
              const attended = rows.reduce((s, r) => s + r.total_attended, 0);
              const pctVal = conducted > 0 ? ((attended / conducted) * 100).toFixed(1) : "0.0";
              await sendTelegram(
                `✅ <b>Synced Attendance (${CURRENT_SEMESTER_LABEL})</b>\n` +
                  `📊 Overall Attendance: <b>${pctVal}%</b> (${attended}/${conducted} classes)\n` +
                  `📚 Tracked Courses: <b>${rows.length} components</b>`,
              );
              return Response.json({ ok: true, synced: rows.length });
            } else {
              await sendTelegram(
                `✅ <b>Connected to KL ERP (${CURRENT_SEMESTER_LABEL})</b>\n` +
                  `ℹ️ Even Sem register currently shows 0 marked classes yet.`,
              );
              return Response.json({ ok: true, synced: 0 });
            }
          }
          await saveSession(db, { status: "expired" });
          await sendTelegram("⚠️ ERP session expired. Sending fresh login CAPTCHA...");
          await startErpLogin();
          return Response.json({ ok: false, error: "fetch failed" });
        }

        if (startsWithSlash) {
          await sendTelegram(
            "❓ Unknown command. Available: <code>/login</code>, <code>/sync</code>, <code>/status</code>, <code>/report</code>, <code>/next</code>, <code>/present</code>, <code>/bunk</code>",
          );
          return Response.json({ ok: true, ignored: "unknown command" });
        }

        // 4. Parse credentials / CAPTCHA reply
        const tokens = trimmed.split(/\s+/);
        let erpUser = (process.env["ERP_USERNAME"] || ERP_USERNAME).trim();
        let erpPass = (process.env["ERP_PASSWORD"] || ERP_PASSWORD).trim();
        let erpCaptcha = "";

        if (tokens.length >= 3) {
          erpUser = tokens[0]!;
          erpPass = tokens[1]!;
          erpCaptcha = tokens[tokens.length - 1]!.replace(/[^A-Za-z0-9]/g, "");
        } else {
          erpCaptcha = tokens[tokens.length - 1]!.replace(/[^A-Za-z0-9]/g, "");
        }

        if (!erpCaptcha) return Response.json({ ok: true, ignored: "no captcha in text" });

        if (!session || session.status !== "waiting_captcha" || !session.cookies) {
          if (session?.status === "active" && !isReplyToPhoto) {
            await sendTelegram(
              `✅ Your KL ERP session (<b>${CURRENT_SEMESTER_LABEL}</b>) is already active!\n` +
                `Send <code>/sync</code> to fetch attendance now, or <code>/login</code> to request a fresh CAPTCHA.`,
            );
            return Response.json({ ok: true, note: "already active" });
          }

          await sendTelegram(
            "🔄 <b>Session Refreshed</b>\n" +
              "The previous CAPTCHA had expired or wasn't active. Generating a brand new CAPTCHA for you now...",
          );
          await startErpLogin();
          return Response.json({ ok: true, note: "started fresh login" });
        }

        const loginRes = await submitErpLogin(erpUser, erpPass, erpCaptcha);

        if (!loginRes.ok) {
          await sendTelegram(
            `❌ <b>Login Failed:</b> ${loginRes.message || "Invalid CAPTCHA or credentials"}\n` +
              `Sending a fresh CAPTCHA image now...`,
          );
          await startErpLogin();
          return Response.json({ ok: false, error: loginRes.message });
        }

        return Response.json({ ok: true, login: "active", rowsParsed: loginRes.rowsParsed });
      },
    },
  },
});
