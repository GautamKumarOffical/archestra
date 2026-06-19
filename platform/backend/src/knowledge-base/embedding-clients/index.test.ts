import { describe, expect, test } from "@/test";
import {
  AzureEmbeddingError,
  classifyEmbeddingError,
  GeminiEmbeddingError,
  getEmbeddingRetryDelayMs,
  isRetryableEmbeddingError,
  OpenAIEmbeddingError,
} from "./index";

describe("isRetryableEmbeddingError", () => {
  test("returns true for retryable provider status codes", () => {
    expect(
      isRetryableEmbeddingError(new AzureEmbeddingError(429, "rate")),
    ).toBe(true);
    expect(
      isRetryableEmbeddingError(new GeminiEmbeddingError(429, "rate")),
    ).toBe(true);
    expect(
      isRetryableEmbeddingError(new OpenAIEmbeddingError(503, "server")),
    ).toBe(true);
  });

  test("returns false for non-retryable provider status codes", () => {
    expect(isRetryableEmbeddingError(new AzureEmbeddingError(400, "bad"))).toBe(
      false,
    );
    expect(
      isRetryableEmbeddingError(new GeminiEmbeddingError(400, "bad")),
    ).toBe(false);
    expect(
      isRetryableEmbeddingError(new OpenAIEmbeddingError(404, "missing")),
    ).toBe(false);
  });

  test("returns true only for known retryable network error codes", () => {
    const timeout = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    const invalidArg = Object.assign(new Error("invalid"), {
      code: "ERR_INVALID_ARG_TYPE",
    });

    expect(isRetryableEmbeddingError(timeout)).toBe(true);
    expect(isRetryableEmbeddingError(reset)).toBe(true);
    expect(isRetryableEmbeddingError(invalidArg)).toBe(false);
  });
});

describe("getEmbeddingRetryDelayMs", () => {
  test("honors Azure retry-after delays", () => {
    expect(
      getEmbeddingRetryDelayMs(
        new AzureEmbeddingError(429, "rate limited", 60_000),
        1_000,
      ),
    ).toBe(60_000);
  });

  test("falls back when provider error has no retry-after delay", () => {
    expect(
      getEmbeddingRetryDelayMs(new OpenAIEmbeddingError(429, "rate"), 2_000),
    ).toBe(2_000);
  });
});

describe("classifyEmbeddingError", () => {
  test("classifies rate limit errors (429)", () => {
    expect(classifyEmbeddingError(new OpenAIEmbeddingError(429, "rate limited"))).toBe("rate_limit");
    expect(classifyEmbeddingError(new AzureEmbeddingError(429, "too many"))).toBe("rate_limit");
    expect(classifyEmbeddingError(new GeminiEmbeddingError(429, "quota"))).toBe("rate_limit");
  });

  test("classifies auth errors (401, 403)", () => {
    expect(classifyEmbeddingError(new OpenAIEmbeddingError(401, "unauthorized"))).toBe("auth_error");
    expect(classifyEmbeddingError(new OpenAIEmbeddingError(403, "forbidden"))).toBe("auth_error");
    expect(classifyEmbeddingError(new GeminiEmbeddingError(401, "bad key"))).toBe("auth_error");
  });

  test("classifies model not found (404)", () => {
    expect(classifyEmbeddingError(new OpenAIEmbeddingError(404, "model not found"))).toBe("model_not_found");
    expect(classifyEmbeddingError(new AzureEmbeddingError(404, "missing"))).toBe("model_not_found");
  });

  test("classifies server errors (5xx)", () => {
    expect(classifyEmbeddingError(new OpenAIEmbeddingError(500, "internal"))).toBe("server_error");
    expect(classifyEmbeddingError(new OpenAIEmbeddingError(503, "unavailable"))).toBe("server_error");
    expect(classifyEmbeddingError(new AzureEmbeddingError(502, "bad gateway"))).toBe("server_error");
  });

  test("classifies dimensions mismatch from error message", () => {
    expect(classifyEmbeddingError(new Error("dimension 3072 does not match model output"))).toBe("dimensions_mismatch");
    expect(classifyEmbeddingError(new Error("Dimension mismatch: expected 768, got 1536"))).toBe("dimensions_mismatch");
  });

  test("classifies unknown errors as unknown", () => {
    expect(classifyEmbeddingError(new Error("something weird happened"))).toBe("unknown");
    expect(classifyEmbeddingError("random string")).toBe("unknown");
    expect(classifyEmbeddingError(null)).toBe("unknown");
  });
});
