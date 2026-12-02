export function extractParamJsonName(paramObj) {
  if (!paramObj || typeof paramObj !== "object") {
    return null;
  }
  const lp = paramObj.localizedParameters;
  if (lp && typeof lp === "object") {
    const order = ["zh-Hans", "zh-Hant", "en-US"];
    if (typeof lp.defaultLanguage === "string" && lp.defaultLanguage.trim()) {
      order.push(lp.defaultLanguage.trim());
    }
    for (const lang of order) {
      const entry = lp[lang];
      const name = entry?.titleName ?? entry?.name;
      if (typeof name === "string" && name.trim()) {
        return name.trim();
      }
    }
    for (const [key, entry] of Object.entries(lp)) {
      if (key === "defaultLanguage" || !entry || typeof entry !== "object") continue;
      const name = entry.titleName ?? entry.name;
      if (typeof name === "string" && name.trim()) {
        return name.trim();
      }
    }
  }
  for (const key of ["titleName", "title", "name"]) {
    if (typeof paramObj[key] === "string" && paramObj[key].trim()) {
      return paramObj[key].trim();
    }
  }
  return null;
}

export function parseNpbind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return [];
  }
  const text = buf.toString("latin1");
  const matches = text.match(/NPWR\d{5}_\d{2}/g);
  if (!matches) {
    return [];
  }
  return [...new Set(matches)];
}
