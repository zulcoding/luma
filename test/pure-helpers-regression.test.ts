/**
 * Regression coverage for cookie parsing, speaker aliases, and Gemini text turns.
 */
import { describe, expect, test } from "bun:test";
import { parseCookies, SESSION_COOKIE } from "../src/auth.ts";
import { mapSpeaker } from "../src/contract.ts";
import { encodeGeminiTextMessage } from "../src/gemini-upstream.ts";

function requestWithCookie(cookie: string): Request {
  return new Request("https://luma.example", { headers: { Cookie: cookie } });
}

describe("parseCookies", () => {
  test("returns no cookies when the Cookie header is absent", () => {
    expect(parseCookies(new Request("https://luma.example"))).toStrictEqual({});
  });

  test("returns no cookies when the Cookie header is empty", () => {
    expect(parseCookies(requestWithCookie(""))).toStrictEqual({});
  });

  test("parses a single name=value pair", () => {
    expect(parseCookies(requestWithCookie("theme=dark"))).toStrictEqual({
      theme: "dark",
    });
  });

  test("parses multiple semicolon-separated pairs", () => {
    expect(parseCookies(requestWithCookie("theme=dark;lang=id;mode=voice")))
      .toStrictEqual({ theme: "dark", lang: "id", mode: "voice" });
  });

  test("trims whitespace around cookie names and values", () => {
    expect(parseCookies(requestWithCookie("theme \t= dark \t; lang = id")))
      .toStrictEqual({ theme: "dark", lang: "id" });
  });

  test("keeps equals signs after the first one as part of the value", () => {
    expect(parseCookies(requestWithCookie("token=YWJjZA=="))).toStrictEqual({
      token: "YWJjZA==",
    });
  });

  test("keeps the last value for a duplicate name", () => {
    expect(parseCookies(requestWithCookie("theme=light; theme=dark")))
      .toStrictEqual({ theme: "dark" });
  });

  test("skips segments with no equals sign or a bare empty name", () => {
    expect(parseCookies(requestWithCookie("theme=dark;broken;=ignored;lang=id")))
      .toStrictEqual({ theme: "dark", lang: "id" });
  });

  test("skips whitespace-only cookie names", () => {
    expect(parseCookies(requestWithCookie("theme=dark; =ignored; lang=id")))
      .toStrictEqual({ theme: "dark", lang: "id" });
  });

  test("preserves an empty value", () => {
    expect(parseCookies(requestWithCookie("theme="))).toStrictEqual({ theme: "" });
  });

  test("looks up the session cookie by SESSION_COOKIE", () => {
    const req = requestWithCookie(`theme=dark; ${SESSION_COOKIE}=test-session`);
    expect(parseCookies(req)[SESSION_COOKIE]).toBe("test-session");
  });
});

describe("mapSpeaker", () => {
  test("maps user and Anda to Anda", () => {
    expect(mapSpeaker("user")).toBe("Anda");
    expect(mapSpeaker("Anda")).toBe("Anda");
  });

  test("maps model, assistant, and Luma to Luma", () => {
    expect(mapSpeaker("model")).toBe("Luma");
    expect(mapSpeaker("assistant")).toBe("Luma");
    expect(mapSpeaker("Luma")).toBe("Luma");
  });

  test("returns null for an unknown role", () => {
    expect(mapSpeaker("system")).toBeNull();
  });

  test("matches aliases case-sensitively", () => {
    for (const role of ["User", "anda", "Model", "Assistant", "luma"]) {
      expect(mapSpeaker(role)).toBeNull();
    }
  });
});

describe("encodeGeminiTextMessage", () => {
  test("wraps text in one completed user turn with one text part", () => {
    const text = "  Hello, Luma!  ";
    expect(encodeGeminiTextMessage(text)).toStrictEqual({
      clientContent: {
        turns: [{ role: "user", parts: [{ text }] }],
        turnComplete: true,
      },
    });
  });

  test("preserves non-ASCII text verbatim", () => {
    const text = "Selamat pagi, café! こんにちは 👋";
    const message = encodeGeminiTextMessage(text);
    expect(message.clientContent.turns[0]?.parts[0]?.text).toBe(text);
  });

  test("preserves the message through a JSON round-trip", () => {
    const text = 'She said "halo".\nNext line: \\';
    const message = encodeGeminiTextMessage(text);
    const decoded = JSON.parse(JSON.stringify(message));
    expect(decoded).toStrictEqual(message);
    expect(decoded.clientContent.turns[0]?.parts[0]?.text).toBe(text);
  });
});
