#!/usr/bin/env bash
#
# The concurrency demonstration.
#
#   ./scripts/race.sh [count] [base-url]
#
# Fires N simultaneous *identical* booking requests at Southgate Auto Care,
# which is seeded with exactly ONE qualified technician and ONE service bay.
# At most one request can legitimately succeed.
#
# Expected: exactly one 201, N-1 rejections with 409, and exactly one confirmed
# row in the database.
#
# To prove the guarantee comes from PostgreSQL rather than from the Redis lock
# layer, restart the service with BOOKING_LOCKS_ENABLED=false and run this
# again — the result is unchanged.
set -uo pipefail

N="${1:-50}"
BASE="${2:-http://localhost:3000}"

BODY='{"customerId":"c_maria","vehicleId":"v_maria_civic","dealershipId":"d_southgate","serviceTypeId":"st_oil_south","desiredStart":"2025-02-03T16:00:00Z"}'

bold() { printf '\033[1m%s\033[0m\n' "$1"; }

if ! curl -sf "$BASE/health" >/dev/null; then
  printf '\033[1;31mCannot reach %s — is the service running? Try: docker compose up\033[0m\n' "$BASE"
  exit 1
fi

OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

bold "Firing $N concurrent identical bookings at $BASE"
echo "  dealership d_southgate has 1 technician (t_dana) and 1 bay (b_south_1)"
echo

# The entire curl must live inside the backgrounded subshell. Backgrounding
# only part of the pipeline serialises the requests, and the test then "passes"
# without ever creating contention — which proves nothing at all.
for i in $(seq 1 "$N"); do
  (
    curl -s -o "$OUT/body.$i" -w '%{http_code}\n' \
      -X POST -H 'Content-Type: application/json' \
      -d "$BODY" "$BASE/appointments" > "$OUT/code.$i"
  ) &
done
wait

bold "HTTP status distribution"
cat "$OUT"/code.* | sort | uniq -c | sort -rn | sed 's/^/  /'

echo
bold "Rejection reasons"
cat "$OUT"/body.* | grep -o '"reason":"[A-Z_]*"' | sort | uniq -c | sort -rn | sed 's/^/  /'

CREATED=$(grep -c '^201$' "$OUT"/code.* 2>/dev/null | awk -F: '{s+=$2} END {print s+0}')
echo
if [ "$CREATED" -eq 1 ]; then
  printf '\033[1;32m  ✓ Exactly one booking was confirmed out of %s.\033[0m\n' "$N"
else
  printf '\033[1;31m  ✗ %s bookings were confirmed — expected exactly 1. DOUBLE BOOKING.\033[0m\n' "$CREATED"
  exit 1
fi

echo
echo "Verify against the database directly:"
echo "  docker compose exec postgres psql -U scheduler -d scheduler \\"
echo "    -c \"SELECT technician_id, bay_id, during FROM appointment WHERE status='CONFIRMED';\""
