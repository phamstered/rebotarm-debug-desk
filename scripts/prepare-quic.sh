#!/usr/bin/env bash
# Install nothing system-wide. Run on Ubuntu Jammy arm64, passing a new
# user-owned directory. CMake only opts in when given this explicit path.
set -euo pipefail
if [[ $# -ne 1 || -z "$1" || -e "$1" ]]; then
  echo "Usage: bash scripts/prepare-quic.sh NEW_DIRECTORY" >&2
  exit 2
fi
if [[ "$(dpkg --print-architecture)" != arm64 ]]; then
  echo "This binary is for Ubuntu 22.04 arm64" >&2
  exit 1
fi
umask 077
mkdir -p "$(dirname -- "$1")"
tmp=$(mktemp -d -- "$1.tmp.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
fetch() {
  curl --fail --retry 3 --proto '=https' --proto-redir '=https' --location --silent --show-error "$1" -o "$tmp/$2"
  ( cd "$tmp"; printf '%s  %s\n' "$3" "$2" | sha256sum --check )
}
mkdir "$tmp/include" "$tmp/lib"
base=https://raw.githubusercontent.com/microsoft/msquic/v2.6.5/src/inc
fetch "$base/msquic.h" include/msquic.h 3ebde22085df627140fd6208c638a9a3cd7dd3da9bd270f64f022b1c46b1bc4f
fetch "$base/msquic_posix.h" include/msquic_posix.h a0e11c5eb1a4bbd5e18e4f7a381dd024064df2ee76ed555b49c0b8a66c15f526
fetch "$base/quic_sal_stub.h" include/quic_sal_stub.h 8849135a95fee2a49373e168c12a89380de46e23c2136e6b0597394d09a9614c
fetch https://packages.microsoft.com/ubuntu/22.04/prod/pool/main/libm/libmsquic/libmsquic_2.6.5_arm64.deb msquic.deb d41b0dda458521e36a6006de6d1b96c117e3c6cbae47760f1b6e979147e55bd8
dpkg-deb -x "$tmp/msquic.deb" "$tmp/unpack"
mv "$tmp/unpack/usr/lib/aarch64-linux-gnu/libmsquic.so.2.6.5" "$tmp/lib/"
ln -s libmsquic.so.2.6.5 "$tmp/lib/libmsquic.so.2"
rm -rf -- "$tmp/unpack" "$tmp/msquic.deb"
mv -T -- "$tmp" "$1"
echo "Build with --cmake-args -DREBOTARM_MSQUIC_ROOT=$(realpath "$1")"
