#!/usr/bin/env bash
#
# Happy-path walkthrough of the API against the seeded demo data.
#
#   ./scripts/demo.sh [base-url]
#
# Defaults to the docker compose service on :3000.
set -uo pipefail

BASE="${1:-http://localhost:3000}"

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
step() { printf '\n\033[1;36m▸ %s\033[0m\n' "$1"; }
note() { printf '  \033[2m%s\033[0m\n' "$1"; }

# Pretty-print JSON when python3 is around, otherwise leave it raw.
pretty() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -m json.tool 2>/dev/null || cat
  else
    cat
  fi
}

call() {
  local method="$1" path="$2" body="${3:-}" extra="${4:-}"
  local args=(-s -w '\n  HTTP %{http_code}\n' -X "$method" "$BASE$path")
  [ -n "$body" ] && args+=(-H 'Content-Type: application/json' -d "$body")
  [ -n "$extra" ] && args+=(-H "$extra")
  curl "${args[@]}"
}

bold "Unified Service Scheduler — demo against $BASE"

step "1. Is the service up?"
curl -s "$BASE/health" | pretty

step "2. What does Northside Motors offer?"
note "Durations live in the catalog, so a client cannot choose its own window."
curl -s "$BASE/dealerships/d_northside/service-types" | pretty

step "3. Who is free for an oil change at 09:00 local (15:00Z)?"
note "Every legal (technician, bay) pair, best-first."
curl -s "$BASE/availability?dealershipId=d_northside&serviceTypeId=st_oil&start=2025-02-03T15:00:00Z" | pretty

step "4. Book it"
BOOKING='{"customerId":"c_maria","vehicleId":"v_maria_civic","dealershipId":"d_northside","serviceTypeId":"st_oil","desiredStart":"2025-02-03T15:00:00Z"}'
RESPONSE=$(curl -s -X POST -H 'Content-Type: application/json' -d "$BOOKING" "$BASE/appointments")
echo "$RESPONSE" | pretty
APPT=$(printf '%s' "$RESPONSE" | sed -n 's/.*"appointmentId":"\([^"]*\)".*/\1/p')

if [ -z "$APPT" ]; then
  printf '\n\033[1;31mBooking failed — is the database seeded? Try: docker compose up\033[0m\n'
  exit 1
fi

step "5. Fetch it back"
note "The persisted record links customer, vehicle, technician and bay."
curl -s "$BASE/appointments/$APPT" | pretty

step "6. Availability again — the chosen pair is gone"
curl -s "$BASE/availability?dealershipId=d_northside&serviceTypeId=st_oil&start=2025-02-03T15:00:00Z" | pretty

step "7. Rejections the API distinguishes"

note "a) Vehicle belongs to a different customer -> 422"
call POST /appointments '{"customerId":"c_maria","vehicleId":"v_john_f150","dealershipId":"d_northside","serviceTypeId":"st_oil","desiredStart":"2025-02-03T16:00:00Z"}'

note "b) 07:00 local, before opening -> 422"
call POST /appointments '{"customerId":"c_maria","vehicleId":"v_maria_civic","dealershipId":"d_northside","serviceTypeId":"st_oil","desiredStart":"2025-02-03T13:00:00Z"}'

note "c) Nobody at Southgate can do a transmission -> 409"
call POST /appointments '{"customerId":"c_maria","vehicleId":"v_maria_civic","dealershipId":"d_southgate","serviceTypeId":"st_transmission_south","desiredStart":"2025-02-03T16:00:00Z"}'

note "d) Unknown customer -> 404"
call POST /appointments '{"customerId":"c_ghost","vehicleId":"v_maria_civic","dealershipId":"d_northside","serviceTypeId":"st_oil","desiredStart":"2025-02-03T16:00:00Z"}'

note "e) Missing fields -> 400 with field-level detail"
call POST /appointments '{"customerId":"c_maria"}'

step "8. Idempotent retry"
note "The same Idempotency-Key returns the original appointment, not a second one."
IDEM='{"customerId":"c_maria","vehicleId":"v_maria_civic","dealershipId":"d_southgate","serviceTypeId":"st_oil_south","desiredStart":"2025-02-03T16:00:00Z"}'
printf '  first attempt:  '
curl -s -o /dev/null -w 'HTTP %{http_code}  Idempotent-Replay: %header{Idempotent-Replay}\n' \
  -X POST -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-key-1' -d "$IDEM" "$BASE/appointments"
printf '  retry:          '
curl -s -o /dev/null -w 'HTTP %{http_code}  Idempotent-Replay: %header{Idempotent-Replay}\n' \
  -X POST -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-key-1' -d "$IDEM" "$BASE/appointments"

step "9. Cancel, which frees the resources"
call DELETE "/appointments/$APPT"

step "10. The freed slot is bookable again"
call POST /appointments "$BOOKING"

printf '\n'
bold "Done. For the concurrency guarantee, run: ./scripts/race.sh"
