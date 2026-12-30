#!/usr/bin/env python3
"""Run each program in QEMU, save its RAM 24 times, and pack code and RAM: record.py <folder with .elf files> <output folder>"""
import concurrent.futures, glob, gzip, json, os, socket, struct, subprocess, sys, tempfile, time

RAM, SIZE = 0x20000000, 24576
TIMES = [0.5 + 0.15 * i for i in range(8)] + [3 + 0.4 * i for i in range(16)]


def code_of(elf):
    """The loadable bytes below the RAM, from address 0."""
    d = open(elf, "rb").read()
    offset, = struct.unpack_from("<I", d, 28)
    size, count = struct.unpack_from("<HH", d, 42)
    out = bytearray()
    for i in range(count):
        kind, pos, _, address, length = struct.unpack_from("<5I", d, offset + i * size)
        if kind == 1 and length and address < RAM:
            out = out.ljust(address, b"\0")
            out[address:address + length] = d[pos:pos + length]
    return bytes(out)


def record(elf, folder):
    name = os.path.basename(elf)[:-4]
    with tempfile.TemporaryDirectory() as tmp:
        path = tmp + "/qmp"
        qemu = subprocess.Popen([os.environ.get("QEMU", "qemu-system-arm"), *os.environ.get("QEMU_ARGS", "").split(), "-M", "mps2-an386",
                                 "-display", "none", "-serial", "none", "-monitor", "none", "-kernel", elf, "-qmp", f"unix:{path},server=on,wait=off"])
        try:
            start = time.time()
            while not os.path.exists(path):
                if qemu.poll() is not None or time.time() - start > 10:
                    raise RuntimeError("QEMU did not start")
                time.sleep(0.02)
            link = socket.socket(socket.AF_UNIX)
            link.connect(path)
            f = link.makefile("rw")

            def ask(command, **arguments):
                f.write(json.dumps({"execute": command, "arguments": arguments}) + "\n")
                f.flush()
                while True:
                    r = json.loads(f.readline())
                    if "error" in r:
                        raise RuntimeError(r["error"])
                    if "return" in r:
                        return
            f.readline()
            ask("qmp_capabilities")
            code, last = code_of(elf), bytes(SIZE)
            out = bytearray(struct.pack("<II", len(code), len(TIMES)) + code)
            for t in TIMES:
                time.sleep(max(0, start + t - time.time()))
                ask("pmemsave", val=RAM, size=SIZE, filename=tmp + "/ram")
                now = open(tmp + "/ram", "rb").read()
                out += bytes(a ^ b for a, b in zip(now, last))  # only the differences, so that it compresses well
                last = now
        finally:
            qemu.kill()
            qemu.wait()
    with open(f"{folder}/{name}.gz", "wb") as f:
        f.write(gzip.compress(bytes(out), 9, mtime=0))
    return name


if __name__ == "__main__":
    os.makedirs(sys.argv[2], exist_ok=True)
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        for n in pool.map(lambda e: record(e, sys.argv[2]), sorted(glob.glob(sys.argv[1] + "/*.elf"))):
            print(n)
