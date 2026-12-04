import { v5 as uuidv5 } from "uuid";
import { toFile } from "telnyx";
import { telnyxClient, telnyxErrorMessage } from "../../telnyx/index.js";
import { createTwenty, getTwenty, listTwenty, updateTwenty } from "../../twenty/client/index.js";
import { createLogger } from "../../logger/index.js";
import type { AgencyCall } from "../../../routes/calls/types.js";

const log = createLogger("recording-transcription");
export const RECORDING_TRANSCRIPTION_MODEL = "deepgram/nova-3";
const TRANSCRIPTION_LANGUAGE = "en-GB";
const reservationId = (recordingId: string) => uuidv5(`recording-transcription:${recordingId}`, uuidv5.URL);
interface Reservation { id: string; state: string; transcript?: string; createdAt?: string }
const reservations = "agencyRecordingTranscriptions";
const maxAudioBytes = 100 * 1024 * 1024;
const nova3Config = JSON.stringify({ diarize: true, multichannel: true, smart_format: true, punctuate: true });

interface Nova3Response {
  segments: Array<{ text?: string; channel?: number; speakers?: number[]; start?: number }>;
}

async function requestNova3(file: File): Promise<Nova3Response> {
  const apiKey = process.env.TELNYX_API_KEY;
  if (!apiKey) throw new Error("TELNYX_API_KEY not configured");
  const form = new FormData();
  form.append("model", RECORDING_TRANSCRIPTION_MODEL);
  form.append("language", TRANSCRIPTION_LANGUAGE);
  form.append("model_config", nova3Config);
  form.append("response_format", "verbose_json");
  form.append("file", file);
  const response = await fetch("https://api.telnyx.com/v2/ai/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Telnyx ${response.status}: ${body.slice(0, 200)}`);
  }
  const payload: unknown = await response.json();
  if (!payload || typeof payload !== "object" || !("segments" in payload) || !Array.isArray(payload.segments)) {
    throw new Error("Telnyx Nova-3 did not return diarized transcript segments.");
  }
  return { segments: payload.segments };
}

export function formatSpeakerTranscript(segments: Array<{
  text?: string;
  channel?: number;
  speakers?: number[];
  start?: number;
}>): string {
  const ordered = segments
    .filter((segment) => typeof segment.text === "string" && segment.text.trim())
    .sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  if (!ordered.length) throw new Error("Telnyx returned no diarized transcript segments.");
  return ordered.map((segment) => {
    const channel = segment.channel;
    const diarizedSpeaker = segment.speakers?.[0];
    const speaker = Number.isInteger(channel) && channel! >= 0
      ? channel! + 1
      : Number.isInteger(diarizedSpeaker) && diarizedSpeaker! >= 0
        ? diarizedSpeaker! + 1
        : null;
    if (speaker === null) throw new Error("Telnyx did not identify the speaker for a transcript segment.");
    return `Speaker ${speaker}: ${segment.text!.trim()}`;
  }).join("\n");
}

