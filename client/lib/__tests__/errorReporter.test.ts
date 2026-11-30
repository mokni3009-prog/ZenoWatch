/**
 * Unit tests for the error reporter (client/lib/errorReporter.ts):
 * the scrubber (no user data ever leaves the device), the source
 * shape, the native player-error envelope, and the queue + send path
 * (payload schema, session id, dedupe, retry).
 *
 * The native crash-handler module is mocked (the real one needs
 * expo-modules-core / Android), as are expo-device, expo-application,
 * AsyncStorage and react-native's Platform.
 */

const queuedPayloads: string[] = [];
const mockQueueReportSync = jest.fn((json: string) => {
  queuedPayloads.push(json);
  return true;
});
const mockGetPendingReports = jest.fn(async () => {
  return queuedPayloads.map((content, i) => ({
    id: `report-${i}.json`,
    content,
  }));
});
const mockDeletePendingReport = jest.fn(async (_id: string) => {
  // Simulate the server-accepted delete: drop the first queued item.
  queuedPayloads.shift();
  return true;
});

jest.mock("../../../modules/crash-handler/src", () => ({
  queueReportSync: (...args: unknown[]) => mockQueueReportSync(...args),
  getNativeSessionId: () => "test-session-id",
  getPendingReports: (...args: unknown[]) => mockGetPendingReports(...args),
  deletePendingReport: (...args: unknown[]) => mockDeletePendingReport(...args),
}));

jest.mock("expo-device", () => ({
  brand: "TestBrand",
  modelName: "TestModel",
}));

jest.mock("expo-application", () => ({
  nativeApplicationVersion: "1.0.0",
  nativeBuildVersion: "1",
}));

jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async () => null),
    setItem: jest.fn(async () => undefined),
    removeItem: jest.fn(async () => undefined),
  },
}));

jest.mock("react-native", () => ({
  Platform: { OS: "android", Version: 34 },
}));

const mockFetch = jest.fn(async () => ({ ok: true }));
(global as unknown as { fetch: unknown }).fetch = mockFetch;

import {
  scrubText,
  isCleanText,
  scrubAndVerifyText,
  containsUserData,
  describeSourceShape,
  parsePlayerErrorMessage,
  reportFeatureError,
  reportPlayerError,
  reportCrash,
  flushErrorReports,
  installGlobalErrorCatcher,
  getSessionId,
} from "../errorReporter";

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function queuedPayloadObjects() {
  // Capture from the mock's call log: the auto-flush may already have
  // sent + deleted the queued files by the time we assert.
  return mockQueueReportSync.mock.calls.map(
    (args) => JSON.parse(args[0] as string) as Record<string, any>,
  );
}

function queuedPayloadRaw(): string[] {
  return mockQueueReportSync.mock.calls.map((args) => args[0] as string);
}

beforeEach(() => {
  queuedPayloads.length = 0;
  mockFetch.mockClear();
  mockFetch.mockResolvedValue({ ok: true } as never);
  mockQueueReportSync.mockClear();
  mockDeletePendingReport.mockClear();
  mockGetPendingReports.mockClear();
});

// ── Scrubber ─────────────────────────────────────────────────────────────────

describe("scrubText", () => {
  test("redacts a playlist URL with credentials, host, path and query", () => {
    const out = scrubText(
      "Failed to load http://user:pass123@playlist.example.net:8080/live/user/pass123/123.ts?token=abc",
    );
    expect(out).not.toContain("playlist.example.net");
    expect(out).not.toContain("pass123");
    expect(out).not.toContain("token=abc");
    expect(out).toContain("[redacted]");
    expect(isCleanText(out)).toBe(true);
  });

  test("redacts MAC addresses (colon, dash and flat forms)", () => {
    expect(scrubText("mac AA:BB:CC:DD:EE:FF seen")).toContain("[redacted]");
    expect(scrubText("mac AA-BB-CC-DD-EE-FF seen")).toContain("[redacted]");
    expect(scrubText("mac A1B2C3D4E5F6 seen")).toContain("[redacted]");
    expect(isCleanText(scrubText("mac AA:BB:CC:DD:EE:FF"))).toBe(true);
  });

  test("redacts IPs, e-mails, file paths and .m3u tokens", () => {
    expect(scrubText("host 192.168.1.10 failed")).toContain("[redacted]");
    expect(scrubText("mail user@mail.com here")).toContain("[redacted]");
    expect(scrubText("file /storage/emulated/0/list.m3u")).toContain(
      "[redacted]",
    );
    expect(scrubText("open mylist.m3u8 now")).toContain("[redacted]");
    expect(scrubText("path /live/user/pass/123.ts")).toContain("[redacted]");
  });

  test("redacts credential query params but keeps errorCode readable", () => {
    const out = scrubText("url?user=john&errorCode=1002&token=secret");
    expect(out).not.toContain("john");
    expect(out).not.toContain("secret");
    expect(out).toContain("errorCode=1002");
  });

  test("keeps our own hosts and package prefixes readable", () => {
    expect(
      scrubText("POST zeno-crash-reporter.streammaster.workers.dev/report"),
    ).toContain("zeno-crash-reporter.streammaster.workers.dev");
    expect(scrubText("GET api.github.com/repos/x")).toContain("api.github.com");
    expect(
      scrubText("at com.zenowatch.app.ui.LiveTvActivity.onCreate"),
    ).toContain("com.zenowatch.app.ui.LiveTvActivity");
    expect(scrubText("see example.com docs")).toContain("example.com");
  });

  test("does not shield a user host that merely contains an allowlisted one", () => {
    const out = scrubText("host playlist.example.com/live");
    expect(out).not.toContain("playlist.example.com");
    expect(out).toContain("[redacted]");
  });
});

