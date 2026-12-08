#!/bin/sh
set -eu

if [ "$#" -eq 0 ]; then
    echo "用法: npm run native -- cloudflared hysteria sing-box easytier sc" >&2
    exit 1
fi
case "$(uname -m)" in
    x86_64) arch=amd64; et_arch=x86_64 ;;
    aarch64|arm64) arch=arm64; et_arch=aarch64 ;;
    *) echo "不支持当前 CPU 架构" >&2; exit 1 ;;
esac
if [ "$(uname -s)" != Linux ]; then
    echo "原生程序安装脚本适用于 Linux" >&2
    exit 1
fi

target=${ZVPS_BIN_DIR:-${DATA_DIR:-$HOME/.zvps}/bin}
mkdir -p "$target"
work=$(mktemp -d "$target/.native-XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

fetch() {
    curl --fail --silent --show-error --location --retry 3 --connect-timeout 15 "$1" -o "$2"
}

publish() {
    install -m 755 "$1" "$work/$2.ready"
    mv -f "$work/$2.ready" "$target/$2"
    echo "已安装 $target/$2"
}

for tool in "$@"; do
    case "$tool" in
        cloudflared)
            fetch "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$arch" "$work/binary"
            publish "$work/binary" cloudflared
            ;;
        hysteria)
            fetch "https://github.com/apernet/hysteria/releases/latest/download/hysteria-linux-$arch" "$work/binary"
            publish "$work/binary" hysteria
            ;;
        sing-box)
            release=1.14.0-alpha.24
            archive=sing-box-$release-linux-$arch
            fetch "https://github.com/SagerNet/sing-box/releases/download/v$release/$archive.tar.gz" "$work/sb.tar.gz"
            tar -xzf "$work/sb.tar.gz" -C "$work"
            publish "$work/$archive/sing-box" sing-box
            ;;
        easytier)
            release=v2.6.4
            fetch "https://github.com/EasyTier/EasyTier/releases/download/$release/easytier-linux-$et_arch-$release.zip" "$work/et.zip"
            unzip -oq "$work/et.zip" -d "$work/et"
            publish "$(find "$work/et" -type f -name easytier-core -print -quit)" easytier-core
            publish "$(find "$work/et" -type f -name easytier-cli -print -quit)" easytier-cli
            ;;
        sc)
            fetch "https://github.com/aptible/supercronic/releases/download/v0.2.44/supercronic-linux-$arch" "$work/binary"
            publish "$work/binary" sc
            ;;
        *) echo "未知程序: $tool" >&2; exit 1 ;;
    esac
done
