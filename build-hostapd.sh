#!/usr/bin/env bash
# Recompile hostapd avec le correctif "spurious class3" non fatal.
# Necessaire car iwlwifi (Intel CNVi) renvoie -EINVAL sur NL80211_CMD_UNEXPECTED_FRAME,
# ce que hostapd 2.11+ traite a tort comme une erreur bloquante.
#   bash twinfi-portal/build-hostapd.sh        (pas besoin de root)
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
SRC=${TWINFI_HOSTAP_SRC:-/tmp/twinfi-hostap}
OUT="$HERE/bin/hostapd-twinfi"

command -v gcc make git >/dev/null || { echo "gcc/make/git requis"; exit 1; }

if [[ ! -d "$SRC/.git" ]]; then
  echo "[*] recuperation des sources hostap"
  git clone --depth 1 https://w1.fi/hostap.git "$SRC"
fi

cd "$SRC"
if ! grep -q 'spurious class3 refuse' src/drivers/driver_nl80211.c; then
  echo "[*] application du correctif"
  perl -0pi -e 's/\tif \(nl80211_register_spurious_class3\(bss\)\)\n\t\tgoto out_err;/\tif (nl80211_register_spurious_class3(bss))\n\t\twpa_printf(MSG_INFO, "nl80211: spurious class3 refuse par le pilote - on continue");/' \
    src/drivers/driver_nl80211.c
fi

# libnl-genl-3-dev peut manquer : on pointe sur la bibliotheque runtime si besoin.
LDFLAGS_EXTRA=""
if [[ ! -e /usr/lib/x86_64-linux-gnu/libnl-genl-3.so ]]; then
  mkdir -p /tmp/twinfi-lib
  ln -sf "$(ls /usr/lib/x86_64-linux-gnu/libnl-genl-3.so.200 2>/dev/null)" /tmp/twinfi-lib/libnl-genl-3.so
  LDFLAGS_EXTRA="-L/tmp/twinfi-lib"
  echo "[*] libnl-genl-3-dev absent : contournement via libnl-genl-3.so.200"
fi

cd hostapd
[[ -f .config ]] || cp defconfig .config
echo "[*] compilation"
make -j"$(nproc)" LDFLAGS="$LDFLAGS_EXTRA" >/dev/null
mkdir -p "$HERE/bin"
install -m 755 hostapd "$OUT"
echo "[+] installe : $OUT ($("$OUT" -v 2>&1 | head -1))"
