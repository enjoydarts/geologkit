#!/usr/bin/env python3
"""Provision an explicitly selected GeoLogKit device over USB serial."""

import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path

TOKEN_RE = re.compile(r"^[A-Za-z0-9._~+/=-]{43,512}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
PROFILES = {
    "soracom_air_jp": "soracom.io",
    "onomondo_trial": "onomondo",
    "onomondo_production": "onomondo",
}


def fail(message: str) -> "NoReturn":
    print(f"Provisioning failed: {message}", file=sys.stderr)
    raise SystemExit(2)


def get_serial(args):
    try:
        import serial  # pyserial from the nRF toolchain Python environment
    except ImportError:
        fail("pyserial is required; run with the Nordic SDK Python environment")
    try:
        return serial.Serial(args.port, baudrate=115200, timeout=0.1, write_timeout=10)
    except (OSError, serial.SerialException):
        fail("cannot open the selected serial port")


def write_all(port, data: bytes):
    offset = 0
    while offset < len(data):
        count = port.write(data[offset : offset + 16])
        if count <= 0:
            fail("serial write stopped before the full frame was sent")
        offset += count
        time.sleep(0.002)
    port.flush()


def read_status(port, prefix: str):
    tail = bytearray()
    line = bytearray()
    start = time.monotonic()
    pattern = re.compile(re.escape(prefix.encode("ascii")) + rb":(OK|ERR)")

    def report_safe_diagnostic(raw: bytes):
        markers = (b"GEOLOGKIT_PROVISION ", b"GEOLOGKIT_IDENTITY ")
        marker = next((value for value in markers if raw.startswith(value)), None)
        if marker is None:
            return
        try:
            value = json.loads(raw[len(marker) :])
        except (UnicodeDecodeError, ValueError):
            return
        if not isinstance(value, dict) or not isinstance(value.get("status"), str):
            return
        if not isinstance(value.get("code"), int) or isinstance(value.get("code"), bool):
            return
        stages = {
            "offline_error",
            "ca_error",
            "sim_error",
            "hash_error",
            "vault_error",
            "gnss_restore_error",
            "rejected",
            "vault_restore",
            "prepare_failed",
            "restore_failed",
            "stop_persist_failed",
            "enrollment",
        }
        status = value.get("status")
        if status in stages and -32768 <= value["code"] <= 32767:
            print(f"Device diagnostic: {status} (code {value['code']})", file=sys.stderr)

    while time.monotonic() - start < 30:
        chunk = port.read(128)
        if chunk:
            tail.extend(chunk)
            if len(tail) > 128:
                del tail[:-128]
            for byte in chunk:
                if byte == 10:
                    report_safe_diagnostic(bytes(line).rstrip(b"\r"))
                    line.clear()
                elif len(line) < 256:
                    line.append(byte)
                else:
                    line.clear()
            match = pattern.search(tail)
            if match:
                return match.group(1).decode("ascii")
    return None


def serial_control(args, command: bytes, prefix: str, success: str):
    if not args.port:
        fail("provide --port for a serial control command")
    port = get_serial(args)
    try:
        write_all(port, command)
        status = read_status(port, prefix)
    finally:
        port.close()
    if status != "OK":
        fail("device rejected the command or did not respond")
    print(success)


def copy_attestation(args):
    if not args.port:
        fail("provide --port for a serial control command")
    port = get_serial(args)
    response = bytearray()
    token_pattern = re.compile(rb"GLA1:([A-Za-z0-9_-]{1,127}\.[A-Za-z0-9_-]{1,127})\r?\n")
    try:
        write_all(port, b"GLA1")
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            response.extend(port.read(256))
            if len(response) > 1024:
                del response[:-1024]
            if b"GLA1:ERR" in response:
                fail("attestation unavailable; stop the LTE worker and check firmware support")
            match = token_pattern.search(response)
            if match:
                try:
                    subprocess.run(["pbcopy"], input=match.group(1), check=True)
                except (OSError, subprocess.CalledProcessError):
                    fail("could not copy the attestation token to the macOS clipboard")
                print("Device attestation token copied to clipboard for nRF Cloud onboarding.")
                return
        fail("device did not return an attestation token")
    finally:
        response[:] = b"\0" * len(response)
        port.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", help="JSON file with deviceId and deviceToken")
    parser.add_argument("--ca", help="trusted PEM CA certificate")
    parser.add_argument("--profile", choices=tuple(PROFILES))
    parser.add_argument("--apn")
    parser.add_argument("--rat", default="lte-m")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--port", help="explicit USB serial port")
    parser.add_argument("--start", action="store_true", help="explicitly enable the LTE worker after provisioning")
    parser.add_argument("--configure-only", action="store_true", help="provision and SIM-bind without enabling LTE sends")
    controls = parser.add_mutually_exclusive_group()
    controls.add_argument("--start-only", action="store_true", help="start a restored configuration")
    controls.add_argument("--stop", action="store_true", help="stop sending and persist the stopped state when supported")
    controls.add_argument("--attestation-clipboard", action="store_true", help="copy the device identity attestation to the macOS clipboard before LTE starts")
    args = parser.parse_args()

    if args.start_only or args.stop or args.attestation_clipboard:
        if args.config or args.ca or args.profile or args.start or args.configure_only or args.dry_run:
            fail("control commands cannot be combined with provisioning options")
        if args.attestation_clipboard:
            copy_attestation(args)
            return
        serial_control(args, b"GLS1" if args.start_only else b"GLT1",
                       "GLS1" if args.start_only else "GLT1",
                       "Explicit START accepted." if args.start_only else "STOP accepted; future sends are disabled.")
        return

    if args.configure_only and not args.port:
        fail("provide --port with --configure-only")
    if args.start and not args.port:
        fail("provide --port with --start")

    if not args.config:
        fail("provide --config explicitly (for example firmware/.env.production.local)")
    if not args.ca or not args.profile:
        fail("provide --ca and an explicit --profile")
    apn = args.apn or PROFILES[args.profile]
    if apn != PROFILES[args.profile] or args.rat != "lte-m":
        fail("unsupported SIM profile, APN, or RAT")
    try:
        settings = json.loads(Path(args.config).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        fail("cannot read a valid JSON config file")
    try:
        ca_text = Path(args.ca).read_text(encoding="ascii")
    except (OSError, UnicodeError):
        fail("cannot read the CA certificate")
    if not isinstance(settings, dict) or not isinstance(settings.get("deviceId"), str) or not UUID_RE.fullmatch(settings["deviceId"]):
        fail("deviceId must be a lowercase UUID")
    token = settings.get("deviceToken")
    if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
        fail("deviceToken must contain 43–512 base64 or URL-safe characters")
    ca_bytes = ca_text.encode("ascii")
    if len(ca_bytes) > 8192 or "-----BEGIN CERTIFICATE-----" not in ca_text or "-----END CERTIFICATE-----" not in ca_text:
        fail("CA PEM is malformed or exceeds 8192 bytes")
    config = {
        "device_uuid": settings["deviceId"],
        "bearer_token": token,
        "profile": args.profile,
        "apn": apn,
        "rat": args.rat,
        "ca_pem": ca_text,
    }
    payload = bytearray(json.dumps(config, separators=(",", ":")).encode("utf-8"))
    if len(payload) > 12288:
        payload[:] = b"\0" * len(payload)
        fail("provisioning payload exceeds the firmware frame limit")
    # Do not display or send the local API URL. Fixed endpoint selection is firmware-side.
    settings["deviceToken"] = ""
    ca_text = ""
    config["bearer_token"] = ""
    config["ca_pem"] = ""
    if args.dry_run or not args.port:
        payload[:] = b"\0" * len(payload)
        print(f"Configuration validated for {args.profile}. No device was contacted and no credentials were printed.")
        return
    if args.configure_only and args.start:
        payload[:] = b"\0" * len(payload)
        fail("choose either --configure-only or --start")
    if not args.start and not args.configure_only:
        payload[:] = b"\0" * len(payload)
        fail("serial provisioning requires explicit --start or --configure-only authorization")

    port = get_serial(args)
    frame = bytearray()
    try:
        frame = bytearray(b"GLP1" + len(payload).to_bytes(4, "big") + payload)
        write_all(port, frame)
        reply = read_status(port, "GLP1")
        if reply != "OK":
            fail("device rejected provisioning or did not respond; no credential details were returned")
        if args.configure_only:
            print("Device accepted provisioning and SIM binding. LTE sends remain disabled.")
            return
        write_all(port, b"GLS1")
        started = read_status(port, "GLS1")
        if started != "OK":
            fail("device rejected START or did not respond")
        print("Device accepted provisioning and explicit START; the LTE worker may now attach.")
    finally:
        frame[:] = b"\0" * len(frame)
        payload[:] = b"\0" * len(payload)
        port.close()


if __name__ == "__main__":
    main()
