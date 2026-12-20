#!/usr/bin/env python3
"""Download or explicitly erase a GeoLogKit USB waveform capture.

Requires pyserial (`python3 -m pip install pyserial`). Download never erases or
overwrites the device slot or an existing local file.
"""

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path

try:
    import serial
except ImportError as exc:
    raise SystemExit("pyserial is required: python3 -m pip install pyserial") from exc

MAX_CAPTURE_BYTES = 4 * 1024 * 1024
READ_CHUNK = 512


def write_command(port, command):
    # The diagnostic firmware polls UART RX; pace command bytes so the
    # bridge cannot overrun its bounded hardware FIFO while the thread sleeps.
    for byte in command.encode("ascii"):
        port.write(bytes([byte]))
        port.flush()
        time.sleep(0.025)


def read_line(port):
    line = port.readline()
    if not line:
        raise TimeoutError("timed out waiting for device response")
    return line.decode("ascii", errors="strict").strip()


def list_captures(port):
    port.reset_input_buffer()
    write_command(port, "GLC1:LIST\n")
    captures = []
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        line = read_line(port)
        if line == "GLC1:END":
            return captures
        if line.startswith("GLC1:M "):
            captures.append(json.loads(line[7:]))
        elif line.startswith("GLC1:ERR"):
            raise RuntimeError(line)
    raise TimeoutError("capture list did not finish")


def erase_capture(port, capture_id):
    if not capture_id or len(capture_id) != 16:
        raise ValueError("capture id must be 16 hexadecimal characters")
    port.reset_input_buffer()
    write_command(port, f"GLC1:ERASE {capture_id}\n")
    response = read_line(port)
    if response != "GLC1:OK":
        raise RuntimeError(f"device refused erase: {response}")
    print(json.dumps({"erased_capture_id": capture_id}))


def erase_slot(port, slot):
    if not (0 <= slot < 32):
        raise ValueError("slot must be between 0 and 31")
    port.reset_input_buffer()
    write_command(port, f"GLC1:ERASE_SLOT {slot}\n")
    response = read_line(port)
    if response != "GLC1:OK":
        raise RuntimeError(f"device refused slot erase: {response}")
    print(json.dumps({"erased_slot": slot}))


def download_capture(port, capture):
    capture_id = capture["capture_id"]
    size = capture["size_bytes"]
    if capture.get("state") != "complete":
        raise ValueError("only complete captures can be downloaded")
    if not isinstance(size, int) or not (0 < size <= MAX_CAPTURE_BYTES):
        raise ValueError("device manifest has an invalid capture size")

    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    binary_path = output_dir / f"{capture_id}.bin"
    manifest_path = output_dir / f"{capture_id}.json"
    if binary_path.exists() or manifest_path.exists():
        raise FileExistsError("refusing to overwrite a local capture")

    data = bytearray()
    offset = 0
    while offset < size:
        length = min(READ_CHUNK, size - offset)
        write_command(port, f"GLC1:READ {capture_id} {offset} {length}\n")
        response = read_line(port)
        expected_header = f"GLC1:DATA {offset} {length}"
        if response != expected_header:
            raise RuntimeError(f"device returned {response!r}, expected {expected_header!r}")
        remaining = length
        while remaining:
            chunk = port.read(remaining)
            if not chunk:
                raise TimeoutError("timed out during binary capture transfer")
            data.extend(chunk)
            remaining -= len(chunk)
        if read_line(port) != "GLC1:END":
            raise RuntimeError("device did not terminate the binary chunk")
        offset += length

    observed_sha256 = hashlib.sha256(data).hexdigest()
    if observed_sha256 != capture["sha256"]:
        raise ValueError("downloaded capture SHA-256 does not match the device manifest")
    with binary_path.open("xb") as binary_file:
        binary_file.write(data)
    with manifest_path.open("x", encoding="utf-8") as manifest_file:
        json.dump(capture, manifest_file, indent=2)
        manifest_file.write("\n")
    print(json.dumps({"binary": str(binary_path), "manifest": str(manifest_path),
                      "sha256": observed_sha256, "size_bytes": size}, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", required=True, help="USB serial device, e.g. /dev/cu.usbmodem...")
    parser.add_argument("--baud", type=int, default=115200)
    parser.add_argument("--capture-id", help="download this id; default is newest complete capture")
    parser.add_argument("--output-dir", default="captures")
    parser.add_argument("--list", action="store_true", help="list stored capture manifests")
    parser.add_argument("--finalize-frames", type=int, help="recover a completed measurement only when the independent log confirms this exact frame count")
    parser.add_argument("--erase", action="store_true", help="explicitly erase the selected device capture")
    parser.add_argument("--erase-slot", type=int,
                        help="explicitly erase a damaged slot by index (0 through 31)")
    global args
    args = parser.parse_args()

    with serial.Serial(args.port, args.baud, timeout=3, write_timeout=3) as port:
        captures = list_captures(port)
        if args.list:
            print(json.dumps(captures, indent=2))
            return
        if args.erase_slot is not None:
            erase_slot(port, args.erase_slot)
            return
        if args.erase:
            if not args.capture_id:
                raise ValueError("--erase requires --capture-id")
            erase_capture(port, args.capture_id)
            return
        if args.finalize_frames is not None:
            if not args.capture_id or len(args.capture_id) != 16 or not 1 <= args.finalize_frames <= 1000:
                raise ValueError("--finalize-frames requires capture id and bounded verified frame count")
            selected = next((c for c in captures if c["capture_id"] == args.capture_id), None)
            if selected is None or selected.get("state") != "in_progress":
                raise ValueError("matching in-progress capture required")
            write_command(port, f"GLC1:FINALIZE {args.capture_id} {args.finalize_frames}\n")
            response = read_line(port)
            if not response.startswith("GLC1:M "):
                raise RuntimeError(f"device refused recovery: {response}")
            recovered = json.loads(response[7:])
            if recovered.get("capture_id") != args.capture_id or recovered.get("state") != "complete" or recovered.get("frame_count") != args.finalize_frames:
                raise ValueError("unexpected recovered manifest")
            captures = list_captures(port)
        complete = [capture for capture in captures if capture.get("state") == "complete"]
        if not args.capture_id:
            raise ValueError("pass --capture-id from the capture list; no slot-order assumption is made")
        selected = next((c for c in complete if c["capture_id"] == args.capture_id), None)
        if selected is None:
            raise ValueError("no matching complete capture; use device output to inspect stored IDs")
        download_capture(port, selected)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, TimeoutError, json.JSONDecodeError) as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1) from exc
