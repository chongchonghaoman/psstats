import { cup, icon } from "./icons.js?v=social-1";
import { t, fmtNumber, percent, duration, gradeLabel, formatDate } from "./i18n.js?v=gsap-1";

const escape = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const bdi = v => `<bdi>${escape(v)}</bdi>`;
const clock = value => formatDate(value, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Asia/Shanghai" });

const selectedMonths = new WeakMap();
const selectedDays = new WeakMap();
const selectedScopes = new WeakMap();
const selectedRhythms = new WeakMap();

function monthLabel(iso) {
  const [y, m] = iso.split("-");
  return formatDate(new Date(Date.UTC(Number(y), Number(m) - 1, 15, 12)), { year: "numeric", month: "long", timeZone: "UTC" });
}

function shortMonthLabel(iso) {
  const [y, m] = iso.split("-");
  return formatDate(new Date(Date.UTC(Number(y), Number(m) - 1, 15, 12)), { month: "short", timeZone: "UTC" });
}

function periodPartForHour(hour) {
  if (hour >= 6 && hour < 12) return t("activity.partMorning");
  if (hour >= 12 && hour < 18) return t("activity.partAfternoon");
  if (hour >= 18) return t("activity.partEvening");
  return t("activity.partNight");
}

function weekdayShortLabel(dow) {
  // 2024-01-07 is Sunday (dow 0)
  return formatDate(new Date(Date.UTC(2024, 0, 7 + dow, 12)), { weekday: "short", timeZone: "UTC" });
}

function hourLabel(h) {
  return String((h + 24) % 24).padStart(2, "0") + ":00";
}

function rangeLabel(pair) {
  if (!pair) return "";
  return `${hourLabel(pair[0])}–${hourLabel(pair[1])}`;
}

// Monotone cubic Hermite spline (Fritsch-Carlson) prevents overshoots below the baseline.
function curveGeometry(values, width, yTop, yBottom) {
  const peak = Math.max(1, ...values);
  const pts = values.map((v, i) => ({
    x: (i / 23) * width,
    y: yBottom - (Math.max(0, v) / peak) * (yBottom - yTop),
    v
  }));
  const n = pts.length;
  const d = new Array(n).fill(0);
  const m = new Array(n).fill(0);
  for (let i = 0; i < n - 1; i++) {
    d[i] = (pts[i + 1].y - pts[i].y) / (pts[i + 1].x - pts[i].x);
  }
  m[0] = d[0];
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) m[i] = 0;
    else m[i] = (d[i - 1] + d[i]) / 2;
  }
  m[n - 1] = d[n - 2];
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const s = a * a + b * b;
    if (s > 9) {
      const k = 3 / Math.sqrt(s);
      m[i] = k * a * d[i];
      m[i + 1] = k * b * d[i];
    }
  }
  let stroke = `M ${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const dx = (pts[i + 1].x - pts[i].x) / 3;
    const cp1x = (pts[i].x + dx).toFixed(1);
    const cp1y = Math.min(yBottom, Math.max(yTop, pts[i].y + m[i] * dx)).toFixed(1);
    const cp2x = (pts[i + 1].x - dx).toFixed(1);
    const cp2y = Math.min(yBottom, Math.max(yTop, pts[i + 1].y - m[i + 1] * dx)).toFixed(1);
    stroke += ` C ${cp1x},${cp1y} ${cp2x},${cp2y} ${pts[i + 1].x.toFixed(1)},${pts[i + 1].y.toFixed(1)}`;
  }
  const area = `${stroke} L ${width},${yBottom} L 0,${yBottom} Z`;
  let best = pts[0];
  for (const p of pts) if (p.v > best.v) best = p;
  return { stroke, area, peakPoint: best };
}

function awardList(trophies, gameHref) {
  const groups = new Map();
  for (const row of trophies) {
    const key = row.date || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([day, rows]) => {
    const heading = day ? formatDate(day, { dateStyle: "long", timeZone: "Asia/Shanghai" }) : t("activity.unknownDate");
    return `<section class="award-day"><h2>${escape(heading)}</h2>${rows.map(row => {
      const grade = gradeLabel(row.grade);
      return `<a class="event-row" href="${escape(gameHref(row.titleId))}"><span class="event-cup">${row.grade && row.grade !== "unknown" ? cup(row.grade, 27) : icon("trophies", 24)}</span>
        <span class="event-copy"><strong>${bdi(row.name || t("activity.unknownTrophy"))}</strong><small>${bdi(row.game || t("activity.unknownGame"))} · ${escape(grade)}</small></span>
        ${row.time != null ? "<time>" + escape(clock(row.time)) + "</time>" : ""}${icon("right", 14)}</a>`;
    }).join("")}</section>`;
  }).join("");
}

export function mountActivity(container, data, {
  mode = "recap",
  gameHref = id => "#/game/" + encodeURIComponent(id) + "/trophies",
  gameDetailHref = id => "#/game/" + encodeURIComponent(id),
  coverHtml = () => "",
  platformTag = (_id, platform) => platform ? `<span class="recap-platform" dir="ltr">${escape(String(platform).toUpperCase())}</span>` : ""
} = {}) {
  const activity = data.activity || data;
  const timeline = mode === "timeline";
  const monthsDesc = activity.months || [];
  const monthsAsc = [...monthsDesc].reverse();

  let month = monthsDesc.find(m => m.month === selectedMonths.get(activity)) || monthsDesc[0];
  let scope = selectedScopes.get(activity) || "all";
  let rhythmFilter = selectedRhythms.get(activity) || "all";

  container.className = timeline ? "activity-view" : "activity-view is-recap";

  const dayMap = new Map((activity.daily || []).map(row => [row.date, row]));
  const trophyDates = new Map();
  for (const row of activity.trophies || []) {
    if (row.date) trophyDates.set(row.date, (trophyDates.get(row.date) || 0) + 1);
  }

  function defaultDayForMonth(m) {
    if (!m) return 1;
    const saved = selectedDays.get(activity);
    if (saved && saved.month === m.month) return saved.day;
    const [y, mo] = m.month.split("-").map(Number);
    const len = new Date(Date.UTC(y, mo, 0, 12)).getUTCDate();
    let bestDay = null;
    let bestSec = -1;
    let firstTrophyDay = null;
    for (let d = 1; d <= len; d++) {
      const iso = `${m.month}-${String(d).padStart(2, "0")}`;
      const sec = dayMap.get(iso)?.seconds || 0;
      if (sec > bestSec) { bestSec = sec; bestDay = d; }
      if (!firstTrophyDay && trophyDates.has(iso)) firstTrophyDay = d;
    }
    if (bestSec > 0 && bestDay) return bestDay;
    if (firstTrophyDay) return firstTrophyDay;
    return 1;
  }

  let activeDay = defaultDayForMonth(month);

  function renderHero(summary, rhythm) {
    const isAll = scope === "all" || !month;
    const mGames = month?.mostPlayed || [];
    const topGame = isAll ? summary.topGame : mGames[0] || summary.topGame;
    const artHtml = topGame ? coverHtml(topGame.titleId, true) : "";
    const eyebrow = isAll
      ? t("activity.allPlaytime")
      : t("activity.monthPlaytime", { month: monthLabel(month.month) });
    const heroSeconds = isAll ? summary.headlineSeconds : month.seconds;
    const hoursMarkup = heroSeconds > 0
      ? escape(duration(heroSeconds, true))
      : escape(t("activity.notRecorded"));

    const parts = [];
    if (isAll) {
      if (rhythm.sessionCount > 0) parts.push(t("activity.heroSessions", { count: rhythm.sessionCount }));
      const allPeak = rhythm.peakWindow?.all;
      if (rhythm.peakWindow?.bestWeekday != null && allPeak) {
        const period = `${weekdayShortLabel(rhythm.peakWindow.bestWeekday)} ${periodPartForHour(allPeak[0])}`;
        parts.push(t("activity.heroPeakOften", { period }));
      }
      if (rhythm.avgSessionSec > 0) parts.push(t("activity.heroAvg", { duration: duration(rhythm.avgSessionSec, true) }));
    } else {
      if (month.mostPlayed?.[0]) parts.push(bdi(month.mostPlayed[0].name));
      parts.push(t("activity.activeDaysBadge", { days: month.activeDays }));
    }

    const col1Label = escape(t("games.gameCount"));
    const col1Val = escape(t("games.count", { count: isAll ? summary.gamesCount : month.gamesCount }));
    const platTotal = isAll ? summary.platinumTrophies : month.platinums;
    const col2Label = platTotal > 0 ? escape(t("activity.trophyPlat", { plat: platTotal })) : escape(t("activity.trophies"));
    const col2Val = fmtNumber(isAll ? summary.earnedTrophies : month.trophies);
    const col3Label = isAll && summary.longestStreak > 0
      ? escape(t("activity.streakDays", { streak: summary.longestStreak }))
      : escape(t("activity.playDays"));
    const col3Val = escape(t("activity.daysCount", { count: isAll ? summary.activeDays : month.activeDays }));

    return `
      <section class="recap-card recap-hero" aria-label="${escape(t("ui.recap"))}">
        <div class="recap-hero-backdrop">${artHtml}</div>
        <div class="recap-hero-body">
          <p class="recap-hero-eyebrow">${escape(eyebrow)}</p>
          <div class="recap-hero-hours">${hoursMarkup}</div>
          ${parts.length ? `<p class="recap-hero-insight">${parts.map(p => p.includes("<bdi>") ? p : escape(p)).join(" · ")}</p>` : ""}
          <dl class="recap-hero-metrics">
            <div class="recap-metric-col"><dt>${col1Label}</dt><dd>${col1Val}</dd></div>
            <div class="recap-metric-col"><dt>${col2Label}</dt><dd>${escape(col2Val)}</dd></div>
            <div class="recap-metric-col"><dt>${col3Label}</dt><dd>${col3Val}</dd></div>
          </dl>
        </div>
      </section>`;
  }

  function renderRhythmCard(rhythm) {
    if (!rhythm || rhythm.sessionCount <= 0) return "";
    const allHours = rhythm.weekdayHours.map((v, i) => v + (rhythm.weekendHours[i] || 0));
    const hasWeekday = rhythm.weekdaySeconds > 0;
    const hasWeekend = rhythm.weekendSeconds > 0;

    let mainSeries = rhythmFilter === "weekday" ? rhythm.weekdayHours
      : rhythmFilter === "weekend" ? rhythm.weekendHours
      : (hasWeekend ? rhythm.weekendHours : allHours);
    if (rhythmFilter === "weekend" && !hasWeekend) mainSeries = allHours;
    if (rhythmFilter === "weekday" && !hasWeekday) mainSeries = allHours;

    const maxAll = Math.max(1, ...rhythm.weekendHours, ...rhythm.weekdayHours, ...allHours);
    const normMain = mainSeries.map(v => (v / maxAll) * 100);
    const normWkday = rhythm.weekdayHours.map(v => (v / maxAll) * 100);
    const gMain = curveGeometry(normMain, 326, 10, 88);
    const gWkday = curveGeometry(normWkday, 326, 10, 88);
    const showBoth = rhythmFilter === "all" && hasWeekday && hasWeekend;

    const peakWin = rhythmFilter === "weekday" ? rhythm.peakWindow.weekday
      : rhythmFilter === "weekend" ? rhythm.peakWindow.weekend
      : rhythm.peakWindow.all;

    let subtitle = t("activity.nightShare", { pct: percent(rhythm.nightShare) });
    if (rhythmFilter === "weekend" && rhythm.weekendSeconds > 0) subtitle = t("activity.weekendTotal", { duration: duration(rhythm.weekendSeconds, true) });
    else if (rhythmFilter === "weekday" && rhythm.weekdaySeconds > 0) subtitle = t("activity.weekdayTotal", { duration: duration(rhythm.weekdaySeconds, true) });

    const { short, medium, long } = rhythm.buckets;
    const total = Math.max(1, rhythm.sessionCount);
    const pLong = Math.round((long / total) * 100);
    const pMed = Math.round((medium / total) * 100);
    const pShort = Math.max(0, 100 - pLong - pMed);

    const segs = [
      ["all", t("activity.filterAll")],
      ["weekend", t("activity.filterWeekend")],
      ["weekday", t("activity.filterWeekday")]
    ].map(([k, label]) => `<button type="button" data-recap-rhythm="${k}" aria-pressed="${rhythmFilter === k}">${escape(label)}</button>`).join("");

    const keyMarkup = showBoth
      ? `<div class="recap-curve-keys"><span class="recap-curve-key"><i class="recap-line-swatch"></i>${escape(t("activity.filterWeekend"))}</span><span class="recap-curve-key"><i class="recap-line-swatch is-dashed"></i>${escape(t("activity.filterWeekday"))}</span></div>`
      : `<div class="recap-curve-keys"><span class="recap-curve-key"><i class="recap-line-swatch"></i>${escape(t(rhythmFilter === "weekday" ? "activity.filterWeekday" : rhythmFilter === "weekend" ? "activity.filterWeekend" : "activity.filterAll"))}</span></div>`;

    return `
      <section class="recap-card" aria-label="${escape(t("activity.rhythmTitle"))}">
        <div class="recap-card-head">
          <div class="recap-card-title">
            <h2>${escape(t("activity.rhythmTitle"))}</h2>
            <p>${escape(subtitle)}</p>
          </div>
          <div class="recap-mini-segments" role="group" aria-label="${escape(t("activity.rhythmTitle"))}">${segs}</div>
        </div>
        <div class="recap-rhythm-wrap">
          <div class="recap-curve-area">
            <svg class="recap-curve-svg" viewBox="0 0 326 96" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id="recapCurveFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stop-color="var(--blue)" stop-opacity="0.28"/>
                  <stop offset="100%" stop-color="var(--blue)" stop-opacity="0.01"/>
                </linearGradient>
              </defs>
              <line x1="81.5" y1="8" x2="81.5" y2="88" stroke="var(--sep)" stroke-width="0.6" stroke-dasharray="2 4"/>
              <line x1="163" y1="8" x2="163" y2="88" stroke="var(--sep)" stroke-width="0.6" stroke-dasharray="2 4"/>
              <line x1="244.5" y1="8" x2="244.5" y2="88" stroke="var(--sep)" stroke-width="0.6" stroke-dasharray="2 4"/>
              <line x1="0" y1="88" x2="326" y2="88" stroke="var(--sep)" stroke-width="1"/>
              ${showBoth ? `<path d="${gWkday.stroke}" fill="none" stroke="var(--dim)" stroke-width="1.7" stroke-dasharray="4 3" stroke-linecap="round" opacity="0.8"/>` : ""}
              <path d="${gMain.area}" fill="url(#recapCurveFill)"/>
              <path d="${gMain.stroke}" fill="none" stroke="var(--blue)" stroke-width="2.4" stroke-linecap="round"/>
              <circle cx="${gMain.peakPoint.x.toFixed(1)}" cy="${gMain.peakPoint.y.toFixed(1)}" r="3.8" fill="var(--panel)" stroke="var(--blue)" stroke-width="2.4"/>
            </svg>
            <div class="recap-curve-axis" dir="ltr">
              <span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span>
            </div>
            <div class="recap-curve-keyrow">
              ${keyMarkup}
              ${peakWin ? `<span dir="ltr">${escape(t("activity.peakRange", { range: rangeLabel(peakWin) }))}</span>` : ""}
            </div>
          </div>
          <div class="recap-pace-section">
            <div class="recap-pace-header">
              <h3>${escape(t("activity.sessionLength"))}</h3>
              <span>${escape(t("activity.heroSessions", { count: rhythm.sessionCount }))}</span>
            </div>
            <div class="recap-stacked-bar" aria-hidden="true">
              ${pLong > 0 ? `<span class="recap-seg-deep" style="width:${pLong}%"></span>` : ""}
              ${pMed > 0 ? `<span class="recap-seg-std" style="width:${pMed}%"></span>` : ""}
              ${pShort > 0 ? `<span class="recap-seg-short" style="width:${pShort}%"></span>` : ""}
            </div>
            <div class="recap-pace-stats">
              <span class="recap-pace-stat"><i class="recap-pace-dot recap-seg-deep"></i>${escape(t("activity.bucketLong"))} <strong>${escape(percent(pLong))}</strong> (${fmtNumber(long)})</span>
              <span class="recap-pace-stat"><i class="recap-pace-dot recap-seg-std"></i>${escape(t("activity.bucketMedium"))} <strong>${escape(percent(pMed))}</strong> (${fmtNumber(medium)})</span>
              <span class="recap-pace-stat"><i class="recap-pace-dot recap-seg-short"></i>${escape(t("activity.bucketShort"))} <strong>${escape(percent(pShort))}</strong> (${fmtNumber(short)})</span>
            </div>
          </div>
        </div>
      </section>`;
  }

  function renderCalendarCard() {
    if (!month) return "";
    const pills = monthsAsc.map(m =>
      `<button type="button" class="recap-month-pill" role="tab" data-recap-month="${m.month}" aria-selected="${m.month === month.month}">${escape(shortMonthLabel(m.month))}${m.isPeak ? '<i class="recap-peak-dot" aria-hidden="true"></i>' : ""}</button>`
    ).join("");

    const [y, mo] = month.month.split("-").map(Number);
    const startOffset = (new Date(Date.UTC(y, mo - 1, 1, 12)).getUTCDay() + 6) % 7;
    const daysInMonth = new Date(Date.UTC(y, mo, 0, 12)).getUTCDate();
    const values = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${month.month}-${String(d).padStart(2, "0")}`;
      values.push(dayMap.get(iso)?.seconds || 0);
    }
    const peakDaySec = Math.max(1, ...values);

    const weekdays = Array.from({ length: 7 }, (_, i) => {
      const date = new Date(Date.UTC(2024, 0, 1 + i, 12));
      return `<span>${escape(formatDate(date, { weekday: "narrow", timeZone: "UTC" }))}</span>`;
    }).join("");

    let cells = '<span class="recap-cal-day is-blank" aria-hidden="true"></span>'.repeat(startOffset);
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${month.month}-${String(d).padStart(2, "0")}`;
      const row = dayMap.get(iso);
      const sec = row?.seconds || 0;
      const tCount = row?.trophies || trophyDates.get(iso) || 0;
      const hasActivity = sec > 0 || tCount > 0;
      let levelAttr = "";
      if (sec > 0) {
        const ratio = sec / peakDaySec;
        const lv = ratio < 0.25 ? 1 : ratio < 0.55 ? 2 : ratio < 0.85 ? 3 : 4;
        levelAttr = ` data-level="${lv}"`;
      } else if (tCount > 0) {
        levelAttr = ` data-level="1"`;
      }
      const cls = `recap-cal-day${hasActivity ? " has-activity" : ""}${d === activeDay ? " is-selected" : ""}`;
      const aria = `${formatDate(new Date(Date.UTC(y, mo - 1, d, 12)), { dateStyle: "long", timeZone: "UTC" })} · ${sec > 0 ? duration(sec, true) : t("activity.noRecord")}`;
      cells += `<button type="button" class="${cls}"${levelAttr} data-recap-day="${d}" aria-label="${escape(aria)}">${fmtNumber(d)}${tCount > 0 ? '<i class="recap-trophy-dot" aria-hidden="true"></i>' : ""}</button>`;
    }

    const activeIso = `${month.month}-${String(activeDay).padStart(2, "0")}`;
    const activeRow = dayMap.get(activeIso);
    const activeTrophies = activeRow?.trophies || trophyDates.get(activeIso) || 0;
    const activeDateLabel = formatDate(new Date(Date.UTC(y, mo - 1, activeDay, 12)), { month: "short", day: "numeric", weekday: "short", timeZone: "UTC" });
    const leftParts = [`<strong>${escape(activeDateLabel)}</strong>`];
    if (activeRow?.seconds > 0) {
      leftParts.push(escape(duration(activeRow.seconds, true)));
      if (activeRow.topName) leftParts.push(bdi(activeRow.topName));
    } else if (activeTrophies > 0) {
      leftParts.push(escape(t("activity.notRecorded")));
    } else {
      leftParts.push(escape(t("activity.dayOff")));
    }
    const rightAward = activeTrophies > 0
      ? `<span class="recap-day-readout-award">${escape(t("activity.trophyCount", { count: activeTrophies }))}</span>`
      : `<span>${escape(activeRow?.seconds > 0 ? t("activity.noNewTrophies") : "—")}</span>`;

    const monthTime = month.recorded ? duration(month.seconds, true) : t("activity.notRecorded");

    return `
      <section class="recap-card" aria-label="${escape(t("activity.calendar"))}">
        <div class="recap-card-head">
          <div class="recap-card-title"><h2>${escape(t("activity.calendar"))}</h2></div>
          <span class="recap-head-pill">${escape(t("activity.activeDaysBadge", { days: month.activeDays }))}</span>
        </div>
        <div class="recap-month-pills" role="tablist" aria-label="${escape(t("activity.month"))}">${pills}</div>
        <div class="recap-cal-stage" data-recap-cal-stage>
          <div class="recap-cal-meta">
            <strong>${escape(monthLabel(month.month))} · ${escape(monthTime)}</strong>
            ${month.isPeak ? `<span>${escape(t("activity.peakMonth"))}</span>` : ""}
          </div>
          <div class="recap-weekdays" aria-hidden="true">${weekdays}</div>
          <div class="recap-cal-grid">${cells}</div>
          <div class="recap-day-readout">
            <span>${leftParts.join(" · ")}</span>
            ${rightAward}
          </div>
        </div>
      </section>`;
  }

  function renderHighlightsCard(summary) {
    const isAll = scope === "all" || !month;
    const list = isAll ? (summary.topAllTimeGames || []) : (month?.mostPlayed || []);
    const trophyTotal = isAll ? summary.earnedTrophies : month.trophies;
    const heading = isAll
      ? t("activity.allMainGames")
      : t("activity.monthMainGames", { month: shortMonthLabel(month.month) });
    const badge = isAll
      ? t("activity.trophyCount", { count: trophyTotal })
      : t("activity.newTrophies", { count: trophyTotal });

    const totalSec = Math.max(1, list.reduce((sum, g) => sum + (Number(g.seconds) || 0), 0));
    const rows = list.map(g => {
      const pct = Math.max(1, Math.round(((Number(g.seconds) || 0) / totalSec) * 100));
      const trophyText = g.trophies > 0
        ? `${t("activity.trophyCount", { count: g.trophies })}${g.platinums > 0 ? " · " + t("activity.platSuffix") : ""}`
        : "";
      const meta = [percent(pct), trophyText].filter(Boolean).join(" · ");
      return `
        <li>
          <a class="recap-game-row" href="${escape(gameDetailHref(g.titleId))}">
            <span class="recap-game-cover">${coverHtml(g.titleId, false)}</span>
            <span class="recap-game-main">
              <span class="recap-game-top">
                <span class="recap-game-name-wrap">
                  <span class="recap-game-title">${bdi(g.name)}</span>
                  ${platformTag(g.titleId, g.platform)}
                </span>
                <span class="recap-game-hours">${escape(duration(g.seconds, true))}</span>
              </span>
              <span class="recap-game-bottom">
                <span class="recap-game-track"><span class="recap-game-fill" style="width:${pct}%"></span></span>
                <span class="recap-game-meta">${escape(meta)}</span>
              </span>
            </span>
          </a>
        </li>`;
    }).join("");

    return `
      <section class="recap-card" aria-label="${escape(heading)}">
        <div class="recap-card-head">
          <div class="recap-card-title"><h2>${escape(heading)}</h2></div>
          <span class="recap-head-pill">${escape(badge)}</span>
        </div>
        ${rows ? `<ul class="recap-game-list">${rows}</ul>` : ""}
        <a class="recap-footer-link" href="#/timeline">
          <span>${escape(t("activity.viewTimeline"))}</span>
          ${icon("right", 15)}
        </a>
      </section>`;
  }

  function centerActiveMonthPill() {
    const rail = container.querySelector(".recap-month-pills");
    const active = rail?.querySelector('[aria-selected="true"]');
    if (rail && active) {
      rail.scrollLeft = Math.max(0, active.offsetLeft - rail.clientWidth / 2 + active.offsetWidth / 2);
    }
  }

  function draw(animateCalendar = false) {
    const title = t(timeline ? "ui.timeline" : "ui.recap");
    if (timeline) {
      const switcher = `<a class="text-link" href="#/recap">${escape(t("ui.recap"))}${icon("right", 15)}</a>`;
      const events = [...(activity.trophies || []), ...(activity.unknownTrophies || [])];
      const content = events.length
        ? awardList(events, gameHref)
        : `<div class="empty">${icon("trophies", 34)}<h2>${escape(t("activity.emptyTrophies"))}</h2><p>${escape(t("activity.emptyTrophiesHint"))}</p></div>`;
      container.innerHTML = `<div class="page-heading"><h1>${escape(title)}</h1>${switcher}</div>${content}`;
      return;
    }

    const summary = activity.summary || {
      headlineSeconds: monthsDesc.reduce((s, m) => s + (m.seconds || 0), 0),
      gamesCount: 0,
      earnedTrophies: (activity.trophies || []).length,
      platinumTrophies: 0,
      activeDays: monthsDesc.reduce((s, m) => s + (m.activeDays || 0), 0),
      longestStreak: 0,
      topGame: month?.mostPlayed?.[0] || null,
      topAllTimeGames: month?.mostPlayed || []
    };
    const rhythm = activity.rhythm || { sessionCount: 0 };

    if (!month && !summary.topAllTimeGames?.length) {
      const switcher = `<a class="text-link" href="#/timeline">${escape(t("ui.timeline"))}${icon("right", 15)}</a>`;
      container.innerHTML = `<div class="page-heading"><h1>${escape(title)}</h1>${switcher}</div>
        <div class="empty">${icon("chart", 34)}<h2>${escape(t("activity.emptyMonths"))}</h2><p>${escape(t("activity.emptyMonthsHint"))}</p><a class="text-link" href="#/timeline">${escape(t("activity.viewTimeline"))}</a></div>`;
      return;
    }

    const scopeText = scope === "all" || !month ? t("activity.scopeAll") : shortMonthLabel(month.month);
    const scopeToggle = month
      ? `<button type="button" class="recap-scope-btn" data-recap-scope>${escape(scopeText)}${icon("down", 13)}</button>`
      : "";

    container.innerHTML = `
      <div class="page-heading"><h1>${escape(title)}</h1>${scopeToggle}</div>
      <div class="recap-feed">
        ${renderHero(summary, rhythm)}
        ${renderRhythmCard(rhythm)}
        ${renderCalendarCard()}
        ${renderHighlightsCard(summary)}
      </div>`;

    if (animateCalendar) {
      const stage = container.querySelector("[data-recap-cal-stage]");
      if (stage) stage.classList.add("recap-fade-swap");
    }

    centerActiveMonthPill();

    container.querySelector("[data-recap-scope]")?.addEventListener("click", () => {
      scope = scope === "all" ? "month" : "all";
      selectedScopes.set(activity, scope);
      draw(false);
    });

    container.querySelectorAll("[data-recap-rhythm]").forEach(btn => {
      btn.addEventListener("click", () => {
        rhythmFilter = btn.dataset.recapRhythm;
        selectedRhythms.set(activity, rhythmFilter);
        draw(false);
      });
    });

    container.querySelectorAll("[data-recap-month]").forEach(btn => {
      btn.addEventListener("click", () => {
        const next = monthsDesc.find(m => m.month === btn.dataset.recapMonth);
        if (!next) return;
        month = next;
        selectedMonths.set(activity, month.month);
        activeDay = defaultDayForMonth(month);
        draw(true);
      });
    });

    container.querySelectorAll("[data-recap-day]").forEach(btn => {
      btn.addEventListener("click", () => {
        activeDay = Number(btn.dataset.recapDay) || 1;
        selectedDays.set(activity, { month: month.month, day: activeDay });
        draw(false);
      });
    });
  }

  draw(false);
}
