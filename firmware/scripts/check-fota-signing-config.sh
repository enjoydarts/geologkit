#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
	printf 'usage: %s <application .config> <sysbuild .config>\n' "$0" >&2
	exit 2
fi
app_config=$1
sysbuild_config=$2
for config in "$app_config" "$sysbuild_config"; do
	if [[ ! -r "$config" ]]; then
		printf 'FOTA signing gate: cannot read %s\n' "$config" >&2
		exit 2
	fi
	if grep -Eq 'root-ec-p256\.pem|nsib_signing_key\.pem' "$config"; then
		printf 'FOTA signing gate: tracked NCS/board development key detected in %s\n' "$config" >&2
		exit 1
	fi
done

grep -qx 'CONFIG_GEOLOGKIT_SECURE_FOTA=y' "$app_config" || {
	printf 'FOTA signing gate: secure FOTA is not enabled in application config\n' >&2
	exit 1
}
grep -qx 'CONFIG_GEOLOGKIT_FOTA_PERSISTENT_BINDING=y' "$app_config" || {
	printf 'FOTA signing gate: persistent offer binding is not enabled\n' >&2
	exit 1
}
grep -qx 'CONFIG_GEOLOGKIT_FOTA_BOOT_CHAIN_AUDITED=y' "$app_config" || {
	printf 'FOTA signing gate: boot-chain key audit acknowledgement is missing\n' >&2
	exit 1
}
if grep -qx 'CONFIG_FOTA_CLIENT_AUTOSCHEDULE_UPDATE=y' "$app_config"; then
	printf 'FOTA signing gate: SDK auto-schedule must be disabled for digest readback\n' >&2
	exit 1
fi

release_key=$(sed -n 's/^CONFIG_GEOLOGKIT_FOTA_RELEASE_KEY_XY="\([0-9a-fA-F]*\)"$/\1/p' "$app_config")
if [[ ${#release_key} -ne 128 ]]; then
	printf 'FOTA signing gate: independent P-256 public key must be exactly 128 hex characters\n' >&2
	exit 1
fi
api_host=$(sed -n 's/^CONFIG_GEOLOGKIT_FOTA_API_HOST="\([^"]*\)"$/\1/p' "$app_config")
if [[ -z "$api_host" ]]; then
	printf 'FOTA signing gate: pinned API host is empty\n' >&2
	exit 1
fi

printf 'FOTA signing config passed tracked-key checks; audit production key provenance before use.\n'
