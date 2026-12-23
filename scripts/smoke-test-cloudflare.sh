#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:8790}"
ADMIN_TOKEN="$(jq -r '.token' /tmp/tlmail-login.json)"
test -n "$ADMIN_TOKEN" && test "$ADMIN_TOKEN" != "null"

api() {
  curl --fail --silent --show-error --max-time 30 "$@"
}

# Verify that an administrator can create and remove another admin account.
api "$BASE_URL/api/admins" -H "Authorization: Bearer $ADMIN_TOKEN" > /tmp/tlmail-admins-before.json
test "$(jq '.admins | length' /tmp/tlmail-admins-before.json)" = "1"
new_admin_json="$(api -X POST "$BASE_URL/api/admins" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"displayName":"CI Secondary Admin","email":"ci-admin@example.test","password":"ci-admin-password-123"}')"
new_admin_id="$(printf '%s' "$new_admin_json" | jq -r '.admin.id')"
test -n "$new_admin_id" && test "$new_admin_id" != "null"
api "$BASE_URL/api/admins" -H "Authorization: Bearer $ADMIN_TOKEN" > /tmp/tlmail-admins-two.json
test "$(jq '.admins | length' /tmp/tlmail-admins-two.json)" = "2"
api -X DELETE "$BASE_URL/api/admins/$new_admin_id" -H "Authorization: Bearer $ADMIN_TOKEN" > /dev/null
api "$BASE_URL/api/admins" -H "Authorization: Bearer $ADMIN_TOKEN" > /tmp/tlmail-admins-after.json
test "$(jq '.admins | length' /tmp/tlmail-admins-after.json)" = "1"

company_json="$(api -X POST "$BASE_URL/api/companies" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"name":"TLMT CI Test Company","origin":"real"}')"
company_id="$(printf '%s' "$company_json" | jq -r '.company.id')"
test -n "$company_id" && test "$company_id" != "null"

mailbox_json="$(api -X POST "$BASE_URL/api/mailboxes" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "{\"companyId\":\"$company_id\",\"email\":\"ci-mailbox@example.test\"}")"
mailbox_id="$(printf '%s' "$mailbox_json" | jq -r '.mailbox.id')"
test -n "$mailbox_id" && test "$mailbox_id" != "null"

agent_json="$(api -X POST "$BASE_URL/api/agent/register" \
  -H 'X-Enrollment-Key: ci-agent-enrollment-key' \
  -H 'Content-Type: application/json' \
  --data '{"installationId":"ci-tlmt-installation","hostname":"CI-WINDOWS","displayName":"CI TLMT Agent","agentVersion":"ci"}')"
agent_token="$(printf '%s' "$agent_json" | jq -r '.token')"
installation_id="$(printf '%s' "$agent_json" | jq -r '.installationId')"
test -n "$agent_token" && test "$agent_token" != "null"

cat > /tmp/tlmail-discovery.json <<'JSON'
{"mailboxes":[{"email":"ci-mailbox@example.test","folders":[{"fullPath":"Boîte de réception","currentMessageCount":1},{"fullPath":"Boîte de réception/1 - À traiter","currentMessageCount":0}]}]}
JSON

api -X POST "$BASE_URL/api/agent/discovery" \
  -H "Authorization: Bearer $agent_token" \
  -H "X-Installation-Id: $installation_id" \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/tlmail-discovery.json > /tmp/tlmail-discovery-result.json

api "$BASE_URL/api/folders?origin=real" \
  -H "Authorization: Bearer $ADMIN_TOKEN" > /tmp/tlmail-folders.json
inbox_id="$(jq -r '.folders[] | select(.mailboxEmail == "ci-mailbox@example.test" and .fullPath == "Boîte de réception") | .id' /tmp/tlmail-folders.json | head -n1)"
target_id="$(jq -r '.folders[] | select(.mailboxEmail == "ci-mailbox@example.test" and .fullPath == "Boîte de réception/1 - À traiter") | .id' /tmp/tlmail-folders.json | head -n1)"
test -n "$inbox_id" && test "$inbox_id" != "null"
test -n "$target_id" && test "$target_id" != "null"

api -X PATCH "$BASE_URL/api/folders/$inbox_id" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' --data '{"isMonitored":true}' > /dev/null
api -X PATCH "$BASE_URL/api/folders/$target_id" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' --data '{"isMonitored":true}' > /dev/null

cat > /tmp/tlmail-sync-first.json <<'JSON'
{"idempotencyKey":"ci-sync-001","mailboxEmail":"ci-mailbox@example.test","syncedAt":"2026-12-22T16:00:00.000Z","folders":[{"fullPath":"Boîte de réception","messageCount":1},{"fullPath":"Boîte de réception/1 - À traiter","messageCount":0}],"newMessages":[{"internetMessageId":"<ci-message-001@example.test>","entryId":"ci-entry-001","folderPath":"Boîte de réception","receivedAt":"2026-12-22T15:59:00.000Z"}]}
JSON

api -X POST "$BASE_URL/api/agent/sync" \
  -H "Authorization: Bearer $agent_token" \
  -H "X-Installation-Id: $installation_id" \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/tlmail-sync-first.json > /tmp/tlmail-sync-first-result.json
test "$(jq -r '.newMessagesCount' /tmp/tlmail-sync-first-result.json)" = "1"

api -X POST "$BASE_URL/api/agent/sync" \
  -H "Authorization: Bearer $agent_token" \
  -H "X-Installation-Id: $installation_id" \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/tlmail-sync-first.json > /tmp/tlmail-sync-duplicate.json
test "$(jq -r '.duplicate' /tmp/tlmail-sync-duplicate.json)" = "true"

cat > /tmp/tlmail-sync-move.json <<'JSON'
{"idempotencyKey":"ci-sync-002","mailboxEmail":"ci-mailbox@example.test","syncedAt":"2026-12-22T16:02:00.000Z","movedMessages":[{"internetMessageId":"<ci-message-001@example.test>","entryId":"ci-entry-001","fromFolderPath":"Boîte de réception","toFolderPath":"Boîte de réception/1 - À traiter","movedAt":"2026-12-22T16:01:00.000Z","receivedAt":"2026-12-22T15:59:00.000Z"}]}
JSON

api -X POST "$BASE_URL/api/agent/sync" \
  -H "Authorization: Bearer $agent_token" \
  -H "X-Installation-Id: $installation_id" \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/tlmail-sync-move.json > /tmp/tlmail-sync-move-result.json
test "$(jq -r '.movedMessagesCount' /tmp/tlmail-sync-move-result.json)" = "1"

sed 's/ci-sync-002/ci-sync-003/' /tmp/tlmail-sync-move.json > /tmp/tlmail-sync-move-retry.json
api -X POST "$BASE_URL/api/agent/sync" \
  -H "Authorization: Bearer $agent_token" \
  -H "X-Installation-Id: $installation_id" \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/tlmail-sync-move-retry.json > /tmp/tlmail-sync-move-retry-result.json
test "$(jq -r '.movedMessagesCount' /tmp/tlmail-sync-move-retry-result.json)" = "0"

api "$BASE_URL/api/events?origin=real&mailboxId=$mailbox_id" \
  -H "Authorization: Bearer $ADMIN_TOKEN" > /tmp/tlmail-events.json
test "$(jq '[.events[] | select(.eventType == "new_message")] | length' /tmp/tlmail-events.json)" = "1"
test "$(jq '[.events[] | select(.eventType == "message_moved")] | length' /tmp/tlmail-events.json)" = "1"

printf '%s\n' 'D1 smoke test passed: admin login and management, mailbox discovery, new message, idempotent retries, and folder movement.'
