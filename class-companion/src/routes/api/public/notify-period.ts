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

const handler = async () => {
  const { sendTelegram, admin, isSupabaseConfigured, isSyncEnabled } = await import("@/lib/erp.server");
  const { PERIODS, istNow, getTimetable } = await import("@/lib/timetable");
  const { isTimetableAlertSent, markTimetableAlertSent } = await import("@/lib/cloud-store.server");

  const db = isSupabaseConfigured() ? admin() : null;
  const syncActive = await isSyncEnabled(db);
  if (!syncActive) {
    return Response.json({ ok: true, skipped: "sync disabled" });
  }

  const { day, minutes, dateString } = istNow();
  if (!day) return Response.json({ ok: true, skipped: "weekend" });

  const timetable = await getTimetable(db);
  const sentAlerts = getSentAlerts();

  for (const period of PERIODS) {
    if (period.isBreak) continue;
    const slot = timetable[day]?.[period.key];
    if (!slot) continue;

    const alert10mKey = `10m_${dateString}_${day}_${period.key}`;

    // 10-minute reminder window (fires once 10-12 mins before class starts)
    if (minutes >= period.start - 12 && minutes < period.start) {
      const sent = sentAlerts.has(alert10mKey) || (await isTimetableAlertSent(alert10mKey));
      if (sent) continue;
      recordSentAlert(alert10mKey);
      await markTimetableAlertSent(alert10mKey);
      const minsLeft = period.start - minutes;
      const timeLabel = minsLeft >= 8 && minsLeft <= 12 ? "10 mins" : `${minsLeft} mins`;
      const venueInfo = slot.venue ? ` (${slot.venue})` : "";
      await sendTelegram(
        `📚 Period ${period.label.replace("P", "")} starting in ${timeLabel}: ${slot.coursecode} · ${slot.section} · Room ${slot.room}${venueInfo}`,
      );
      return Response.json({ ok: true, notified: `${period.key}_10m` });
    }
  }

  return Response.json({ ok: true, notified: null });
};

export const Route = createFileRoute("/api/public/notify-period")({
  server: { handlers: { GET: handler, POST: handler } },
});
