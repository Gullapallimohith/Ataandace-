import { createFileRoute } from "@tanstack/react-router";
import fs from "node:fs";
import path from "node:path";

const TMP_SENT_FILE = fs.existsSync("/tmp")
  ? path.join("/tmp", ".sent-period-reminders.json")
  : path.join(process.cwd(), ".sent-period-reminders.json");

function getSentAlerts(): Set<string> {
  try {
    if (fs.existsSync(TMP_SENT_FILE)) {
      const data = JSON.parse(fs.readFileSync(TMP_SENT_FILE, "utf-8"));
      if (Array.isArray(data)) return new Set(data);
    }
  } catch {}
  return new Set();
}

function recordSentAlert(key: string) {
  try {
    const alerts = getSentAlerts();
    alerts.add(key);
    const list = Array.from(alerts).slice(-60);
    fs.writeFileSync(TMP_SENT_FILE, JSON.stringify(list), "utf-8");
  } catch {}
}

const CAPTCHA_REPROMPT_COOLDOWN_MS = 30 * 60 * 1000;

const runnerHandler = async () => {
  const {
    admin,
    getSession,
    saveSession,
    sendTelegram,
    startErpLogin,
    fetchAttendanceHtml,
    parseAttendanceTable,
    isSupabaseConfigured,
    isSyncEnabled,
    checkAndNotifyAttendanceChanges,
    sendWeeklyAttendanceReport,
    ensureTelegramWebhook,
    CURRENT_ACADEMIC_YEAR,
    CURRENT_SEMESTER_ID,
  } = await import("@/lib/erp.server");
  const { PERIODS, istNow, getTimetable } = await import("@/lib/timetable");
  const { isTimetableAlertSent, markTimetableAlertSent } = await import("@/lib/cloud-store.server");

  const db = isSupabaseConfigured() ? admin() : null;
  const syncActive = await isSyncEnabled(db);

  // Auto-heal Telegram webhook if unregistered (cached 5m in warm containers)
  await ensureTelegramWebhook().catch(() => false);

  const { day, minutes, timeString } = istNow();
  const istDate = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const todayDate = istDate.toISOString().slice(0, 10);
  const isSunday = day === null;

  const results: {
    day: string | null;
    time: string;
    syncActive: boolean;
    notified: string | null;
    attendance: Record<string, unknown> | null;
    timetableError?: string;
    weeklyReportSent?: boolean;
    weeklyError?: string;
  } = {
    day: day ?? "Sun",
    time: timeString,
    syncActive,
    notified: null,
    attendance: null,
  };

  if (!syncActive) {
    return Response.json({ ok: true, skipped: "sync disabled", ...results });
  }

  const sentAlerts = getSentAlerts();

  // 1. Timetable Reminders (10m before & at start time) — Mon to Sat
  if (day) {
    try {
      const timetable = await getTimetable(db);

      for (const period of PERIODS) {
        if (period.isBreak) continue;
        const slot = timetable[day]?.[period.key];
        if (!slot) continue;

        const alert10mKey = `10m_${todayDate}_${day}_${period.key}`;
        const alertNowKey = `now_${todayDate}_${day}_${period.key}`;

        // 10-Minute Reminder Window
        if (minutes >= period.start - 10 && minutes < period.start) {
          const sent = sentAlerts.has(alert10mKey) || (await isTimetableAlertSent(alert10mKey));
          if (!sent) {
            recordSentAlert(alert10mKey);
            await markTimetableAlertSent(alert10mKey);
            const venueInfo = slot.venue ? ` (${slot.venue})` : "";
            await sendTelegram(
              `📚 Period ${period.label.replace("P", "")} starting in 10 mins: ${slot.coursecode} · ${slot.section} · Room ${slot.room}${venueInfo}`,
            );
            results.notified = `${period.key}_10m`;
            break;
          }
        }

        // At Start Window (first 5 minutes of period)
        if (minutes >= period.start && minutes <= period.start + 5) {
          const sent = sentAlerts.has(alertNowKey) || (await isTimetableAlertSent(alertNowKey));
          if (!sent) {
            recordSentAlert(alertNowKey);
            await markTimetableAlertSent(alertNowKey);
            const venueInfo = slot.venue ? ` (${slot.venue})` : "";
            await sendTelegram(
              `📚 Period ${period.label.replace("P", "")} starting now: ${slot.coursecode} · ${slot.section} · Room ${slot.room}${venueInfo}`,
            );
            results.notified = `${period.key}_now`;
            break;
          }
        }
      }
    } catch (err: unknown) {
      results.timetableError = err instanceof Error ? err.message : String(err);
    }
  }

  // 2. Weekly Attendance Report Check (Sunday 9:00 AM IST or Saturday 5:00 PM IST)
  const isWeeklyReportWindow =
    (isSunday && minutes >= 9 * 60 && minutes < 9 * 60 + 20) ||
    (day === "Sat" && minutes >= 17 * 60 && minutes < 17 * 60 + 20);

  if (isWeeklyReportWindow) {
    const weeklyKey = `weekly_${todayDate}`;
    const sent = sentAlerts.has(weeklyKey) || (await isTimetableAlertSent(weeklyKey));
    if (!sent) {
      recordSentAlert(weeklyKey);
      await markTimetableAlertSent(weeklyKey);
      try {
        await sendWeeklyAttendanceReport();
        results.weeklyReportSent = true;
      } catch (err: unknown) {
        results.weeklyError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // 3. Attendance Polling from KL University ERP (2026 - 2027 Even Sem)
  // Only auto-prompt CAPTCHAs during daytime/college hours (07:30 - 22:00 IST, Mon-Sat) with 30m cooldown
  const isDaytimeWindow = !isSunday && minutes >= 7 * 60 + 30 && minutes < 22 * 60;

  try {
    const session = await getSession(db);
    if (!session || session.status !== "active" || !session.cookies) {
      if (session?.status === "waiting_captcha") {
        const elapsedMs = session.ts ? Date.now() - session.ts : 0;
        if (elapsedMs < CAPTCHA_REPROMPT_COOLDOWN_MS || !isDaytimeWindow) {
          results.attendance = {
            ok: false,
            error: "waiting for captcha reply in telegram",
            sentAgoMins: Math.round(elapsedMs / 60000),
          };
        } else {
          const loginRes = await startErpLogin();
          results.attendance = {
            ok: false,
            error: "captcha expired, re-prompted",
            loginPrompted: loginRes.ok,
          };
        }
      } else if (isDaytimeWindow) {
        const loginRes = await startErpLogin();
        results.attendance = {
          ok: false,
          error: "session not active",
          loginPrompted: loginRes.ok,
        };
      } else {
        results.attendance = {
          ok: false,
          error: "session not active (outside college hours; send /login anytime)",
        };
      }
    } else {
      const { html, cookies, ok } = await fetchAttendanceHtml(session.cookies, {
        preferredYear: CURRENT_ACADEMIC_YEAR,
        preferredSemester: CURRENT_SEMESTER_ID,
      });
      if (!ok) {
        await saveSession(db, { status: "expired" });
        let renewed = false;
        if (isDaytimeWindow) {
          const loginRes = await startErpLogin();
          renewed = loginRes.ok;
        }
        results.attendance = { ok: false, session: "expired", renewed };
      } else {
        if (cookies && cookies !== session.cookies) {
          await saveSession(db, { cookies, status: "active" });
        }
        const rows = parseAttendanceTable(html);
        if (rows.length > 0) {
          const { changes } = await checkAndNotifyAttendanceChanges(rows, db);
          results.attendance = {
            ok: true,
            parsed: rows.length,
            changesCount: changes.length,
            changes,
          };
        } else {
          results.attendance = { ok: true, parsed: 0 };
        }
      }
    }
  } catch (err: unknown) {
    results.attendance = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return Response.json({ ok: true, ...results });
};

export const Route = createFileRoute("/api/public/cloud-runner")({
  server: { handlers: { GET: runnerHandler, POST: runnerHandler } },
});
