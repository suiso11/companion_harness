import {
  MAX_TRANSCRIBE_AUDIO_BYTES,
  PostSpeechRequestSchema,
  PostTranscribeRequestSchema,
  PostVisionRequestSchema,
} from "@companion/contracts";
import type { Hono } from "hono";
import {
  decodeWavBase64,
  MAX_TRANSCRIBE_BODY_BYTES,
  transcribeVoice,
} from "./asr.js";
import { apiError, parseJsonBodyFor, validationError } from "./http_helpers.js";
import type { AppRouteContext } from "./routes_context.js";
import { synthesizeSpeech } from "./tts.js";
import {
  askVision,
  decodeJpegBase64,
  MAX_VISION_BODY_BYTES,
} from "./vision.js";

export function registerVoiceRoutes(app: Hono, ctx: AppRouteContext): void {
  const { config } = ctx;
  // Voice output for the avatar client (POST /api/speech): one finished
  // answer in, one WAV out. Config-gated (COMPANION_TTS_JSON): unset keeps
  // the exact previous 404. Same JSON-only mutation gate and session cookie
  // as every other route; nothing is persisted and SSE is untouched, so a
  // synthesis failure can only leave the avatar silent, never delay or
  // corrupt the answer.
  app.post("/api/speech", async (c) => {
    const tts = config.tts;
    if (tts === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    const parsedBody = await parseJsonBodyFor(c, PostSpeechRequestSchema);
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const speech = await synthesizeSpeech(
      tts,
      parsedBody.data.parts.map((part) => part.text),
    );
    if (!speech.ok) {
      return apiError(c, 502, "internal_error", "speech synthesis failed");
    }
    c.header("cache-control", "no-store");
    return c.body(speech.wav, 200, { "content-type": "audio/wav" });
  });

  // Voice input (POST /api/transcribe): one captured utterance in, one
  // normalized transcript out. Config-gated (COMPANION_ASR_JSON): unset keeps
  // a fixed 404. The base64 body exists because every mutation is JSON-only;
  // the decoded audio is re-checked (bounds + RIFF/WAVE) before any engine
  // call. An empty transcript is a normal 200: the client keeps listening
  // instead of sending a turn. Nothing is persisted; SSE is untouched.
  app.post("/api/transcribe", async (c) => {
    const asr = config.asr;
    if (asr === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    const parsedBody = await parseJsonBodyFor(
      c,
      PostTranscribeRequestSchema,
      MAX_TRANSCRIBE_BODY_BYTES,
    );
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const wav = decodeWavBase64(
      parsedBody.data.audioBase64,
      MAX_TRANSCRIBE_AUDIO_BYTES,
    );
    if (wav === null) {
      return validationError(c);
    }
    const result = await transcribeVoice(asr, wav);
    if (!result.ok) {
      return apiError(c, 502, "internal_error", "speech recognition failed");
    }
    c.header("cache-control", "no-store");
    return c.json({ text: result.text });
  });

  // Image understanding (POST /api/vision): one JPEG + optional question in,
  // one short description out. Config-gated (COMPANION_VISION_JSON): unset
  // keeps a fixed 404. Nothing is persisted or logged; no idempotency key.
  app.post("/api/vision", async (c) => {
    const vision = config.vision;
    if (vision === null) {
      return apiError(c, 404, "not_found", "resource not found");
    }
    const parsedBody = await parseJsonBodyFor(
      c,
      PostVisionRequestSchema,
      MAX_VISION_BODY_BYTES,
    );
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const jpeg = decodeJpegBase64(parsedBody.data.imageBase64);
    if (jpeg === null) {
      return validationError(c);
    }
    const result = await askVision(vision, jpeg, parsedBody.data.question);
    if (!result.ok) {
      return apiError(c, 502, "internal_error", "vision recognition failed");
    }
    c.header("cache-control", "no-store");
    return c.json({ version: 1, text: result.text });
  });
}
