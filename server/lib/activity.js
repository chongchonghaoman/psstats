import { makeLibrary } from "../library.js";

const DAY = 86400000;
export function activityDay(value) {
  if (value == null || value === "") return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms + 8 * 3600000).toISOString().slice(0,10) : null;
}
export function buildActivity(gamesData, details = {}, {now = Date.now()} = {}) {
  const library = makeLibrary(gamesData?.games || []);
  const daily = new Map(), awards = new Map(), perMonth = new Map();
  function monthFor(day) {
    const key = day.slice(0, 7);
    if (!perMonth.has(key)) perMonth.set(key, {month: key, seconds: 0, activeDays: 0, trophies: 0, coverageDays: 0, games: new Map()});
    return perMonth.get(key);
  }
  for (const game of library.byId.values()) {
    const detail = details[game.titleId];
    if (!detail) continue;
    if (!game.trophyOnly) {
      for (const row of detail.dailyPlaytime || []) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !Number.isFinite(row.seconds) || row.seconds < 0) continue;
        daily.set(row.date, (daily.get(row.date) || 0) + row.seconds);
        const m = monthFor(row.date);
        m.seconds += row.seconds;
        if (row.seconds) m.games.set(game.titleId, (m.games.get(game.titleId) || 0) + row.seconds);
      }
    }
    if (detail.trophies?.supported === false) continue;
    for (const t of detail.trophies?.list || []) {
      if (t.earned !== true || !Number.isInteger(t.id)) continue;
      const key = (detail.npwr || game.npwr || game.titleId) + "/" + t.id;
      const date = activityDay(t.earnedAt);
      const event = {id: t.id, name: t.name || null, grade: t.grade || "unknown", titleId: game.titleId,
        game: game.name, date, time: date ? Date.parse(t.earnedAt) : null};
      const previous = awards.get(key);
      if (!previous) awards.set(key, event);
      else {
        if (!previous.name && event.name) previous.name = event.name;
        if (!previous.date && date) { previous.date = date; previous.time = event.time; }
      }
    }
  }
  const days = [...daily].sort(([a],[b]) => a.localeCompare(b)).map(([date,seconds]) => ({date,seconds}));
  for (const d of days) {
    const m = monthFor(d.date);
    m.coverageDays++;
    if (d.seconds > 0) m.activeDays++;
  }
  const trophies = [], unknownTrophies = [];
  for (const event of awards.values()) {
    if (event.date) { trophies.push(event); monthFor(event.date).trophies++; }
    else unknownTrophies.push(event);
  }
  trophies.sort((a,b) => b.time - a.time || a.titleId.localeCompare(b.titleId) || a.id-b.id);
  const months = [...perMonth.values()].sort((a,b) => b.month.localeCompare(a.month)).map(({games, ...m}) => {
    const [year, month] = m.month.split("-").map(Number);
    return {...m, recorded: m.coverageDays > 0, complete: m.coverageDays === new Date(Date.UTC(year, month, 0)).getUTCDate(),
      mostPlayed: [...games].sort((a,b) => b[1]-a[1]).slice(0,3).map(([titleId,seconds]) => ({titleId, name: library.byId.get(titleId).name, seconds}))};
  });
  const from = days[0]?.date || null, to = days.at(-1)?.date || null;
  return {schema: "ps5stats.activity/2", range: {from,to,recordedDays: days.length, coverageDays: from ? 1+(Date.parse(to)-Date.parse(from))/DAY : 0},
    months, daily: days, trophies, unknownTrophies, latestMonth: months[0]?.month || activityDay(now).slice(0,7)};
}
