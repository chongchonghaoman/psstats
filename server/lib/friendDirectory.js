import { getAccount, normalizeUsername, usernamePrefix } from "./accounts.js";
import { displayNamesPrefix, PLAYER_NUMBER, readIdentity } from "./memberIdentity.js";
import { listKeys } from "./store.js";

export const playerNumber = PLAYER_NUMBER;
const googleNumber = /^G[A-Z2-7]{15}$/;
const directoryKey = id => "social/google/numbers/" + id;
const googleNames = name => usernamePrefix(name, "social-google");
const publicPlayer = row => ({loginId: row.loginId, username: row.username});
const storeOptions = {cacheControl:"private, no-store"};

const memberIdPattern = /^[0-9a-f]{32}$/;

export async function indexGooglePlayer(store, member) {
  if (!googleNumber.test(member.loginId)) return;
  const key = directoryKey(member.loginId);
  const existing = await store.get(key, {type:"json"});
  // Records written before friend profiles lack the private member id. The next
  // sign-in repairs them; the id is never part of publicPlayer().
  if (existing && (memberIdPattern.test(existing.memberId) || !memberIdPattern.test(member.id))) return;
  // The number record is the commit marker. A failed earlier write can be retried.
  await store.set(googleNames(member.username) + member.loginId + ".json", JSON.stringify({loginId:member.loginId}), storeOptions);
  await store.set(key, JSON.stringify({...publicPlayer(member), ...(memberIdPattern.test(member.id) && {memberId:member.id})}), storeOptions);
}

// Server-side only: the account namespace of a player, used to read data a friend may see.
export async function memberAccount(store, id) {
  if (!playerNumber.test(id)) return null;
  const row = googleNumber.test(id) ? await store.get(directoryKey(id), {type:"json"}) : await getAccount(store,id);
  const memberId = googleNumber.test(id) ? row?.memberId : row?.id;
  if (row?.loginId !== id || typeof row.username !== "string" || !memberIdPattern.test(memberId || "")) return null;
  return {kind:"member", id:memberId, loginId:id, username:row.username};
}

export async function findPlayer(store, id) {
  if (!playerNumber.test(id)) return null;
  const row = googleNumber.test(id) ? await store.get(directoryKey(id), {type:"json"}) : await getAccount(store,id);
  if (row?.loginId !== id || typeof row.username !== "string") return null;
  const {displayName, avatarHash} = await readIdentity(store, id);
  return {...publicPlayer(row), displayName: displayName || row.username, ...(avatarHash && {avatarHash})};
}

export async function findPlayers(store, query, ownId) {
  const name = normalizeUsername(query);
  if (!name) return [];
  const indexes = await Promise.all([usernamePrefix(name), googleNames(name), displayNamesPrefix(name)].map(prefix => listKeys(store, prefix)));
  const number = name.toUpperCase();
  const ids = new Set(playerNumber.test(number) ? [number] : []);
  for (const key of indexes.flat()) {
    const match = /\/([A-Z0-9]{16})\.json$/.exec(key);
    if (match) ids.add(match[1]);
  }
  ids.delete(ownId);
  const rows = await Promise.all([...ids].slice(0,20).map(id=>findPlayer(store,id)));
  const queryName = name.toLocaleLowerCase();
  return rows.filter(row => row && (row.loginId === number ||
    [row.username, row.displayName].some(value => value.normalize("NFC").toLocaleLowerCase() === queryName))).slice(0,10);
}
