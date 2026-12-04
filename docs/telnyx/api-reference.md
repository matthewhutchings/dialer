# Telnyx API surface we depend on (curated 2026-09-19)

Sources: [API reference](https://developers.telnyx.com/internal/pages/api-reference-overview),
[OpenAPI spec](https://raw.githubusercontent.com/team-telnyx/openapi/master/openapi/spec3.json),
[`telnyx-node` SDK](https://github.com/team-telnyx/telnyx-node) (installed version's
`node_modules/telnyx` typings are the ground truth for method names), plus the
parallel-web-search dumps used to assemble this page.

## Call Control — recording

- [`POST /calls/{call_control_id}/actions/record_start`](https://developers.telnyx.com/api-reference/call-commands/recording-start)
  — body `{format: wav|mp3, channels: single|dual, transcription?: bool, ...}`.
  Recording stops on hangup (or stop command). Expected webhooks:
  `call.recording.saved`, `call.recording.transcription.saved`, `call.recording.error`.
- SDK: `client.calls.actions.startRecording(callControlId, {format, channels, transcription})`.
- [Commands/resources overview](https://developers.telnyx.com/docs/voice/programmable-voice/voice-api-commands-and-resources).

## Single-pass recording transcription

- Dialer recordings start with `transcription: false`. On `call.recording.saved`,
  both webhook receivers resolve a fresh recording download URL, download the
  audio on the server, and call
  `client.ai.audio.transcribe({model: "deepgram/nova-3", language: "en-GB",
  file, model_config: {diarize: true, multichannel: true, smart_format: true,
  punctuate: true}, response_format: "verbose_json"}, {maxRetries: 0, timeout: 120000})`.
  This uses `POST /ai/audio/transcriptions`, not recording-start transcription.
  WAV is preferred when available; MP3 is otherwise used. Nova-3 processes both
  channels in one API request and labels segments from the audio channel as
  `Speaker 1` / `Speaker 2`. There are no separate channel passes, automatic
  model fallbacks, email hints, or re-transcription on Analyse.
  Direct multipart upload avoids Telnyx's `file_url content-length not found`
  rejection for signed recording URLs. Dual-channel processing may be billed
  by Telnyx as recording duration times channel count. Downloads have a 60-second timeout and
  a 100 MB limit, work without a Content-Length header, and complete before
  reserving the paid attempt. Empty or failed downloads never submit audio.
- The transcript is saved before AI review and native contact-linked follow-up
  tasks are generated. Analyse/Re-analyse only reads that saved text. Existing
  transcripts are preserved; this change does not automatically replace historical
  transcripts. AI voice calls retain their existing conversation-event transcript
  pipeline and do not request an additional recording transcription.
- A permanent `agencyRecordingTranscription` row uses a deterministic UUID per
  attempt. The first ID is derived from the recording; each authorized retry ID
  is derived from its predecessor. Primary keys arbitrate concurrent deliveries
  and repeated clicks across deployments. Earlier attempts are retained.
  Duplicate events reuse the cached result; legacy transcription events cannot
  overwrite a dialer-owned transcript. Reconciliation uses the same service.
- The guarantee is **at most one paid request per attempt**, not guaranteed
  completion: a timeout, lost reservation response, or interrupted process can
  leave the outcome uncertain. Such attempts are never resubmitted automatically.
  Provider/empty-result failures set the call's transcription status to `FAILED`.
  A cached `COMPLETED` result can repair a failed call write without another pass.
  An interrupted `SUBMITTED` attempt must not be deleted or reset merely because
  it is old. Explicit reruns are available after five minutes; failed attempts
  can be retried immediately. No retries happen automatically.

- Speaker IDs are channel-derived labels, not verified names or roles. On dual
  channel recordings, Telnyx channel 0 maps to Speaker 1 and channel 1 to
  Speaker 2. Mono or non-diarized responses are rejected instead of being
  presented as speaker-labelled text.

### Reruns and recovery

- On the call review's Recording tab, **Retry transcription** or **Re-transcribe**
  asks for confirmation of possible additional charges. A successful rerun
  replaces the transcript and refreshes the AI review/tasks. A failed rerun
  retains the prior text. Old review fields are cleared when new text is saved,
  so a failed AI review cannot show scores from a different transcript.
  Existing Twenty tasks are retained; re-analysis uses the normal task-sync
  rules and can create new tasks if the agreed actions differ.
- `GET /api/calls/:id/transcription` returns the latest attempt ID and retry/
  recovery availability. Authenticated `POST /api/calls/:id/transcription`
  requires `{afterAttemptId, confirmAdditionalCharge: true}`. An outdated ID
  or a live attempt returns 409. This prevents a repeated POST from silently
  initiating another paid attempt.
- If a result was cached but the call write failed, **Recover saved transcript**
  restores it without an audio request or another transcription charge.
  `POST /api/calls/:id/transcription/recover` only restores cached results;
  it cannot submit audio. Recovery may run AI review/task generation again.

### Deployment

1. Apply the additive Twenty schema with `bun run twenty:schema` (or authenticated
   `POST /api/setup/twenty`) before enabling the new webhook code. Verify it with
   `bun run twenty:schema:check`. This creates `agencyRecordingTranscriptions`
   and its `callId`, `recordingId`, `model`, `state`, and `transcript` fields.
2. Set `TELNYX_API_KEY` on the webhook deployment as well as the backend, plus
   `TWENTY_BASE_URL`, `TWENTY_API_KEY`, and `TELNYX_WEBHOOK_TOKEN`. Its Telnyx
   account must have access to the selected audio model. Keep the existing
   OpenAI-compatible analysis key configured for review/tasks.
3. Use a webhook runtime/proxy budget that covers the 60-second download, 120-second audio request
   plus CRM writes and AI analysis. The legacy Vercel function requests 300 seconds;
   verify that the deployment plan supports it. Delivery retries do not repeat
   the audio request.

## Call recordings

- [`GET /recordings`](https://developers.telnyx.com/api-reference/call-recordings/list-all-call-recordings)
  filters: `call_control_id`, `call_leg_id`, `call_session_id`, `from`, `to`,
  `connection_id`, `conference_id`, `sip_call_id`, time ranges. SDK:
  `client.recordings.list({filter: {from, to}})`.
- [`GET /recordings/{recording_id}`](https://developers.telnyx.com/api-reference/call-recordings/retrieve-a-call-recording)
  → `data.download_urls.{mp3,wav}`, `duration_millis`, `from`/`to`,
  `connection_id`, `initiated_by` (e.g. `StartCallRecordingAPI`, `Trunking`).
  SDK: `client.recordings.retrieve(id)`.
- Download URLs expire (~10 min); re-resolve per playback.
- TeXML-side equivalents (not used by us, listed so nobody confuses them):
  [`<Record>`](https://developers.telnyx.com/docs/voice/programmable-voice/texml-verbs/record)
  / [`<Recording>`](https://developers.telnyx.com/docs/voice/programmable-voice/texml-verbs/recording)
  verbs, `POST .../Recordings.json` ([request recording](https://developers.telnyx.com/api-reference/texml-rest-commands/request-recording-for-a-call)),
  [`GET .../Recordings.json`](https://developers.telnyx.com/api-reference/texml-rest-commands/fetch-recordings-for-a-call).

## Debugging / detail records

- [`GET /v2/call_events`](https://developers.telnyx.com/api-reference/debugging/list-call-events)
  (`filter[from|to|...]`, last 24h default) — server-side SIP trace when the
  browser log isn't enough.
- [`GET /v2/detail_records`](https://developers.telnyx.com/api-reference/detail-records/search-detail-records)
  (`filter[record_type]=...`: `sip-trunking`, `recording`, `call-control`, …).
- [WebRTC CDR guide](https://developers.telnyx.com/development/webrtc/troubleshooting/detail-records).

## Messaging

- `POST /v2/messages` `{from, to, text}`; `GET /v2/messaging_profiles`;
  `POST /v2/messaging_profiles` needs `name` + `whitelisted_destinations`;
  number assignment: `PATCH /v2/phone_numbers/{id}/messaging`
  `{messaging_profile_id}` (or `PATCH /v2/messaging_phone_numbers/{e164}`).
- Since 2024-03-01 profile create/edit requires whitelisted countries;
  non-US destinations need an alphanumeric sender ID; US A2P needs 10DLC.

## Numbers & SIP connections

- `GET /v2/phone_numbers`, `PATCH /v2/phone_numbers/{id}`
  (`connection_id`, `messaging_profile_id` via `/messaging` sub-path).
- Credential connections: `POST/PATCH /v2/credential_connections`
  (`connection_name`, `user_name`, `password`, `outbound: {outbound_voice_profile_id}`,
  `conversation_persistence`, `rtcp_settings`, `webhook_event_url`).
  There is **no** auto-record toggle on connections — recordings come from
  Call Control / TeXML actions above.

## SIP.js (browser side, not Telnyx)

- Outgoing response callbacks go on `requestDelegate` passed to `invite()`
  ([session-description-handler docs](https://github.com/onsip/SIP.js/blob/main/docs/session-description-handler.md));
  plain `session.delegate` assignment does not fire `onAccept`/`onReject` on the Inviter.
- [API framework overview](https://github.com/onsip/SIP.js/blob/main/docs/api.md),
  [`Inviter.invite()`](https://github.com/onsip/SIP.js/blob/main/docs/api/sip.js.inviter.invite.md),
  [attach-media guide](https://sipjs.com/guides/attach-media) (read receivers on
  Established; `track` event is backup), [failure causes](https://sipjs.com/api/0.6.0/causes).
- WS close 1006 carries no reason by design — decide from `onclose`, not `onerror`
  ([websocket.org](https://www.websocket.org/guides/error-handling)).