describe("containsUserData / scrubAndVerifyText", () => {
  test("detects user data and verifies scrubbed output is clean", () => {
    expect(containsUserData("plain technical message")).toBe(false);
    expect(containsUserData("http://host.example.net/x.m3u8")).toBe(true);
    const scrubbed = scrubAndVerifyText("http://host.example.net/x.m3u8");
    expect(scrubbed).not.toBeNull();
    expect(isCleanText(scrubbed as string)).toBe(true);
  });
});

// ── Source shape ─────────────────────────────────────────────────────────────

describe("describeSourceShape", () => {
  test("returns scheme/kind only — never host, path or credentials", () => {
    expect(
      describeSourceShape(
        "https://user:pass@playlist.example.net:8080/live/user/pass/1.m3u8?token=x",
      ),
    ).toBe("https/hls");
    expect(describeSourceShape("rtsp://10.0.0.1:554/stream")).toBe(
      "rtsp/unknown",
    );
    expect(describeSourceShape("file:///sdcard/video.mp4")).toBe("file/mp4");
    expect(describeSourceShape("https://h.example.net/dash/manifest.mpd")).toBe(
      "https/dash",
    );
    expect(describeSourceShape("not a url at all")).toBe("unknown/unknown");
  });
});

// ── Player-error envelope ────────────────────────────────────────────────────

describe("parsePlayerErrorMessage", () => {
  test("parses a v1 envelope and keeps plain messages as-is", () => {
    const envelope = JSON.stringify({
      v: 1,
      display:
        "DRM_ERROR: DRM scheme not supported (ERROR_CODE_DRM_SCHEME_UNSUPPORTED)",
      engine: "exoplayer",
      code: 6000,
      codeName: "ERROR_CODE_DRM_SCHEME_UNSUPPORTED",
      mime: "application/x-mpegURL",
    });
    const parsed = parsePlayerErrorMessage(envelope);
    expect(parsed?.display).toContain("DRM_ERROR");
    expect(parsed?.details.engine).toBe("exoplayer");
    expect(parsed?.details.code).toBe(6000);
    expect(parsePlayerErrorMessage("plain old message")).toBeNull();
    expect(parsePlayerErrorMessage("{not json")).toBeNull();
    expect(parsePlayerErrorMessage('{"v":2,"display":"x"}')).toBeNull();
  });
});

// ── Queue + send ─────────────────────────────────────────────────────────────

describe("reportFeatureError", () => {
  test("queues a worker-schema payload with zenowatch type and session id", async () => {
    reportFeatureError("playlist", "fetch", new Error("network down"), {
      source: "url",
    });
    await tick();
    expect(mockQueueReportSync).toHaveBeenCalledTimes(1);
    const payload = queuedPayloadObjects()[0];
    expect(payload.type).toBe("zenowatch-playlist-fetch");
    expect(payload.message).toMatch(/^\[ZenoWatch\] playlist\/fetch:/);
    expect(payload.context.app).toBe("zeno-watch");
    expect(payload.context.area).toBe("playlist");
    expect(payload.context.action).toBe("fetch");
    expect(payload.context.session_id).toBe("test-session-id");
    expect(typeof payload.context.ts).toBe("number");
    expect(payload.app_version).toBe("1.0.0");
    expect(payload.version_code).toBe(1);
    expect(payload.device_model).toBe("TestModel");
    expect(payload.device_brand).toBe("TestBrand");
    expect(payload.sdk_int).toBe(34);
    expect(payload).not.toHaveProperty("app");
  });

  test("never queues a user URL, even when the error message contains one", async () => {
    reportFeatureError(
      "playlist",
      "fetch",
      new Error(
        "Could not fetch playlist. (http://user:pass@playlist.example.net:8080/live/user/pass/1.ts)",
      ),
      { source: "url" },
    );
    await tick();
    expect(mockQueueReportSync).toHaveBeenCalledTimes(1);
    const raw = queuedPayloadRaw()[0];
    expect(raw).not.toContain("playlist.example.net");
    expect(raw).not.toContain("pass@");
    expect(raw).not.toContain("/live/user/pass");
    expect(isCleanText(raw)).toBe(true);
  });

  test("dedupes the same error reported twice in a row", async () => {
    const err = new Error("dedupe-probe-unique-1");
    reportFeatureError("storage", "save-settings", err);
    reportFeatureError("storage", "save-settings", err);
    await tick();
    expect(mockQueueReportSync).toHaveBeenCalledTimes(1);
  });
});