async function downloadRecording(url: string, wav: boolean) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Recording download failed: HTTP ${response.status}`);
  if (!response.body) throw new Error("Recording download returned no body.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxAudioBytes) throw new Error("Recording exceeds the 100 MB transcription limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  if (!size) throw new Error("Recording download was empty.");
  return toFile(Buffer.concat(chunks), wav ? "recording.wav" : "recording.mp3", {
    type: wav ? "audio/wav" : "audio/mpeg",
  });
}

const nextAttemptId = (id: string) => uuidv5(`retry:${id}`, uuidv5.URL);

async function findReservation(id: string): Promise<Reservation | undefined> {
  const [row] = await listTwenty<Reservation>(reservations, {
    limit: 1, filter: `id[eq]:"${id}"`,
  });
  return row;
}

async function reservation(recordingId: string): Promise<Reservation | undefined> {
  let latest = await findReservation(reservationId(recordingId));
  while (latest) {
    const next = await findReservation(nextAttemptId(latest.id));
    if (!next) break;
    latest = next;
  }
  return latest;
}

export class TranscriptionConflict extends Error {}

function active(attempt: Reservation): boolean {
  const createdAt = Date.parse(attempt.createdAt ?? "");
  return attempt.state === "SUBMITTED" &&
    (!Number.isFinite(createdAt) || Date.now() - createdAt < 5 * 60_000);
}

export async function recordingTranscriptionState(callId: string) {
  const call = await getTwenty<AgencyCall>("agencyCalls", callId);
  const attempt = call.telnyxRecordingId ? await reservation(call.telnyxRecordingId) : undefined;
  return {
    attemptId: attempt?.id ?? null,
    state: attempt?.state ?? "NONE",
    canRetry: !!call.telnyxRecordingId && !call.aiVoiceRequestId && (!attempt || !active(attempt)),
    canRecover: !call.aiVoiceRequestId && attempt?.state === "COMPLETED" &&
      !!attempt.transcript?.trim() && (call.transcript !== attempt.transcript || call.transcriptionStatus !== "READY"),
  };
}

export async function recoverRecordingTranscription(callId: string): Promise<string> {
  const state = await recordingTranscriptionState(callId);
  if (!state.canRecover) throw new TranscriptionConflict("There is no saved transcription result to recover.");
  const call = await getTwenty<AgencyCall>("agencyCalls", callId);
  const saved = call.telnyxRecordingId ? await reservation(call.telnyxRecordingId) : undefined;
  if (!saved?.transcript || saved.id !== state.attemptId) throw new TranscriptionConflict("The transcription attempt changed. Refresh before recovering.");
  await saveTranscript(callId, saved.transcript);
  return saved.transcript;
}

async function saveTranscript(callId: string, transcript: string) {
  await updateTwenty("agencyCalls", callId, {
    transcript, transcriptionStatus: "READY",
    aiSummary: null, aiSentiment: null, aiScore: null, aiKeyPoints: null,
    aiScores: null, aiConfidence: null, aiModel: null, aiAnalyzedAt: null, summary: null,
  });
}

export async function hasRecordingTranscription(callId: string): Promise<boolean> {
  const call = await getTwenty<AgencyCall>("agencyCalls", callId);
  return !!call.telnyxRecordingId && !!await reservation(call.telnyxRecordingId);
}

/**
 * Automatic delivery reuses the latest attempt. Explicit retries append an
 * immutable attempt with a deterministic ID, deduplicating repeated clicks.
 */
export async function transcribeRecording(callId: string, retry?: { afterAttemptId: string | null }): Promise<string | null> {
  const call = await getTwenty<AgencyCall>("agencyCalls", callId);
  if (call.aiVoiceRequestId) {
    log.info(`AI assistant conversation events own the transcript for call=${callId}; no recording transcription will be requested.`);
    return null;
  }
  if (!call.telnyxRecordingId) throw new Error("The call has no Telnyx recording ID.");
  const tx = telnyxClient();
  let saved = await reservation(call.telnyxRecordingId);
  if (retry && (retry.afterAttemptId !== (saved?.id ?? null) || (saved && active(saved)))) {
    throw new TranscriptionConflict("A transcription attempt is active or has changed. Refresh before retrying. Stalled requests can be retried after five minutes.");
  }
  if (!retry && call.transcript?.trim() && (!saved || saved.transcript === call.transcript || saved.state !== "COMPLETED")) return null;
  if (!saved || retry) {
    const recording = await tx.recordings.retrieve(call.telnyxRecordingId);
    const url = recording.data?.download_urls?.wav || recording.data?.download_urls?.mp3;
    if (!url) throw new Error("Telnyx has no downloadable audio for this recording.");
    // Signed recording URLs may omit Content-Length, which Telnyx rejects for file_url.
    // Download before reserving so transport failures do not consume the one paid attempt.
    const file = await downloadRecording(url, !!recording.data?.download_urls?.wav);
    const id = saved ? nextAttemptId(saved.id) : reservationId(call.telnyxRecordingId);
    try {
      saved = await createTwenty<Reservation>(reservations, {
        id, name: `Recording transcription ${callId}`, state: "SUBMITTED",
        callId, recordingId: call.telnyxRecordingId, model: RECORDING_TRANSCRIPTION_MODEL,
      });
    } catch (err) {
      // Another worker won, or the successful reservation response was lost.
      if (await findReservation(id)) {
        if (retry) throw new TranscriptionConflict("This retry has already been submitted. Refresh to see its status.");
        log.warn(`Transcription reservation already exists for call=${callId}; no second request will be sent.`);
        return null;
      }
      throw err;
    }
    if (saved.id !== id) throw new Error("Twenty did not preserve the transcription reservation ID. No audio request was sent.");
    let receivedText = false;
    try {
      await updateTwenty("agencyCalls", callId, { transcriptionStatus: "PENDING" });
      const result = await requestNova3(file);
      const text = formatSpeakerTranscript(result.segments ?? []);
      if (!text) throw new Error("Telnyx returned an empty transcript.");
      receivedText = true;
      // Cache the result before the call write so a failed CRM write can recover without another paid pass.
      saved = await updateTwenty<Reservation>(reservations, id, { state: "COMPLETED", transcript: text });
    } catch (err) {
      log.error(`Transcription attempt failed or is uncertain for call=${callId}: ${telnyxErrorMessage(err)}`);
      const writes = await Promise.allSettled([
        updateTwenty("agencyCalls", callId, { transcriptionStatus: "FAILED" }),
        // A lost cache-write response may already have saved a recoverable result.
        ...(receivedText ? [] : [updateTwenty(reservations, id, { state: "FAILED" })]),
      ]);
      for (const write of writes) {
        if (write.status === "rejected") log.error(`Could not persist transcription failure for call=${callId}: ${telnyxErrorMessage(write.reason)}`);
      }
      throw new Error("Recording transcription failed or its result is uncertain. Use Retry transcription to explicitly authorize another attempt; additional charges may apply.");
    }
  }
  if (saved.state === "SUBMITTED") {
    log.warn(`Transcription already submitted for call=${callId}; no second request will be sent.`);
    return null;
  }
  if (saved.state === "FAILED") {
    log.warn(`Transcription failed for call=${callId}; an explicit retry is required.`);
    return null;
  }
  if (saved.state !== "COMPLETED" || !saved.transcript?.trim()) {
    throw new Error("The saved transcription result is invalid.");
  }
  await saveTranscript(callId, saved.transcript);
  return saved.transcript;
}
