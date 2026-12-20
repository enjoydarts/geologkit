#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../.." && pwd)
sdk_root="$repo_root/west-workspace/ncs-v3.2.0"
patch_file="$repo_root/firmware/patches/ncs-v3.2.0-bmm350-bounded-otp.patch"
legacy_patch_file="$repo_root/firmware/patches/ncs-v3.2.0-bmm350-bounded-otp-v1.patch"
zephyr_revision=a57ad913cf4ebc57bc20ae2353a54eef86c7a75e
pristine_c_sha256=7140829ae910f77243fcdfac8dfb20b55992c88af7077fe77af22e3bc2fdc87a
patched_c_sha256=eff90b5577400e601499eeb86584bf9440165b30d7303c3b1dccaff2738f9497
pristine_bus_sha256=1d4b6281de81f9d149a8c4d3a512f5688a8e8d611e0ad1fdc3d7ab7cece9f592
patched_bus_sha256=c25416f165c8926b2de6261a5eef1047d9838474b279d1d302dbc16981a33302
driver_file="$sdk_root/zephyr/drivers/sensor/bosch/bmm350/bmm350.c"
bus_file="$sdk_root/zephyr/drivers/sensor/bosch/bmm350/bmm350_bus.c"
mode=${1:-}

if [ "$mode" != "--check" ] && [ "$mode" != "--apply" ]; then
	printf '%s\n' "Usage: $0 --check|--apply"
	exit 2
fi

if [ "$(git -C "$sdk_root/zephyr" rev-parse HEAD)" != "$zephyr_revision" ]; then
	printf '%s\n' "Refusing to patch an unrecognized Zephyr driver revision."
	exit 1
fi

driver_sha256=$(shasum -a 256 "$driver_file" | awk '{print $1}')
bus_sha256=$(shasum -a 256 "$bus_file" | awk '{print $1}')
if [ "$driver_sha256" = "$patched_c_sha256" ] && [ "$bus_sha256" = "$patched_bus_sha256" ]; then
	printf '%s\n' "BMM350 bounded OTP and single-transaction I2C patch is already applied."
	exit 0
fi

if [ "$driver_sha256" = "$patched_c_sha256" ] && [ "$bus_sha256" = "$pristine_bus_sha256" ]; then
	if [ "$mode" = "--check" ]; then
		printf '%s\n' "Previous bounded OTP patch detected; --apply will add the I2C write fix."
		exit 0
	fi
	git -C "$sdk_root" apply --reverse "$legacy_patch_file"
	driver_sha256=$(shasum -a 256 "$driver_file" | awk '{print $1}')
	if [ "$driver_sha256" != "$pristine_c_sha256" ]; then
		printf '%s\n' "Could not restore the reviewed pristine BMM350 driver before upgrade."
		exit 1
	fi
elif [ "$driver_sha256" != "$pristine_c_sha256" ] || [ "$bus_sha256" != "$pristine_bus_sha256" ]; then
	printf '%s\n' "Refusing to patch BMM350 source with unrecognized content hashes."
	exit 1
fi

git -C "$sdk_root" apply --check "$patch_file"
if [ "$mode" = "--check" ]; then
	printf '%s\n' "Patch context matches the pinned NCS revision."
	exit 0
fi
git -C "$sdk_root" apply "$patch_file"
if [ "$(shasum -a 256 "$driver_file" | awk '{print $1}')" != "$patched_c_sha256" ] || \
	[ "$(shasum -a 256 "$bus_file" | awk '{print $1}')" != "$patched_bus_sha256" ]; then
	printf '%s\n' "Patched source hash differs from the reviewed result."
	exit 1
fi
printf '%s\n' "Applied bounded OTP and single-transaction I2C write patch."
