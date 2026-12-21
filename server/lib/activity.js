import { makeLibrary } from "../library.js";

const DAY = 86400000;
const TZ_OFFSET = 8 * 3600000;

export function activityDay(value) {
  if (value == null || value === "") return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms + TZ_OFFSET).toISOString().slice(0, 10) : null;
}

function peakTwoHourWindow(hours) {
  let bestStart = null;
  let bestSum = 0;
  for (let h = 0; h < 24; h++) {
    const sum = (hours[h] || 0) + (hours[(h + 1) % 24] || 0);
    if (sum > bestSum) {
      bestSum = sum;
      bestStart = h;
    }
  }
  return bestStart === null ? null : [bestStart, (bestStart + 2) % 24];
}

export function buildActivity(gamesData, details = {}, { now = Date.now() } = {}) {
  const library = makeLibrary(gamesData?.games || []);
  const daily = new Map();
  const dayGames = new Map();
  const dayTrophies = new Map();
  const awards = new Map();
  const perMonth = new Map();
  const totalPerGame = new Map();

  const weekdayHours = new Array(24).fill(0);
  const weekendHours = new Array(24).fill(0);
  const byWeekday = new Array(7).fill(0);
  let weekdaySeconds = 0;
  let weekendSeconds = 0;
  let sessionCount = 0;
  let totalSessionSec = 0;
  const buckets = { short: 0, medium: 0, long: 0 };

  function monthFor(day) {
    const key = day.slice(0, 7);
    if (!perMonth.has(key)) {
      perMonth.set(key, {
        month: key,
        seconds: 0,
        activeDays: 0,
        trophies: 0,
        platinums: 0,
        coverageDays: 0,
        games: new Map(),
        gameTrophies: new Map(),
        gamePlatinums: new Map()
      });
    }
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
        if (row.seconds > 0) {
          m.games.set(game.titleId, (m.games.get(game.titleId) || 0) + row.seconds);
          totalPerGame.set(game.titleId, (totalPerGame.get(game.titleId) || 0) + row.seconds);
          if (!dayGames.has(row.date)) dayGames.set(row.date, new Map());
          const dg = dayGames.get(row.date);
          dg.set(game.titleId, (dg.get(game.titleId) || 0) + row.seconds);
        }
      }

      for (const s of detail.sessions || []) {
        if (!s || typeof s !== "object") continue;
        const startMs = Date.parse(s.start);
        const endMs = s.end ? Date.parse(s.end) : NaN;
        const rawDur = Number(s.durationSec);
        const durSec = Number.isFinite(rawDur) && rawDur > 0
          ? Math.min(86400, rawDur)
          : (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
            ? Math.min(86400, Math.round((endMs - startMs) / 1000))
            : 0);
        if (!Number.isFinite(startMs) || durSec <= 0) continue;

        sessionCount++;
        totalSessionSec += durSec;
        if (durSec < 3600) buckets.short++;
        else if (durSec < 7200) buckets.medium++;
        else buckets.long++;

        const spanMs = Number.isFinite(endMs) && endMs > startMs
          ? Math.min(86400000, endMs - startMs)
          : durSec * 1000;
        const scale = Math.min(1, (durSec * 1000) / Math.max(1000, spanMs));
        let cursor = startMs;
        const limit = startMs + spanMs;
        while (cursor < limit) {
          const localMs = cursor + TZ_OFFSET;
          const localDate = new Date(localMs);
          const hour = localDate.getUTCHours();
          const dow = localDate.getUTCDay();
          const nextHourLocalMs = localMs - (localDate.getUTCMinutes() * 60000 + localDate.getUTCSeconds() * 1000 + localDate.getUTCMilliseconds()) + 3600000;
          const stepEnd = Math.min(limit, nextHourLocalMs - TZ_OFFSET);
          const sliceSec = ((stepEnd - cursor) / 1000) * scale;
          if (dow === 0 || dow === 6) {
            weekendHours[hour] += sliceSec;
            weekendSeconds += sliceSec;
          } else {
            weekdayHours[hour] += sliceSec;
            weekdaySeconds += sliceSec;
          }
          byWeekday[dow] += sliceSec;
          cursor = stepEnd > cursor ? stepEnd : limit;
        }
      }
    }

    if (detail.trophies?.supported === false) continue;
    const packKey = detail.npwr || game.npwr || game.titleId;
    for (const t of detail.trophies?.list || []) {
      if (t.earned !== true || !Number.isInteger(t.id)) continue;
      const key = packKey + "/" + t.id;
      const date = activityDay(t.earnedAt);
      const event = {
        id: t.id,
        name: t.name || null,
        grade: t.grade || "unknown",
        titleId: game.titleId,
        packKey,
        game: game.name,
        date,
        time: date ? Date.parse(t.earnedAt) : null
      };
      const previous = awards.get(key);
      if (!previous) awards.set(key, event);
      else {
        if (!previous.name && event.name) previous.name = event.name;
        if (!previous.date && date) {
          previous.date = date;
          previous.time = event.time;
        }
      }
    }
  }

  const trophies = [];
  const unknownTrophies = [];
  for (const event of awards.values()) {
    const { packKey, ...publicEvent } = event;
    if (event.date) {
      trophies.push(publicEvent);
      dayTrophies.set(event.date, (dayTrophies.get(event.date) || 0) + 1);
      const m = monthFor(event.date);
      m.trophies++;
      if (event.grade === "platinum") m.platinums++;
      m.gameTrophies.set(packKey, (m.gameTrophies.get(packKey) || 0) + 1);
      if (event.grade === "platinum") m.gamePlatinums.set(packKey, (m.gamePlatinums.get(packKey) || 0) + 1);
    } else {
      unknownTrophies.push(publicEvent);
    }
  }
  trophies.sort((a, b) => b.time - a.time || a.titleId.localeCompare(b.titleId) || a.id - b.id);

  let recordedSeconds = 0;
  let activeDaysTotal = 0;
  let longestStreak = 0;
  let currentStreak = 0;
  let prevActiveMs = null;

  const days = [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([date, seconds]) => {
    recordedSeconds += seconds;
    const m = monthFor(date);
    m.coverageDays++;
    let topTitleId = null;
    let topName = null;
    if (seconds > 0) {
      m.activeDays++;
      activeDaysTotal++;
      const ms = Date.parse(date + "T00:00:00Z");
      if (prevActiveMs !== null && ms - prevActiveMs === DAY) currentStreak++;
      else currentStreak = 1;
      if (currentStreak > longestStreak) longestStreak = currentStreak;
      prevActiveMs = ms;

      const dg = dayGames.get(date);
      if (dg) {
        let bestSec = -1;
        for (const [tid, sec] of dg) {
          if (sec > bestSec) {
            bestSec = sec;
            topTitleId = tid;
          }
        }
        topName = topTitleId ? library.byId.get(topTitleId)?.name || null : null;
      }
    }
    return {
      date,
      seconds,
      topTitleId,
      topName,
      trophies: dayTrophies.get(date) || 0
    };
  });

  let peakMonth = null;
  for (const m of perMonth.values()) {
    if (m.seconds > 0 && (!peakMonth || m.seconds > peakMonth.seconds)) {
      peakMonth = { month: m.month, seconds: m.seconds };
    }
  }

  const months = [...perMonth.values()]
    .sort((a, b) => b.month.localeCompare(a.month))
    .map(({ games, gameTrophies, gamePlatinums, ...m }) => {
      const [year, month] = m.month.split("-").map(Number);
      const mostPlayed = [...games]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([titleId, seconds]) => {
          const g = library.byId.get(titleId);
          const pk = g?.npwr || titleId;
          return {
            titleId,
            name: g.name,
            platform: g.platform || null,
            seconds,
            trophies: gameTrophies.get(pk) || 0,
            platinums: gamePlatinums.get(pk) || 0
          };
        });
      return {
        ...m,
        gamesCount: games.size,
        isPeak: Boolean(peakMonth && peakMonth.month === m.month),
        recorded: m.coverageDays > 0,
        complete: m.coverageDays === new Date(Date.UTC(year, month, 0)).getUTCDate(),
        mostPlayed
      };
    });

  const gameAwardsAll = new Map();
  const gamePlatsAll = new Map();
  for (const g of library.trophyGames) {
    const pk = g.npwr || g.titleId;
    gameAwardsAll.set(pk, Number(g.trophies?.earned) || 0);
    gamePlatsAll.set(pk, Number(g.trophies?.platinum) || 0);
  }

  const topAllTimeGames = totalPerGame.size > 0
    ? [...totalPerGame].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([titleId, seconds]) => {
        const g = library.byId.get(titleId);
        const pk = g?.npwr || titleId;
        return {
          titleId,
          name: g.name,
          platform: g.platform || null,
          seconds,
          trophies: gameAwardsAll.get(pk) || 0,
          platinums: gamePlatsAll.get(pk) || 0
        };
      })
    : [...library.games]
        .filter(g => (Number(g.playtimeSec) || 0) > 0)
        .sort((a, b) => (Number(b.playtimeSec) || 0) - (Number(a.playtimeSec) || 0))
        .slice(0, 5)
        .map(g => ({
          titleId: g.titleId,
          name: g.name,
          platform: g.platform || null,
          seconds: Number(g.playtimeSec) || 0,
          trophies: Number(g.trophies?.earned) || 0,
          platinums: Number(g.trophies?.platinum) || 0
        }));

  const allHours = weekdayHours.map((v, i) => v + weekendHours[i]);
  const nightSeconds = allHours.slice(18).reduce((sum, v) => sum + v, 0);
  let bestWeekday = null;
  let bestWeekdaySec = 0;
  for (let d = 0; d < 7; d++) {
    if (byWeekday[d] > bestWeekdaySec) {
      bestWeekdaySec = byWeekday[d];
      bestWeekday = d;
    }
  }

  const from = days[0]?.date || null;
  const to = days.at(-1)?.date || null;

  return {
    schema: "ps5stats.activity/2",
    range: {
      from,
      to,
      recordedDays: days.length,
      coverageDays: from ? 1 + (Date.parse(to) - Date.parse(from)) / DAY : 0
    },
    summary: {
      recordedSeconds,
      totalPlaytimeSec: library.playtimeSec,
      headlineSeconds: recordedSeconds > 0 ? recordedSeconds : library.playtimeSec,
      gamesCount: library.games.length,
      activeGamesCount: totalPerGame.size || library.games.length,
      earnedTrophies: library.totals.earned,
      platinumTrophies: library.totals.platinum,
      activeDays: activeDaysTotal,
      longestStreak,
      peakMonth,
      topGame: topAllTimeGames[0] || null,
      topAllTimeGames
    },
    rhythm: {
      sessionCount,
      avgSessionSec: sessionCount > 0 ? Math.round(totalSessionSec / sessionCount) : 0,
      weekdayHours: weekdayHours.map(Math.round),
      weekendHours: weekendHours.map(Math.round),
      weekdaySeconds: Math.round(weekdaySeconds),
      weekendSeconds: Math.round(weekendSeconds),
      nightShare: totalSessionSec > 0 ? Math.round((nightSeconds / totalSessionSec) * 100) : 0,
      buckets,
      peakWindow: {
        all: peakTwoHourWindow(allHours),
        weekend: peakTwoHourWindow(weekendHours),
        weekday: peakTwoHourWindow(weekdayHours),
        bestWeekday
      }
    },
    months,
    daily: days,
    trophies,
    unknownTrophies,
    latestMonth: months[0]?.month || activityDay(now).slice(0, 7)
  };
}
