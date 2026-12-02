import {cup, icon} from "./icons.js?v=psapp-5";
import {t, fmtNumber, duration, gradeLabel, formatDate} from "./i18n.js?v=profile-1";

const escape = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const bdi = v => `<bdi>${escape(v)}</bdi>`;
const clock = value => formatDate(value, {hour:"2-digit", minute:"2-digit", hourCycle:"h23", timeZone:"Asia/Shanghai"});
const selectedMonths = new WeakMap();
function monthLabel(iso) {
  const [y,m] = iso.split("-");
  return formatDate(new Date(Date.UTC(Number(y), Number(m)-1, 15, 12)), {year:"numeric", month:"long", timeZone:"UTC"});
}
function awardList(trophies, gameHref) {
  const groups = new Map();
  for (const row of trophies) {
    const key = row.date || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([day, rows]) => {
    const heading = day ? formatDate(day, {dateStyle:"long", timeZone:"Asia/Shanghai"}) : t("activity.unknownDate");
    return `<section class="award-day"><h2>${escape(heading)}</h2>${rows.map(row => {
      const grade = gradeLabel(row.grade);
      return `<a class="event-row" href="${escape(gameHref(row.titleId))}"><span class="event-cup">${row.grade && row.grade !== "unknown" ? cup(row.grade,27) : icon("trophies",24)}</span>
        <span class="event-copy"><strong>${bdi(row.name || t("activity.unknownTrophy"))}</strong><small>${bdi(row.game || t("activity.unknownGame"))} · ${escape(grade)}</small></span>
        ${row.time != null ? '<time>' + escape(clock(row.time)) + '</time>' : ""}${icon("right",14)}</a>`;
    }).join("")}</section>`;
  }).join("");
}
function calendar(month, rows) {
  const [y,m] = month.split("-").map(Number);
  const start = (new Date(Date.UTC(y,m-1,1,12)).getUTCDay()+6)%7;
  const length = new Date(Date.UTC(y,m,0,12)).getUTCDate();
  const values = new Map(rows.map(r => [Number(r.date.slice(-2)), r.seconds]));
  const peak = Math.max(1,...values.values());
  let cells = '<span aria-hidden="true"></span>'.repeat(start);
  for (let d = 1; d <= length; d++) {
    const v = values.get(d);
    const level = v === undefined ? "missing" : v === 0 ? "zero" : v / peak < .34 ? "low" : v / peak < .7 ? "mid" : "high";
    const label = formatDate(new Date(Date.UTC(y,m-1,d,12)), {dateStyle:"long", timeZone:"UTC"})+" · "+(v === undefined ? t("activity.noRecord") : duration(v));
    cells += '<span class="cal-day '+level+'" role="img" aria-label="'+escape(label)+'" title="'+escape(label)+'">'+fmtNumber(d)+'</span>';
  }
  const weekdays = Array.from({length:7}, (_,i) => {
    const day = new Date(Date.UTC(2024,0,1+i,12));
    const label = weekday => escape(formatDate(day,{weekday,timeZone:"UTC"}));
    return '<small aria-label="'+label("long")+'" title="'+label("long")+'"><span class="weekday-short">'+label("short")+'</span><span class="weekday-narrow">'+label("narrow")+'</span></small>';
  }).join("");
  return '<div class="play-calendar"><div class="cal-grid">'+weekdays+cells+'</div><p>'+escape(t("activity.calendarLegend"))+'</p></div>';
}
export function mountActivity(container, data, {mode="recap", gameHref=id=>"#/game/"+encodeURIComponent(id)+"/trophies"}={}) {
  const activity = data.activity || data;
  const timeline = mode === "timeline";
  let month = (activity.months || []).find(m => m.month === selectedMonths.get(activity)) || activity.months?.[0];
  container.className = "activity-view";
  function draw() {
    const title = t(timeline ? "ui.timeline" : "ui.recap");
    const switcher = '<a class="text-link" href="#/'+(timeline ? "recap" : "timeline")+'">'+escape(t(timeline ? "ui.recap" : "ui.timeline"))+icon("right",15)+'</a>';
    let content = "";
    if (timeline) {
      const events = [...activity.trophies, ...activity.unknownTrophies];
      content = events.length ? awardList(events,gameHref) : '<div class="empty">'+icon("trophies",34)+'<h2>'+escape(t("activity.emptyTrophies"))+'</h2><p>'+escape(t("activity.emptyTrophiesHint"))+'</p></div>';
    } else if (!month) {
      content = '<div class="empty">'+icon("chart",34)+'<h2>'+escape(t("activity.emptyMonths"))+'</h2><p>'+escape(t("activity.emptyMonthsHint"))+'</p><a class="text-link" href="#/timeline">'+escape(t("activity.viewTimeline"))+'</a></div>';
    } else {
      const options = activity.months.map(m=>'<option value="'+m.month+'" '+(m===month?"selected":"")+'>'+monthLabel(m.month)+'</option>').join("");
      const daily = activity.daily.filter(r=>r.date.startsWith(month.month));
      const trophies = activity.trophies.filter(t=>t.date.startsWith(month.month));
      const leaders = month.mostPlayed.map(g=>'<a class="recap-ranking" href="#/game/'+encodeURIComponent(g.titleId)+'"><b>'+escape(g.name)+'</b><span>'+duration(g.seconds)+'</span>'+icon("right",14)+'</a>').join("");
      content = `<div class="recap-header"><label>${escape(t("activity.month"))} <select data-activity-month>${options}</select></label>
        <small>${month.recorded ? escape(t("activity.coverage",{days:fmtNumber(month.coverageDays)})) : escape(t("activity.noDailyRecord"))}</small></div>
        <dl class="recap-numbers"><div><dt>${escape(t("ui.playtime"))}</dt><dd>${month.recorded ? duration(month.seconds) : escape(t("activity.notRecorded"))}</dd></div>
        <div><dt>${escape(t("activity.playDays"))}</dt><dd>${month.recorded ? fmtNumber(month.activeDays) : "—"}</dd></div><div><dt>${escape(t("activity.trophies"))}</dt><dd>${fmtNumber(month.trophies)}</dd></div></dl>
        ${daily.length ? '<h2 class="recap-section">'+escape(t("activity.calendar"))+'</h2>'+calendar(month.month,daily) : ""}
        ${leaders ? '<h2 class="recap-section">'+escape(t("activity.mostPlayed"))+'</h2>'+leaders : ""}
        ${trophies.length ? '<h2 class="recap-section">'+escape(t("activity.monthTrophies"))+'</h2>'+awardList(trophies,gameHref) : ""}`;
    }
    container.innerHTML = '<div class="page-heading"><h1>'+title+'</h1>'+switcher+'</div>'+content;
    container.querySelector("[data-activity-month]")?.addEventListener("change", e => {
      month = activity.months.find(m=>m.month===e.target.value);
      selectedMonths.set(activity, month?.month);
      draw(); container.querySelector("select")?.focus({preventScroll:true});
    });
  }
  draw();
}
