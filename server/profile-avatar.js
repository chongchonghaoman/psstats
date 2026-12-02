export function avatarImage(player) {
  if (!/^[A-Z0-9]{16}$/.test(player?.loginId || "") || !/^[a-f0-9]{64}$/.test(player?.avatarHash || "")) return "";
  return `<img class="player-photo" alt="" src="./api/member/avatar?player=${player.loginId}&amp;v=${player.avatarHash}" decoding="async">`;
}
