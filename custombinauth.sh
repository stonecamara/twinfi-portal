#!/bin/bash
# TwinFi - extension BinAuth openNDS.
#
# Ce fichier est SOURCE par /usr/lib/opennds/binauth_log.sh (via le stub
# /usr/lib/opennds/custombinauth.sh). Il ne doit donc PAS faire "exit".
#
# Contrat binauth_log.sh :
#   auth_client : $1=method $2=mac $3=originurl $4=useragent $5=ip $6=token $7=custom(b64)
#   autre       : $1=method $2=mac $3=bytes_in $4=bytes_out $5=start $6=end $7=token $8=custom(b64)
# Variables de sortie : exitlevel, session_length, upload_rate, download_rate,
#                       upload_quota, download_quota

TWINFI_DB="${TWINFI_DB:-/var/lib/twinfi/twinfi.db}"
# Cle FAS : TWINFI_SECRET, sinon emplacements usuels (donnees puis dossier du depot).
if [ -z "${TWINFI_SECRET:-}" ]; then
	for _cand in /var/lib/twinfi/secret.key "$(dirname "${BASH_SOURCE[0]:-$0}")/secret.key"; do
		if [ -r "$_cand" ]; then
			TWINFI_SECRET="$_cand"
			break
		fi
	done
fi
TWINFI_AUTHLOG="${TWINFI_AUTHLOG:-/run/twinfi/auth.log}"
TWINFI_BINAUTH_ERR="${TWINFI_BINAUTH_ERR:-/run/twinfi/binauth.err}"

SQLITE=/usr/bin/sqlite3
OPENSSL=/usr/bin/openssl
BASE64=/usr/bin/base64

FASKEY="$(tr -d '[:space:]' < "$TWINFI_SECRET" 2>/dev/null)"

mkdir -p "$(dirname "$TWINFI_AUTHLOG")" 2>/dev/null
: >> "$TWINFI_AUTHLOG" 2>/dev/null
chmod 0644 "$TWINFI_AUTHLOG" 2>/dev/null

logline() {
	printf '%s\n' "$1" >> "$TWINFI_AUTHLOG" 2>/dev/null
}

errlog() {
	printf '%s %s\n' "$(date +%s)" "$*" >> "$TWINFI_BINAUTH_ERR" 2>/dev/null
}

method="$1"
ts="$(date +%s)"

case "$method" in
	auth_client)
		mac="$2"
		ip="$5"
		token="$6"
		custom_b64="$7"

		custom_b64="$(printf '%b' "$(printf '%s' "$custom_b64" | sed 's/%/\\x/g')")"
		custom="$(printf '%s' "$custom_b64" | "$BASE64" -d 2>/dev/null)"
		ticket_id="$(printf '%s' "$custom" | sed -n 's/.*ticket=\([A-Za-z0-9-]*\).*/\1/p')"
		sig="$(printf '%s' "$custom" | sed -n 's/.*sig=\([A-Za-z0-9]*\).*/\1/p')"
		token_sql="$(printf '%s' "$token" | tr -cd 'A-Za-z0-9')"

		if [ -z "$ticket_id" ] || [ -z "$sig" ] || [ -z "$FASKEY" ] || [ -z "$token_sql" ]; then
			exitlevel=1
			logline "DENY	$ts	$mac	$ip	$token	-	bad_custom"
			return 0
		fi

		calc="$(printf '%s' "$ticket_id" | "$OPENSSL" dgst -sha256 -hmac "$FASKEY" 2>/dev/null | awk '{print $NF}')"
		if [ -z "$calc" ] || [ "$calc" != "$sig" ]; then
			exitlevel=1
			logline "DENY	$ts	$mac	$ip	$token	$ticket_id	bad_signature"
			return 0
		fi

		row="$("$SQLITE" -readonly -cmd '.timeout 3000' "$TWINFI_DB" \
			"SELECT t.volume_bytes - COALESCE((SELECT SUM(s.bytes_up+s.bytes_down) FROM sessions s WHERE s.ticket_id=t.id),0), t.status, COALESCE(t.expires_at,0), (SELECT COUNT(*) FROM sessions s WHERE s.ticket_id=t.id AND s.ended_at IS NULL AND s.token <> '$token_sql') FROM tickets t WHERE t.id='$ticket_id';" 2>/dev/null)"

		if [ -z "$row" ]; then
			exitlevel=1
			logline "DENY	$ts	$mac	$ip	$token	$ticket_id	unknown_ticket"
			return 0
		fi

		IFS='|' read -r remaining status expires others <<< "$row"

		if [ "$status" = "revoked" ]; then
			exitlevel=1
			logline "DENY	$ts	$mac	$ip	$token	$ticket_id	revoked"
			return 0
		fi
		if [ "$status" = "expired" ] || { [ "$expires" != "0" ] && [ "$ts" -gt "$expires" ] 2>/dev/null; }; then
			exitlevel=1
			logline "DENY	$ts	$mac	$ip	$token	$ticket_id	expired"
			return 0
		fi
		if [ "${others:-0}" -gt 0 ] 2>/dev/null; then
			exitlevel=1
			logline "DENY	$ts	$mac	$ip	$token	$ticket_id	already_in_use"
			return 0
		fi
		if [ "${remaining:-0}" -le 0 ] 2>/dev/null; then
			exitlevel=1
			logline "DENY	$ts	$mac	$ip	$token	$ticket_id	quota_reached"
			return 0
		fi

		remaining_kb=$(( (remaining + 1023) / 1024 ))
		upload_quota=$remaining_kb
		download_quota=$remaining_kb
		session_length=0
		exitlevel=0

		logline "AUTH	$ts	$mac	$ip	$token	$ticket_id	$ts"
		;;

	*deauth*)
		# $2=mac $3=bytes_in(download) $4=bytes_out(upload) $5=start $6=end $7=token
		logline "DEAUTH	$ts	$method	$2	$3	$4	$5	$6	$7"
		;;
esac

return 0
