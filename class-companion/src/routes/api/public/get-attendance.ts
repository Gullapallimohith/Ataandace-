import { createFileRoute } from "@tanstack/react-router";

// Throttle live ERP fallback fetches from passive dashboard 10s polls
let lastLiveErpFetchTime = 0;

export const Route = createFileRoute("/api/public/get-attendance")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const {
          admin,
          getCachedSnapshots,
          getCachedHistory,
          saveCachedSnapshots,
          getSession,
          saveSession,
          isSupabaseConfigured,
          SEMESTER_DATA,
          ODD_2026_2027_HISTORY,
          CURRENT_SEMESTER_KEY,
          CURRENT_SEMESTER_LABEL,
          CURRENT_ACADEMIC_YEAR,
          CURRENT_SEMESTER_ID,
          fetchAttendanceHtml,
          parseAttendanceTable,
        } = await import("@/lib/erp.server");

        const url = new URL(request.url);
        const semesterKey = url.searchParams.get("semesterKey") || CURRENT_SEMESTER_KEY;
        const semConfig = SEMESTER_DATA[semesterKey] ?? SEMESTER_DATA[CURRENT_SEMESTER_KEY];
        const db = isSupabaseConfigured() ? admin() : null;
        const session = await getSession(db);

        let snapshots: any[] = [];
        let history: any[] = [];

        // For current semester (2026-2027 Even Sem), load live snapshots / cache / Supabase / live ERP
        if (semesterKey === CURRENT_SEMESTER_KEY) {
          if (db && isSupabaseConfigured()) {
            try {
              const { data } = await db.from("attendance_snapshot").select("*").order("coursecode");
              if (data && data.length > 0) snapshots = data;

              const { data: histData } = await db
                .from("attendance_history")
                .select("*")
                .order("created_at", { ascending: false })
                .limit(100);
              if (histData && histData.length > 0) history = histData;
            } catch {}
          }

          if (snapshots.length === 0) {
            snapshots = getCachedSnapshots();
          }
          if (history.length === 0) {
            history = getCachedHistory();
          }

          // If container cache is empty and ERP session is active, fetch live 2026-2027 Even Sem rows (throttled to >= 90s)
          if (
            snapshots.length === 0 &&
            session?.status === "active" &&
            session.cookies &&
            Date.now() - lastLiveErpFetchTime > 90_000
          ) {
            lastLiveErpFetchTime = Date.now();
            try {
              const att = await fetchAttendanceHtml(session.cookies, {
                preferredYear: CURRENT_ACADEMIC_YEAR,
                preferredSemester: CURRENT_SEMESTER_ID,
              });
              if (att.ok) {
                const parsed = parseAttendanceTable(att.html);
                if (parsed.length > 0) {
                  saveCachedSnapshots(parsed);
                  snapshots = parsed;
                  const { syncCloudCourseStats } = await import("@/lib/cloud-store.server");
                  await syncCloudCourseStats(parsed);
                }
              } else {
                await saveSession(db, { status: "expired" });
              }
            } catch {}
          }
        } else {
          // If viewing 2026-2027 Odd Sem or earlier archived semesters
          let liveFetched = false;
          try {
            if (session?.cookies && session.status === "active" && semConfig) {
              const att = await fetchAttendanceHtml(session.cookies, {
                preferredYear: semConfig.academicYear,
                preferredSemester: semConfig.semesterId,
              });
              if (att.ok) {
                const parsed = parseAttendanceTable(att.html);
                if (parsed.length > 0) {
                  snapshots = parsed;
                  liveFetched = true;
                }
              }
            }
          } catch {}

          if (!liveFetched && semConfig?.courses) {
            snapshots = semConfig.courses;
          }
          if (semesterKey === "2026-2027_odd") {
            history = ODD_2026_2027_HISTORY;
          }
        }

        const refreshedSession = await getSession(db);
        const sessionStatus = refreshedSession?.status ?? "expired";

        return Response.json({
          ok: true,
          semesterKey,
          semesterLabel: semConfig?.label ?? CURRENT_SEMESTER_LABEL,
          academicYear: semConfig?.academicYear ?? CURRENT_ACADEMIC_YEAR,
          semesterId: semConfig?.semesterId ?? CURRENT_SEMESTER_ID,
          snapshots,
          history,
          sessionStatus,
          count: snapshots.length,
        });
      },
    },
  },
});
