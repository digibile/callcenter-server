import test from "node:test";
import assert from "node:assert/strict";
import { createAsteriskAiBootstrap } from "../src/asterisk-bootstrap.ts";

function store(kb: unknown[] = [], policy: unknown = null) {
  return {
    kbList: () => kb,
    settingGet: (key: string) => key === "languagePolicy" ? policy : null,
  } as any;
}
const env = () => ({
  ASTERISK_AI_ENABLED: "1",
  ASTERISK_INBOUND_ROUTE_CONFIRMED: "1",
  ASTERISK_ARI_BASE_URL: "http://127.0.0.1:8088/ari",
  ASTERISK_ARI_USERNAME: "ari",
  ASTERISK_ARI_PASSWORD: "test-secret",
  ASTERISK_HUMAN_CONTEXT: "from-human",
  ASTERISK_HUMAN_EXTENSION: "100",
  AI_API_BASE_URL: "https://ai.example",
  AI_API_KEY: "test-secret",
  AI_STT_MODEL: "persian-stt",
  AI_TTS_MODEL: "persian-tts",
  AI_NLU_MODEL: "persian-nlu",
});

test("bootstrap stays disabled unless both independent enablement gates are set", () => {
  assert.deepEqual(createAsteriskAiBootstrap(store(), { ASTERISK_AI_ENABLED: "1" }), {
    status: "disabled", reason: "inbound route has not been explicitly confirmed",
  });
  assert.equal(createAsteriskAiBootstrap(store(), {}).status, "disabled");
});

test("bootstrap refuses incomplete live-call settings", () => {
  assert.throws(() => createAsteriskAiBootstrap(store(), {
    ASTERISK_AI_ENABLED: "1", ASTERISK_INBOUND_ROUTE_CONFIRMED: "1",
  }), /Missing ASTERISK_ARI_BASE_URL/);
});

test("bootstrap requires approved Persian answers before creating a runtime", () => {
  assert.throws(() => createAsteriskAiBootstrap(store(), env()), /approved Persian knowledge-base answer/);
});

test("bootstrap creates a runtime using only approved KB entries and server env credentials", () => {
  const kb = [
    { id: "draft", intent: "greeting", language: "fa", text: "پاسخ پیش‌نویس", status: "draft" },
    { id: "approved-fa", intent: "greeting", language: "fa", text: "سلام", status: "approved" },
    { id: "approved-en", intent: "greeting", language: "en", text: "Hello", status: "approved" },
  ];
  const result = createAsteriskAiBootstrap(store(kb), env());
  assert.equal(result.status, "ready");
  if (result.status === "ready") assert.equal(result.runtime.activeCalls, 0);
});

test("bootstrap rejects non-Persian policies and missing human fallback", () => {
  const languagePolicy = { default: "en", supported: ["en"], confirmBelow: 0.8 };
  const e = env();
  assert.throws(() => createAsteriskAiBootstrap(store([
    { id: "approved", intent: "greeting", language: "fa", text: "سلام", status: "approved" },
  ], languagePolicy), e), /Persian must be enabled/);
  const missingFallback = { ...env() }; delete (missingFallback as any).ASTERISK_HUMAN_CONTEXT;
  assert.throws(() => createAsteriskAiBootstrap(store([
    { id: "approved", intent: "greeting", language: "fa", text: "سلام", status: "approved" },
  ]), missingFallback), /Missing ASTERISK_HUMAN_CONTEXT/);
});
