#!/bin/bash
# Mounts the NAS photo share for Wanderbook if it is not mounted yet, read-only.
# Run periodically by launchd (ch.codeschmiede.wanderbook-mount): the login keychain with the
# password is open there, but not in an ssh session. The NAS user may only read this share. Store
# its password in Terminal on the Mac (not over ssh):
#   security add-internet-password -U -s servlomuff2.fritz.box -a wanderbook -r "smb " -w
set -euo pipefail

SMB_HOST=servlomuff2.fritz.box
SMB_SHARE=Photo
SMB_USER=wanderbook
MOUNT_POINT="$HOME/mnt/$SMB_SHARE"

if mount | grep -q " on $MOUNT_POINT (smbfs"; then
  exit 0
fi

mkdir -p "$MOUNT_POINT"
if ! PASSWORD=$(security find-internet-password -s "$SMB_HOST" -a "$SMB_USER" -w); then
  echo "$(date -u +%FT%TZ) no password for $SMB_USER@$SMB_HOST in the keychain" >&2
  exit 1
fi
urlencode() {
  local LC_ALL=C s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [a-zA-Z0-9.~_-]) out+="$c" ;;
      *) out+=$(printf '%%%02X' "'$c") ;;
    esac
  done
  printf '%s' "$out"
}

# mount_smbfs repeats the whole URL, password included, in its error messages.
redact() { sed -E 's|//[^/ ]*@|//***@|g'; }

if mount_smbfs -o nobrowse,rdonly "//$SMB_USER:$(urlencode "$PASSWORD")@$SMB_HOST/$SMB_SHARE" "$MOUNT_POINT" 2> >(redact >&2); then
  echo "$(date -u +%FT%TZ) mounted //$SMB_HOST/$SMB_SHARE at $MOUNT_POINT"
else
  echo "$(date -u +%FT%TZ) mount of //$SMB_HOST/$SMB_SHARE failed" >&2
  exit 1
fi
