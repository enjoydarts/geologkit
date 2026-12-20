#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../.." && pwd)
sdk_root="$repo_root/west-workspace/ncs-v3.2.0"
patch_file="$repo_root/firmware/patches/ncs-v3.2.0-bmm350-bounded-otp.patch"
zephyr_revision=a57ad913cf4ebc57bc20ae2353a54eef86c7a75e
pristine_sha256=7140829ae910f77243fcdfac8dfb20b55992c88af7077fe77af22e3bc2fdc87a
patched_sha256=0e1e674849a2e985555f76e26eac48e7d960a7a1ff44fca22f8598343da27160
driver_file="$sdk_root/zephyr/drivers/sensor/bosch/bmm350/bmm350.c"
mode=${1:-}

if [ "$mode" != "--check" ] && [ "$mode" != "--apply" ]; then
	printf '%s\n' "Usage: $0 --check|--apply"
	exit 2
fi

if [ "$(git -C "$sdk_root/zephyr" rev-parse HEAD)" != "$zephyr_revision" ]; then
	printf '%s\n' "Refusing to patch an unrecognized Zephyr driver revision."
	exit 1
fi

source_sha256=$(shasum -a 256 "$driver_file" | awk '{print $1}')
if [ "$source_sha256" = "$patched_sha256" ]; then
	printf '%s\n' "BMM350 OTP timeout patch is already applied."
	exit 0
fi
if [ "$source_sha256" != "$pristine_sha256" ]; then
	printf '%s\n' "Refusing to patch BMM350 source with an unrecognized content hash."
	exit 1
fi

git -C "$sdk_root" apply --check "$patch_file"
if [ "$mode" = "--check" ]; then
	printf '%s\n' "Patch context matches the pinned NCS revision."
	exit 0
fi
git -C "$sdk_root" apply "$patch_file"
if [ "$(shasum -a 256 "$driver_file" | awk '{print $1}')" != "$patched_sha256" ]; then
	printf '%s\n' "Patched source hash differs from the reviewed result."
	exit 1
fi
printf '%s\n' "Applied bounded BMM350 OTP polling patch."
