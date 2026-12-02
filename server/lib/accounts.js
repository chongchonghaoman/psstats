import crypto from "node:crypto";
import { hashPasswordScrypt, verifyScryptPassword } from "./viewAuth.js";

export const MAX_USERNAME_LENGTH = 64;
export const MAX_PASSWORD_LENGTH = 256;
export const ACCOUNT_TENANT = "public";

export function normalizeUsername(value) {
  if (typeof value !== "string") return null;
  const username = value.normalize("NFC").trim();
  if (!username || username.length > MAX_USERNAME_LENGTH || /[\u0000-\u001f\u007f]/.test(username)) return null;
  return username;
}
export function usernamePrefix(username, tenant = ACCOUNT_TENANT) {
  const digest = crypto.createHash("sha256").update(`${tenant}\0${username.normalize("NFC").toLocaleLowerCase()}`).digest("hex");
  return `accounts/${tenant}/names/${digest}/`;
}
export function generateLoginId() {
  return crypto.randomBytes(8).toString("hex").toUpperCase();
}
export function newAccount(username, password, tenant = ACCOUNT_TENANT) {
  const loginId = generateLoginId();
  return { id: crypto.randomBytes(16).toString("hex"), loginId, username, tenant, passwordHash: hashPasswordScrypt(password) };
}
export async function getAccount(store, loginId, tenant = ACCOUNT_TENANT) {
  if (typeof loginId !== "string" || !/^[A-Z0-9]{16}$/i.test(loginId.trim())) return null;
  return store.get(`accounts/${tenant}/login/${loginId.trim().toUpperCase()}.json`, {type: "json"});
}
export function verifyAccount(account, password) {
  return !!account && typeof account.id === "string" && typeof account.username === "string" && verifyScryptPassword(password, account.passwordHash);
}
