#!/bin/bash
# Synthetic: the shape of LinuxGSM's info_game.sh, for scripts/linuxgsm-rcon-audit.mjs.

fn_info_game_json() {
	printf -v "${1}" '%s' "$(jq -r "${2}" "${servercfgfullpath}")"
}

fn_info_game_armar() {
	if [ -f "${servercfgfullpath}" ]; then
		fn_info_game_json "rconpassword" ".rcon.password"
		fn_info_game_json "rconport" ".rcon.port"
	fi
}

# A game that reads no RCON setting: rconport is only in this comment.
fn_info_game_vh() {
	# rconport
	servername="${servername:-"NOT SET"}"
}

fn_info_game_source() {
	rconport="${port:-"0"}"
}

fn_info_game_newgame() {
	fn_info_game_json "rconenabled" ".admin.enabled"
}