describe("reportPlayerError", () => {
  test("includes engine, code, mime, position and source shape — no URL", async () => {
    reportPlayerError({
      engine: "exoplayer",
      code: 1002,
      codeName: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED",
      mime: "application/x-mpegURL",
      streamType: "live",
      positionMs: 12345,
      durationMs: 0,
      isPlaying: true,
      sourceShape: describeSourceShape(
        "https://user:pass@playlist.example.net:8080/live/u/p/1.m3u8",
      ),
      consecutiveErrors: 2,
      switches: [{ from: "exoplayer", to: "vlc", reason: "error-fallback" }],
      displayMessage: "Source error",
    });
    await tick();
    const payload = queuedPayloadObjects()[0];
    expect(payload.type).toBe("zenowatch-player-error");
    expect(payload.context.engine).toBe("exoplayer");
    expect(payload.context.code).toBe("1002");
    expect(payload.context.codeName).toBe(
      "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED",
    );
    expect(payload.context.mime).toBe("application/x-mpegURL");
    expect(payload.context.streamType).toBe("live");
    expect(payload.context.positionMs).toBe(12345);
    expect(payload.context.sourceShape).toBe("https/hls");
    expect(payload.context.consecutiveErrors).toBe(2);
    expect(payload.context.lastSwitch).toBe("exoplayer->vlc:error-fallback");
    expect(queuedPayloadRaw()[0]).not.toContain("playlist.example.net");
  });
});

describe("reportCrash", () => {
  test("files a zenowatch-crash report with the crash source", async () => {
    reportCrash({
      message: "Native crash file zenowatch-crash-20261130-120000-1.txt",
      stacktrace:
        "java.lang.OutOfMemoryError\n\tat com.zenowatch.app.MainActivity",
      source: "native",
    });
    await tick();
    const payload = queuedPayloadObjects()[0];
    expect(payload.type).toBe("zenowatch-crash");
    expect(payload.context.source).toBe("native");
    expect(payload.message).toContain("[ZenoWatch] native crash:");
  });
});

describe("flushErrorReports", () => {
  test("POSTs queued reports and deletes them only on success", async () => {
    reportFeatureError("update", "check", new Error("flush-probe-unique-2"));
    await tick(50);
    // The fire-and-forget flush inside reportFeatureError already sent
    // it (fetch ok) and the mocked delete dropped it from the queue.
    expect(mockFetch).toHaveBeenCalled();
    const call = mockFetch.mock.calls[0];
    expect(call[0]).toBe(
      "https://zeno-crash-reporter.streammaster.workers.dev/report",
    );
    expect(call[1].method).toBe("POST");
    const sent = JSON.parse(call[1].body as string) as Record<string, any>;
    expect(sent.type).toBe("zenowatch-update-check");
    expect(mockDeletePendingReport).toHaveBeenCalled();
  });

  test("keeps the report queued when the server is unreachable", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false } as never);
    // Queue directly through the report API, then flush explicitly.
    reportFeatureError("update", "download", new Error("retry-probe-unique-3"));
    // The auto-flush may consume the first fetch mock; force a clean
    // flush with a failing fetch and check nothing was deleted.
    mockDeletePendingReport.mockClear();
    mockFetch.mockResolvedValueOnce({ ok: false } as never);
    await flushErrorReports();
    await tick(50);
    expect(mockDeletePendingReport).not.toHaveBeenCalled();
  });
});

describe("installGlobalErrorCatcher", () => {
  test("routes fatal errors to crash reports and others to feature reports", async () => {
    jest.resetModules();
    const fresh =
      require("../errorReporter") as typeof import("../errorReporter");
    const handlers: Array<(e: unknown, isFatal?: boolean) => void> = [];
    (global as any).ErrorUtils = {
      setGlobalHandler: (h: (e: unknown, isFatal?: boolean) => void) => {
        handlers.push(h);
      },
      getGlobalHandler: () => undefined,
    };
    fresh.installGlobalErrorCatcher();
    expect(handlers.length).toBe(1);
    // Capture from the mock's call log: the auto-flush may already
    // have sent + deleted the queued files by the time we assert.
    const callsBefore = mockQueueReportSync.mock.calls.length;
    handlers[0](new Error("fatal-probe-unique-4"), true);
    handlers[0](new Error("nonfatal-probe-unique-5"), false);
    await tick(50);
    const freshPayloads = mockQueueReportSync.mock.calls
      .slice(callsBefore)
      .map((args) => JSON.parse(args[0] as string) as Record<string, any>);
    const types = freshPayloads.map((p) => p.type);
    expect(types).toContain("zenowatch-crash");
    expect(types).toContain("zenowatch-app-uncaught-js");
    delete (global as any).ErrorUtils;
  });
});

describe("getSessionId", () => {
  test("is stable within one launch", () => {
    expect(getSessionId()).toBe("test-session-id");
    expect(getSessionId()).toBe(getSessionId());
  });
});
