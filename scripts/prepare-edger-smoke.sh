#!/usr/bin/env bash
# CI-only, daemonless runtime preparation. No user configuration is read or written.
set -euo pipefail
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || {
  echo 'EdgeR smoke preparation requires Linux/x86_64' >&2
  exit 1
}
for name in RUNNER_TEMP GITHUB_ENV GITHUB_PATH; do
  value="${!name:-}"
  [[ -n "$value" && "$value" == /* && "$value" != *$'\r'* && "$value" != *$'\n'* ]] || {
    echo "Invalid CI path: $name" >&2
    exit 1
  }
done
[[ -d "$RUNNER_TEMP" && -f "$GITHUB_ENV" && -f "$GITHUB_PATH" ]]
runtime_dir="$(mktemp -d "$RUNNER_TEMP/cinzel-edger-smoke.XXXXXXXX")"
# Publish the owned root immediately so the final CI step can clean failed preparation.
printf 'EDGER_SMOKE_RUNTIME_DIR=%s\n' "$runtime_dir" >> "$GITHUB_ENV"
python3 -I - "$runtime_dir" "$GITHUB_ENV" "$GITHUB_PATH" <<'PY'
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import zipfile

root, github_env, github_path = map(Path, sys.argv[1:])
bin_dir = root / "bin"
bin_dir.mkdir()
(root / "app/core-worker-overlays").mkdir(parents=True)
(root / "app/workers").mkdir()
(root / "deno-cache").mkdir()
docker_config = root / "docker-config"
docker_config.mkdir()
(docker_config / "config.json").write_text('{"auths":{}}\n')
image = "ghcr.io/djalmajr/edger@sha256:6426bc44ec90027800a890ae2e511331ec617f9888bf80b5bbfaf3fad60702dd"
assets = [
    ("sqld", "https://github.com/tursodatabase/libsql/releases/download/libsql-server-v0.24.32/libsql-server-x86_64-unknown-linux-gnu.tar.xz",
     "71720fc8648c19efef416efebd47145ef59b62e198770533530a858e1336879f",
     "libsql-server-x86_64-unknown-linux-gnu/sqld",
     "0863c3fbe68ac9714bca2cec1330def7a0ba5e4a29f199bf60ef46fa0c95b895"),
    ("deno", "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
     "e890975bc2549807bbcc0b584ffafda72cc7c93349dd99c80483dd784f6c4609", "deno",
     "368bca08999e02c6911b8f248167b582276b1f547db5712b6e736d7eda1dbda7"),
    ("crane", "https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_x86_64.tar.gz",
     "0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0", "crane",
     "8e75c326adb43b053cfd78b9b987663f8f4fe4557f4d3915905643f25c730992"),
]

def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def run(argv, timeout=30, env=None):
    return subprocess.run(argv, check=True, capture_output=True, text=True,
                          timeout=timeout, env=env).stdout.strip()


def safe_name(name):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or "\x00" in name:
        raise ValueError("Unsafe archive path")
    return path.as_posix()


receipt = {"image": image, "platform": platform.platform(),
           "architecture": platform.machine(), "assets": [], "diagnostics": {}}
archives = []
try:
    for name, url, archive_sha, member_name, binary_sha in assets:
        archive = root / (name + ".archive")
        archives.append(archive)
        run(["curl", "--disable", "--fail", "--silent", "--show-error", "--location",
             "--proto", "=https", "--proto-redir", "=https",
             "--connect-timeout", "20", "--max-time", "240",
             "--output", str(archive), url], timeout=250)
        if sha(archive) != archive_sha:
            raise ValueError(name + " archive SHA256 mismatch")
        target = bin_dir / name
        if name == "deno":
            with zipfile.ZipFile(archive) as package:
                members = [m for m in package.infolist() if safe_name(m.filename) == member_name]
                if len(members) != 1:
                    raise ValueError("Unexpected Deno archive shape")
                member = members[0]
                mode = member.external_attr >> 16
                if member.is_dir() or stat.S_IFMT(mode) not in (0, stat.S_IFREG):
                    raise ValueError("Deno member is not a regular file")
                with package.open(member) as source, target.open("xb") as dest:
                    shutil.copyfileobj(source, dest)
        else:
            with tarfile.open(archive) as package:
                members = [m for m in package if safe_name(m.name) == member_name]
                if len(members) != 1 or not members[0].isreg():
                    raise ValueError(name + " member is not a unique regular file")
                with package.extractfile(members[0]) as source, target.open("xb") as dest:
                    shutil.copyfileobj(source, dest)
        if sha(target) != binary_sha:
            raise ValueError(name + " binary SHA256 mismatch")
        target.chmod(0o755)
        receipt["assets"].append(dict(name=name, url=url, archiveSha256=archive_sha,
                                      binarySha256=binary_sha))

    export = root / "rootfs.tar"
    archives.append(export)
    # Empty auths prevents crane from consulting the runner's Docker credentials.
    crane_env = {key: os.environ[key] for key in ("PATH", "LANG", "SSL_CERT_FILE", "SSL_CERT_DIR")
                 if key in os.environ}
    crane_env["DOCKER_CONFIG"] = str(docker_config)
    run([str(bin_dir / "crane"), "export", "--platform", "linux/amd64", image, str(export)],
        timeout=600, env=crane_env)
    core = "opt/edger/core-workers"
    binary = "usr/local/bin/edger"
    seen = set()
    with tarfile.open(export) as package:
        for member in package:
            name = safe_name(member.name)
            selected = name == binary or name == core or name.startswith(core + "/")
            ancestor = name in ("usr", "usr/local", "usr/local/bin", "opt", "opt/edger")
            if ancestor and not member.isdir():
                raise ValueError("Unexpected runtime ancestor shape: " + name)
            if not selected:
                continue
            if name in seen or not (member.isdir() or member.isreg()):
                raise ValueError("Unexpected runtime member shape: " + name)
            seen.add(name)
            if name == binary and not member.isreg():
                raise ValueError("EdgeR binary must be a regular file")
            dest = root / name
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                with package.extractfile(member) as source, dest.open("xb") as output:
                    shutil.copyfileobj(source, output)
                dest.chmod(0o644)
    edger = root / binary
    if not edger.is_file() or not edger.stat().st_size:
        raise ValueError("Missing EdgeR binary")
    for worker in ("cpanel", "webide"):
        manifest = root / core / worker / "manifest.yaml"
        dist = root / core / worker / "dist"
        if not manifest.is_file() or not manifest.stat().st_size or not dist.is_dir():
            raise ValueError("Missing core worker manifest/dist: " + worker)
        if not any(p.is_file() and p.stat().st_size for p in dist.rglob("*")):
            raise ValueError("Empty core worker dist: " + worker)
    edger.chmod(0o755)
    # Deno is the verified upstream release, not a claim of image binary parity.
    for name, path in (("sqld", bin_dir / "sqld"), ("deno", bin_dir / "deno"), ("edger", edger)):
        diagnostic = {"sha256": sha(path), "file": run(["file", str(path)])}
        linked = subprocess.run(["ldd", str(path)], capture_output=True, text=True, timeout=30)
        diagnostic["ldd"] = (linked.stdout + linked.stderr).strip()
        diagnostic["lddExit"] = linked.returncode
        if "not found" in diagnostic["ldd"]:
            raise ValueError("Missing shared library: " + name)
        if name == "edger":
            # This entry point always starts the server; it does not parse CLI flags.
            # The smoke starts it with the explicit local configuration.
            diagnostic["versionProbe"] = "unsupported"
            diagnostic["executionProbe"] = "deferred-to-smoke"
        else:
            diagnostic["version"] = run([str(path), "--version"])
        receipt["diagnostics"][name] = diagnostic
    receipt["craneVersion"] = run([str(bin_dir / "crane"), "version"])
    receipt["coreFilesSha256"] = {str(p.relative_to(root)): sha(p)
                                     for p in sorted((root / core).rglob("*")) if p.is_file()}
    paths = {"EDGER_BIN": edger, "EDGER_DENO_BIN": bin_dir / "deno",
             "EDGER_CORE_WORKER_DIR": root / core,
             "EDGER_CORE_WORKER_OVERLAY_DIR": root / "app/core-worker-overlays",
             "EDGER_CWD": root / "app", "DENO_DIR": root / "deno-cache"}
    with github_env.open("a") as output:
        for key, path in paths.items():
            output.write(f"{key}={path}\n")
    with github_path.open("a") as output:
        output.write(str(bin_dir) + "\n")
    receipt["status"] = "prepared"
finally:
    # Only explicit files created inside this invocation's mktemp root.
    for archive in archives:
        archive.unlink(missing_ok=True)
    (root / "runtime-receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
PY
