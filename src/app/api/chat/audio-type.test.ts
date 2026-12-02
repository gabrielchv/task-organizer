import { describe, expect, it } from "vitest";
import { normalizeAudioType, RequestError } from "./route";
import { ALLOWED_AUDIO_TYPES } from "./protocol";

/**
 * Audio content types, as the browsers actually spell them.
 *
 * `MediaRecorder` reports `audio/webm;codecs=opus` on Chrome and `audio/mp4` on
 * Safari; some builds say `audio/x-m4a`. Gemini accepts a narrow set, so the
 * mapping between the two is a correctness boundary: a typo turns every voice
 * note into a 415 that looks like the user's fault.
 */
describe("normalizeAudioType", () => {
  it("strips codec parameters", () => {
    expect(normalizeAudioType("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeAudioType("audio/ogg; codecs=vorbis")).toBe("audio/ogg");
  });

  it("maps the alternative spellings onto the canonical type", () => {
    expect(normalizeAudioType("audio/x-m4a")).toBe("audio/mp4");
    expect(normalizeAudioType("audio/m4a")).toBe("audio/mp4");
    expect(normalizeAudioType("audio/mp3")).toBe("audio/mpeg");
  });

  it("is case- and whitespace-insensitive", () => {
    expect(normalizeAudioType("  AUDIO/WEBM  ")).toBe("audio/webm");
  });

  it("accepts every type the client is allowed to send", () => {
    for (const type of ALLOWED_AUDIO_TYPES) {
      expect(() => normalizeAudioType(type), type).not.toThrow();
    }
  });

  it("refuses anything else with 415 rather than forwarding it", () => {
    for (const type of ["video/mp4", "application/octet-stream", "", "audio/flac"]) {
      let thrown: unknown;
      try {
        normalizeAudioType(type);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, type).toBeInstanceOf(RequestError);
      expect((thrown as RequestError).status).toBe(415);
      expect((thrown as RequestError).code).toBe("unsupported_media");
    }
  });
});
