function normalizeGrade(val) {
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === "number") {
    return { 1: "platinum", 2: "gold", 3: "silver", 4: "bronze" }[val] || null;
  }
  const s = String(val).trim().toLowerCase();
  if (s === "p" || s === "platinum" || s === "plat") return "platinum";
  if (s === "g" || s === "gold") return "gold";
  if (s === "s" || s === "silver") return "silver";
  if (s === "b" || s === "bronze") return "bronze";
  return null;
}

function parseBoolFlag(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (s === "true" || s === "yes" || s === "1") return true;
    if (s === "false" || s === "no" || s === "0" || s === "") return false;
  }
  return null;
}

function parseId(obj) {
  const candidates = [obj.trophyId, obj.trophy_id, obj.id, obj.trophyNo, obj.index];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isInteger(c) && c >= 0 && c < 10000) {
      return c;
    }
    if (typeof c === "string" && /^\d{1,4}$/.test(c.trim())) {
      return Number(c.trim());
    }
  }
  return null;
}

function walkForTrophyArrays(node, matcher, outArrays, seenArrays) {
  if (!node || typeof node !== "object") {
    return;
  }
  if (Array.isArray(node)) {
    if (!seenArrays.has(node) && node.length > 0) {
      const matched = node.filter((item) => item && typeof item === "object" && !Array.isArray(item) && matcher(item));
      if (matched.length > 0 && matched.length >= Math.ceil(node.length / 2)) {
        seenArrays.add(node);
        outArrays.push(matched);
      }
    }
    for (const item of node) {
      walkForTrophyArrays(item, matcher, outArrays, seenArrays);
    }
    return;
  }
  for (const val of Object.values(node)) {
    walkForTrophyArrays(val, matcher, outArrays, seenArrays);
  }
}

function findFirstString(node, keys) {
  if (!node || typeof node !== "object") {
    return null;
  }
  if (!Array.isArray(node)) {
    for (const k of keys) {
      if (typeof node[k] === "string" && node[k].trim()) {
        return node[k].trim();
      }
    }
  }
  const values = Array.isArray(node) ? node : Object.values(node);
  for (const v of values) {
    if (v && typeof v === "object") {
      const found = findFirstString(v, keys);
      if (found) return found;
    }
  }
  return null;
}

export function extractTropConf(json) {
  const warnings = [];
  if (!json || typeof json !== "object") {
    return { defs: new Map(), setName: null, debugKeys: [], warnings: ["tropconf: invalid json"] };
  }

  const arrays = [];
  walkForTrophyArrays(
    json,
    (obj) => {
      const id = parseId(obj);
      const grade = normalizeGrade(obj.grade ?? obj.trophyType ?? obj.trophy_type ?? obj.type ?? obj.rank);
      return id !== null && grade !== null;
    },
    arrays,
    new Set()
  );

  const defs = new Map();
  const keySet = new Set();
  for (const arr of arrays) {
    for (const obj of arr) {
      for (const k of Object.keys(obj)) {
        keySet.add(k);
      }
      const id = parseId(obj);
      const grade = normalizeGrade(obj.grade ?? obj.trophyType ?? obj.trophy_type ?? obj.type ?? obj.rank);
      if (id === null || !grade) continue;
      const hiddenVal = parseBoolFlag(obj.hidden ?? obj.isHidden ?? obj.is_hidden ?? obj.secret ?? obj.trophyHidden);
      const groupRaw = obj.groupId ?? obj.group_id ?? obj.trophyGroupId ?? obj.trophy_group_id ?? obj.group;
      defs.set(id, {
        id,
        grade,
        hidden: hiddenVal ?? false,
        groupId: groupRaw !== undefined && groupRaw !== null ? String(groupRaw) : "000",
      });
    }
  }

  if (defs.size === 0) {
    warnings.push("tropconf: no trophy definitions extracted");
  }

  const setName = findFirstString(json, ["trophySetName", "titleName", "setTitle", "title"]);
  return {
    defs,
    setName,
    debugKeys: [...keySet].sort(),
    warnings,
  };
}

export function extractTropMeta(json) {
  const warnings = [];
  if (!json || typeof json !== "object") {
    return { texts: new Map(), setName: null, debugKeys: [], warnings: ["tropmeta: invalid json"] };
  }

  const arrays = [];
  walkForTrophyArrays(
    json,
    (obj) => {
      const id = parseId(obj);
      const hasText =
        typeof (obj.name ?? obj.trophyName ?? obj.trophy_name ?? obj.title) === "string" ||
        typeof (obj.detail ?? obj.description ?? obj.desc ?? obj.trophyDetail ?? obj.trophy_detail) === "string";
      return id !== null && hasText;
    },
    arrays,
    new Set()
  );

  const texts = new Map();
  const keySet = new Set();
  for (const arr of arrays) {
    for (const obj of arr) {
      for (const k of Object.keys(obj)) {
        keySet.add(k);
      }
      const id = parseId(obj);
      if (id === null) continue;
      const name = String(obj.name ?? obj.trophyName ?? obj.trophy_name ?? obj.title ?? "").trim();
      const detail = String(
        obj.detail ?? obj.description ?? obj.desc ?? obj.trophyDetail ?? obj.trophy_detail ?? ""
      ).trim();
      const hiddenVal = parseBoolFlag(obj.hidden ?? obj.isHidden ?? obj.is_hidden ?? obj.secret ?? obj.trophyHidden);
      const groupRaw = obj.groupId ?? obj.group_id ?? obj.trophyGroupId ?? obj.trophy_group_id ?? obj.group;
      texts.set(id, {
        id,
        name,
        detail,
        hidden: hiddenVal,
        groupId: groupRaw !== undefined && groupRaw !== null ? String(groupRaw) : null,
      });
    }
  }

  if (texts.size === 0) {
    warnings.push("tropmeta: no trophy metadata extracted");
  }

  const setName = findFirstString(json, ["trophySetName", "titleName", "setTitle", "title"]);
  return {
    texts,
    setName,
    debugKeys: [...keySet].sort(),
    warnings,
  };
}

export function pickPreferredLangEntry(entries) {
  const order = ["zh-Hans", "zh-Hant", "en-US", "ja-JP"];
  for (const lang of order) {
    const found = entries.find((e) => {
      const name = (e.entry || e.path || "").toLowerCase();
      return name.includes(`tropmeta_${lang.toLowerCase()}.json`) || name.includes(`_${lang.toLowerCase()}.json`);
    });
    if (found) return found;
  }
  return entries[0] || null;
}

export function mapTrophyIcons(iconFiles) {
  let setIcon = null;
  const trophyIcons = new Map();
  for (const f of iconFiles || []) {
    if (f.status && f.status !== "ok") continue;
    const hash = f.chunks?.find((c) => c && !c.z && c.h)?.h;
    if (!hash) continue;
    const entryName = (f.entry || f.path || "").split("/").pop() || "";
    const lower = entryName.toLowerCase();
    if (/^icon0\b/i.test(lower)) {
      if (!setIcon) setIcon = hash;
      continue;
    }
    const tropMatch = /^trop0*(\d+)\./i.exec(lower) || /trop[^0-9]*0*(\d+)\./i.exec(lower);
    if (tropMatch) {
      trophyIcons.set(Number(tropMatch[1]), hash);
      continue;
    }
    if (!lower.startsWith("gr")) {
      const numMatch = /(\d+)/.exec(lower);
      if (numMatch && !trophyIcons.has(Number(numMatch[1]))) {
        trophyIcons.set(Number(numMatch[1]), hash);
      }
    }
  }
  return { setIcon, trophyIcons };
}
