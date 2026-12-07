const paths = {
  ps: '<path fill="currentColor" stroke="none" d="M8.984 2.596v17.547l3.915 1.261V6.688c0-.69.304-1.151.794-.991.636.18.76.814.76 1.505v5.875c2.441 1.193 4.362-.002 4.362-3.152 0-3.237-1.126-4.675-4.438-5.827-1.307-.448-3.728-1.186-5.39-1.502zm4.656 16.241l6.296-2.275c.715-.258.826-.625.246-.818-.586-.192-1.637-.139-2.357.123l-4.205 1.5V14.98l.24-.085s1.201-.42 2.913-.615c1.696-.18 3.785.03 5.437.661 1.848.601 2.04 1.472 1.576 2.072-.465.6-1.622 1.036-1.622 1.036l-8.544 3.107V18.86zM1.807 18.6c-1.9-.545-2.214-1.668-1.352-2.32.801-.586 2.16-1.052 2.16-1.052l5.615-2.013v2.313L4.205 17c-.705.271-.825.632-.239.826.586.195 1.637.15 2.343-.12L8.247 17v2.074c-.12.03-.256.044-.39.073-1.939.331-3.996.196-6.038-.479z"/>',
  play: '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M7.3 4.8c-2.5 0-4.4 1.7-5.2 5L1 16.1c-.6 3.6 2.2 5.3 4.5 3l3.1-3.3h6.8l3.1 3.3c2.3 2.3 5.1.6 4.5-3l-1.1-6.3c-.8-3.3-2.7-5-5.2-5-1.5 0-2.5.7-4.7.7s-3.2-.7-4.7-.7Zm-.5 3.4h1.4v1.7h1.7v1.4H8.2V13H6.8v-1.7H5.1V9.9h1.7Zm10.3.1a.95.95 0 1 1 0 1.9.95.95 0 0 1 0-1.9Zm2.1 2a.95.95 0 1 1 0 1.9.95.95 0 0 1 0-1.9Z"/>',
  games: '<path d="M3 4h7v7H3zm11 0h7v7h-7zM3 15h7v6H3z"/><path d="M15 15.4h4a2 2 0 0 1 2 1.7l.6 3.1c.2 1-.5 1.5-1.3.8l-1.5-1.5h-3.5L13.8 21c-.7.6-1.4.1-1.2-.8l.6-3.1a2 2 0 0 1 1.8-1.7Z"/>',
  trophies: '<path d="M7 3.5h10v5.7a5 5 0 0 1-10 0zM7 5.5H3.3v2.2a4.2 4.2 0 0 0 4.2 4.2m9.5-6.4h3.7v2.2a4.2 4.2 0 0 1-4.2 4.2M12 14.2v4.5M8.6 21h6.8l-1.4-2.3h-4z"/>',
  saves: '<path d="M7 19h11a4.5 4.5 0 0 0 .5-9 7 7 0 0 0-13.3-1.2A5.2 5.2 0 0 0 7 19Z"/><path d="M12 9.5v6m-2.4-2.4L12 15.5l2.4-2.4"/>',
  search: '<circle cx="10.2" cy="10.2" r="6.8"/><path d="m15.5 15.5 5.4 5.4"/>',
  scan: '<path d="M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3M5 12h14"/>',
  friends: '<circle cx="9" cy="8" r="3.2"/><path d="M2.5 20v-1.6a6.5 6.5 0 0 1 13 0V20zM15.3 5.1a3.1 3.1 0 0 1 0 5.9m1.5 2.3a5.9 5.9 0 0 1 4.7 5.8v.9h-3"/>',
  settings: '<path d="m9.8 3-.5 2-1.7 1-2-.6-2 3.3 1.5 1.5v2.1l-1.5 1.5 2 3.4 2-.6 1.7 1 .5 2h4.1l.5-2 1.7-1 2 .6 2-3.4-1.5-1.5v-2.1l1.5-1.5-2-3.3-2 .6-1.7-1-.5-2z" transform="translate(.1 .8)"/><circle cx="12" cy="12" r="3"/>',
  bell: '<path d="M4.5 17c1.6-1.6 2.1-2.8 2.1-7.1a5.4 5.4 0 0 1 10.8 0c0 4.3.5 5.5 2.1 7.1H4.5Zm5.5 3a2.5 2.5 0 0 0 4 0M12 2.8V2"/>',
  clock: '<circle cx="12" cy="12" r="8.4"/><path d="M12 6.9v5.5l3.1 1.8"/>',
  right: '<path d="m9 5.5 6.5 6.5L9 18.5"/>',
  back: '<path d="m14.8 4.6-7.4 7.4 7.4 7.4"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  close: '<path d="m5.5 5.5 13 13m0-13-13 13"/>',
  sync: '<path d="M19.8 10a8 8 0 0 0-13.5-3.7L3.6 9M3.6 4.8V9h4.2M4.2 14a8 8 0 0 0 13.5 3.7l2.7-2.7m0 4.2V15h-4.2"/>',
  sort: '<path d="M4 6h14M4 12h10M4 18h6m9-4v7m-2.4-2.4L19 21l2.4-2.4"/>',
  check: '<path d="m4.5 12 5 5 10-10"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/>',
  chart: '<path d="M5 19v-5m5 5V9m5 10v-8m5 8V5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 20c.6-4.2 3.7-6 8-6s7.4 1.8 8 6"/>',
  exit: '<path d="M10 4H5v16h5m4-12 4 4-4 4m-6-4h10"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  plus: '<path fill="currentColor" stroke="none" d="m9 1.5 6.7.8-.6 6.1 6 .7-.7 6.4-6-.7-.7 6.3-6.6-.8.7-6.1-6-.7.7-6.5 6 .7Z"/><path d="m11.5 4 1.5 3-3-.3Zm5.1 7.2 1.8.2-.2 1.8-1.8-.2z" stroke="#ac7c06" stroke-width=".8"/>',
  chat: '<path d="M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-8l-5 3.5V17.5H4A1.5 1.5 0 0 1 2.5 16V7A1.5 1.5 0 0 1 4 5.5Z"/>',
  send: '<path d="M21 3 10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5z"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.3 9.4a2.8 2.8 0 0 1 5.4.9c0 1.9-2.7 2.3-2.7 4M12 17.4v.2"/>',
  discover: '<circle cx="12" cy="12" r="9"/><path d="m15.8 8.2-2 5.6-5.6 2 2-5.6z"/>',
  headset: '<path d="M4 14v-2a8 8 0 0 1 16 0v4a4 4 0 0 1-4 4h-2"/><rect x="3" y="11" width="4" height="6" rx="2"/><rect x="17" y="11" width="4" height="6" rx="2"/>',
  compose: '<path d="M11.5 7H5a2 2 0 0 0-2 2v10h11.5a2 2 0 0 0 2-2v-4"/><path d="m11 12 7.5-7.5a1.7 1.7 0 0 1 2.4 2.4L13.4 14.4 10 15z"/>',
  sliders: '<path d="M3 8h7m4 0h7M3 16h11m4 0h3"/><circle cx="12" cy="8" r="2"/><circle cx="16" cy="16" r="2"/>'
};

const psGlyphs = new Set(["play", "friends", "store", "games", "search", "settings", "bell", "clock", "chart", "right", "trophies", "heart", "menu"]);

export function icon(name, size = 24) {
  const directional = name === "right" || name === "back";
  if (document.documentElement.dataset.theme === "playstation" && psGlyphs.has(name)) {
    return `<svg aria-hidden="true" class="ui-icon" data-icon="${name}" ${directional ? 'data-directional="true"' : ""} width="${size}" height="${size}"><use href="./icons/psapp/symbols.svg#${name}"/></svg>`;
  }
  return '<svg aria-hidden="true" class="ui-icon" data-icon="'+name+'"'+(directional ? ' data-directional="true"' : '')+' width="'+size+'" height="'+size+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+(paths[name] || "")+'</svg>';
}

export const trophyGrades = ["platinum", "gold", "silver", "bronze"];

export function cup(grade, size = 20) {
  if (!trophyGrades.includes(grade)) return icon("trophies", size);
  return `<img class="cup" data-grade="${grade}" src="./icons/psapp/${grade}.svg" width="${size}" height="${size}" alt="" aria-hidden="true">`;
}
