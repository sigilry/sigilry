import { jest, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { WalletEvent } from "../src/messages/events.js";
import { RpcErrorCode } from "../src/rpc/errors.js";
import {
  createCantonClient,
  createCantonServer,
  createStubHandlers,
  RpcClientError,
} from "../src/rpc/index.js";
import { DEFAULT_TRANSPORT_OPTIONS } from "../src/transport/types.js";
import { WindowTransport } from "../src/transport/window.js";

type MessageListener = (event: MessageEvent) => void;
type Notification1814Fixture = {
  type: WalletEvent.SPLICE_WALLET_REQUEST;
  request: {
    jsonrpc: "2.0";
    method: string;
    params: unknown;
  };
  target: string;
};

const notification1814 = JSON.parse(
  readFileSync(new URL("./fixtures/notification-1814.json", import.meta.url), "utf8"),
) as Notification1814Fixture;

class FakeWindow {
  messages: Array<{ message: unknown; targetOrigin?: string }> = [];
  private listeners = new Map<string, Set<MessageListener>>();

  addEventListener(type: string, listener: MessageListener): void {
    const set = this.listeners.get(type) ?? new Set<MessageListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: MessageListener): void {
    const set = this.listeners.get(type);
    if (!set) {
      return;
    }
    set.delete(listener);
    if (set.size === 0) {
      this.listeners.delete(type);
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  postMessage(message: unknown, targetOrigin?: string): void {
    this.messages.push({ message, targetOrigin });
  }

  emitMessage(data: unknown, origin = "https://example.com"): void {
    const listeners = this.listeners.get("message");
    if (!listeners) {
      return;
    }
    const event = { data, source: this, origin } as unknown as MessageEvent;
    for (const listener of listeners) {
      listener(event);
    }
  }
}

describe("WindowTransport", () => {
  test("submit resolves with result on matching response", async () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window, {
      timeout: 100,
      targetOrigin: "https://example.com",
      target: "browser:canton",
    });

    const resultPromise = transport.submit({ method: "status" });

    expect(win.messages).toHaveLength(1);
    const message = win.messages[0];
    expect(message.targetOrigin).toBe("https://example.com");
    expect(message.message).toMatchObject({ target: "browser:canton" });

    const request = message.message as { request: { id: string | number | null } };
    const requestId = request.request.id;

    // Wrong id is ignored
    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_RESPONSE,
      response: { jsonrpc: "2.0", id: "wrong-id", result: { ok: false } },
    });

    // Correct response resolves the promise
    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_RESPONSE,
      response: { jsonrpc: "2.0", id: requestId, result: { ok: true } },
    });

    const result = await resultPromise;
    expect(result).toEqual({ result: { ok: true } });
  });

  test("submit resolves with error response", async () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window, { timeout: 100 });

    const resultPromise = transport.submit({ method: "status" });
    const request = win.messages[0].message as { request: { id: string | number | null } };

    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_RESPONSE,
      response: {
        jsonrpc: "2.0",
        id: request.request.id,
        error: { code: RpcErrorCode.INTERNAL_ERROR, message: "boom" },
      },
    });

    const result = await resultPromise;
    expect(result).toEqual({
      error: { code: RpcErrorCode.INTERNAL_ERROR, message: "boom" },
    });
  });

  test("submit resolves with timeout error when no response arrives", async () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window, { timeout: 5 });

    const result = await transport.submit({ method: "status" });

    expect(result).toMatchObject({
      error: {
        code: RpcErrorCode.LIMIT_EXCEEDED,
        message: expect.stringContaining("timed out"),
      },
    });
  });

  test("submitResponse posts JSON-RPC response message", () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window, {
      targetOrigin: "https://example.com",
    });

    transport.submitResponse("1", { result: { ok: true } });

    expect(win.messages).toHaveLength(1);
    expect(win.messages[0]).toEqual({
      message: {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: {
          jsonrpc: "2.0",
          id: "1",
          result: { ok: true },
        },
      },
      targetOrigin: "https://example.com",
    });
  });

  test("onNotification delivers id-less request frames without submit in flight", () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window);
    const notifications: Array<{ method: string; params: unknown; target?: string }> = [];

    transport.onNotification((method, params, meta) => {
      notifications.push({ method, params, target: meta.target });
    });

    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_REQUEST,
      request: {
        jsonrpc: "2.0",
        method: "txChanged",
        params: { updateId: "update-1" },
      },
      target: "browser:canton",
    });

    expect(notifications).toEqual([
      {
        method: "txChanged",
        params: { updateId: "update-1" },
        target: "browser:canton",
      },
    ]);
  });

  test("onNotification ignores id-carrying request frames", () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window);
    const notifications: string[] = [];

    transport.onNotification((method) => {
      notifications.push(method);
    });

    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_REQUEST,
      request: {
        jsonrpc: "2.0",
        id: "request-1",
        method: "status",
      },
    });

    expect(notifications).toEqual([]);
  });

  test("onNotification filters target mismatches and delivers matching or absent targets", () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window, {
      target: "browser:canton",
    });
    const notifications: Array<{ method: string; target?: string }> = [];

    transport.onNotification((method, _params, meta) => {
      notifications.push({ method, target: meta.target });
    });

    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_REQUEST,
      request: {
        jsonrpc: "2.0",
        method: "txChanged",
      },
      target: "other-wallet",
    });
    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_REQUEST,
      request: {
        jsonrpc: "2.0",
        method: "accountsChanged",
      },
      target: "browser:canton",
    });
    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_REQUEST,
      request: {
        jsonrpc: "2.0",
        method: "statusChanged",
      },
    });

    expect(notifications).toEqual([
      { method: "accountsChanged", target: "browser:canton" },
      { method: "statusChanged", target: undefined },
    ]);
  });

  test("onNotification lazily installs and removes the shared message listener", () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window);

    expect(win.listenerCount("message")).toBe(0);

    const unsubscribeFirst = transport.onNotification(() => {});
    expect(win.listenerCount("message")).toBe(1);

    const unsubscribeSecond = transport.onNotification(() => {});
    expect(win.listenerCount("message")).toBe(1);

    unsubscribeFirst();
    expect(win.listenerCount("message")).toBe(1);

    unsubscribeSecond();
    expect(win.listenerCount("message")).toBe(0);
  });

  test("notify posts a #1814-compatible id-less request frame", () => {
    const win = new FakeWindow();
    const transport = new WindowTransport(win as unknown as Window, {
      targetOrigin: "https://example.com",
    });

    transport.notify("txChanged", notification1814.request.params, "browser:canton");

    expect(win.messages).toHaveLength(1);
    expect(win.messages[0]).toEqual({
      message: notification1814,
      targetOrigin: "https://example.com",
    });
    expect("id" in (win.messages[0].message as typeof notification1814).request).toBe(false);
  });
});

class ScopedFakeWindow {
  readonly messages: Array<{ message: unknown; targetOrigin?: string }> = [];
  private readonly listeners = new Map<string, Set<MessageListener>>();

  addEventListener(type: string, listener: MessageListener): void {
    const set = this.listeners.get(type) ?? new Set<MessageListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: MessageListener): void {
    const set = this.listeners.get(type);
    if (!set) {
      return;
    }
    set.delete(listener);
    if (set.size === 0) {
      this.listeners.delete(type);
    }
  }

  postMessage(message: unknown, targetOrigin?: string): void {
    this.messages.push({ message, targetOrigin });
  }

  dispatchMessage(data: unknown, init: { source: unknown; origin: string }): void {
    const listeners = this.listeners.get("message");
    if (!listeners) {
      return;
    }
    const event = {
      data,
      source: init.source,
      origin: init.origin,
    } as MessageEvent;
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  }
}

async function isStillPending(promise: Promise<unknown>, waitMs = 15): Promise<boolean> {
  const result = await Promise.race([
    promise.then(
      () => "settled",
      () => "settled",
    ),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), waitMs)),
  ]);
  return result === "pending";
}

describe("WindowTransport frame and origin isolation", () => {
  const PAGE_ORIGIN = "https://dapp.example";
  const FOREIGN_ORIGIN = "https://ad.evil.example";

  test("ignores RPC replies from foreign or detached frames while keeping the request pending, then settles on the genuine reply", async () => {
    const win = new ScopedFakeWindow();
    const foreignFrame = new ScopedFakeWindow();
    const transport = new WindowTransport(win as unknown as Window, {
      timeout: 200,
      target: "runtime-a",
    });

    const pending = transport.submit({ method: "prepareExecuteAndWait" });
    const request = win.messages[0].message as { request: { id: string } };
    const requestId = request.request.id;

    // Cross-origin iframe posts a forged rejection for the pending id.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: {
          jsonrpc: "2.0",
          id: requestId,
          error: { code: 4001, message: "Spoofed rejection" },
        },
      },
      { source: foreignFrame, origin: FOREIGN_ORIGIN },
    );

    // Detached/sandboxed frame (source: null) posts a forged rejection.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: {
          jsonrpc: "2.0",
          id: requestId,
          error: { code: 4001, message: "Detached frame rejection" },
        },
      },
      { source: null, origin: "null" },
    );

    expect(await isStillPending(pending)).toBe(true);

    // Genuine content-script reply from the same window settles the request.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: {
          jsonrpc: "2.0",
          id: requestId,
          result: { tx: { status: "executed" } },
        },
      },
      { source: win, origin: PAGE_ORIGIN },
    );

    expect(await pending).toEqual({ result: { tx: { status: "executed" } } });
  });

  test("ignores notifications from foreign or detached frames and delivers genuine same-window notifications", () => {
    const win = new ScopedFakeWindow();
    const foreignFrame = new ScopedFakeWindow();
    const transport = new WindowTransport(win as unknown as Window, {
      target: "runtime-a",
    });
    const received: Array<{ method: string; params: unknown; target?: string }> = [];

    transport.onNotification((method, params, meta) => {
      received.push({ method, params, target: meta.target });
    });

    // Foreign frame omits target (previously bypassed target filter).
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_REQUEST,
        request: { jsonrpc: "2.0", method: "accountsChanged", params: [] },
      },
      { source: foreignFrame, origin: FOREIGN_ORIGIN },
    );

    // Foreign frame matches target.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_REQUEST,
        request: {
          jsonrpc: "2.0",
          method: "txChanged",
          params: { status: "failed", commandId: "spoof" },
        },
        target: "runtime-a",
      },
      { source: foreignFrame, origin: FOREIGN_ORIGIN },
    );

    // Detached frame (source: null).
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_REQUEST,
        request: { jsonrpc: "2.0", method: "statusChanged", params: {} },
        target: "runtime-a",
      },
      { source: null, origin: "null" },
    );

    // Detached frame on connected channel.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_REQUEST,
        request: { jsonrpc: "2.0", method: "connected", params: {} },
        target: "runtime-a",
      },
      { source: foreignFrame, origin: FOREIGN_ORIGIN },
    );

    expect(received).toEqual([]);

    // Genuine same-window notification delivers normally (including opaque 'null' origin such as file://).
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_REQUEST,
        request: { jsonrpc: "2.0", method: "accountsChanged", params: [] },
        target: "runtime-a",
      },
      { source: win, origin: "null" },
    );

    expect(received).toEqual([{ method: "accountsChanged", params: [], target: "runtime-a" }]);
  });

  test("enforces explicit non-wildcard targetOrigin on inbound replies and notifications", async () => {
    const win = new ScopedFakeWindow();
    const transport = new WindowTransport(win as unknown as Window, {
      timeout: 100,
      targetOrigin: "https://expected.example",
    });
    const received: string[] = [];
    transport.onNotification((method) => {
      received.push(method);
    });

    const pending = transport.submit({ method: "status" });
    const requestId = (win.messages[0].message as { request: { id: string } }).request.id;

    // Even when event.source is win, an explicit non-wildcard targetOrigin must match event.origin.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: { jsonrpc: "2.0", id: requestId, result: { ok: false } },
      },
      { source: win, origin: PAGE_ORIGIN },
    );
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_REQUEST,
        request: { jsonrpc: "2.0", method: "accountsChanged", params: [] },
      },
      { source: win, origin: PAGE_ORIGIN },
    );

    expect(received).toEqual([]);
    expect(await isStillPending(pending)).toBe(true);

    // Matching origin settles and delivers.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: { jsonrpc: "2.0", id: requestId, result: { ok: true } },
      },
      { source: win, origin: "https://expected.example" },
    );
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_REQUEST,
        request: { jsonrpc: "2.0", method: "accountsChanged", params: [] },
      },
      { source: win, origin: "https://expected.example" },
    );

    expect(await pending).toEqual({ result: { ok: true } });
    expect(received).toEqual(["accountsChanged"]);
  });

  test("replaying a settled reply does nothing and does not affect later requests", async () => {
    const win = new ScopedFakeWindow();
    const foreignFrame = new ScopedFakeWindow();
    const transport = new WindowTransport(win as unknown as Window, { timeout: 200 });

    const first = transport.submit({ method: "status" });
    const firstId = (win.messages[0].message as { request: { id: string } }).request.id;
    const firstReply = {
      type: WalletEvent.SPLICE_WALLET_RESPONSE,
      response: { jsonrpc: "2.0", id: firstId, result: { seq: 1 } },
    };

    win.dispatchMessage(firstReply, { source: win, origin: PAGE_ORIGIN });
    expect(await first).toEqual({ result: { seq: 1 } });

    const second = transport.submit({ method: "status" });
    const secondId = (win.messages[1].message as { request: { id: string } }).request.id;
    expect(secondId).not.toBe(firstId);

    // Replaying the first reply from either a foreign frame or the same window has no effect.
    win.dispatchMessage(firstReply, { source: foreignFrame, origin: FOREIGN_ORIGIN });
    win.dispatchMessage(firstReply, { source: win, origin: PAGE_ORIGIN });
    expect(await isStillPending(second)).toBe(true);

    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: { jsonrpc: "2.0", id: secondId, result: { seq: 2 } },
      },
      { source: win, origin: PAGE_ORIGIN },
    );
    expect(await second).toEqual({ result: { seq: 2 } });
  });

  test("defaults outbound targetOrigin to same-origin '/' when omitted", async () => {
    expect(DEFAULT_TRANSPORT_OPTIONS.targetOrigin).toBe("/");

    const win = new ScopedFakeWindow();
    const transport = new WindowTransport(win as unknown as Window, { timeout: 50 });
    const pending = transport.submit({ method: "status" });
    expect(win.messages[0].targetOrigin).toBe("/");
    transport.notify("accountsChanged", [], "runtime-a");
    expect(win.messages[1].targetOrigin).toBe("/");
    transport.submitResponse("1", { result: true });
    expect(win.messages[2].targetOrigin).toBe("/");

    const id = (win.messages[0].message as { request: { id: string } }).request.id;
    win.dispatchMessage(
      { type: WalletEvent.SPLICE_WALLET_RESPONSE, response: { jsonrpc: "2.0", id, result: 1 } },
      { source: win, origin: PAGE_ORIGIN },
    );
    await pending;
  });

  test("normalizes concrete URL targetOrigin values (trailing slash / path) for inbound origin checks", async () => {
    const win = new ScopedFakeWindow();
    const transport = new WindowTransport(win as unknown as Window, {
      timeout: 100,
      targetOrigin: "https://expected.example/app?tab=1",
    });
    const received: string[] = [];
    transport.onNotification((method) => {
      received.push(method);
    });

    const pending = transport.submit({ method: "status" });
    const requestId = (win.messages[0].message as { request: { id: string } }).request.id;

    // Different origin is still rejected.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: { jsonrpc: "2.0", id: requestId, result: { ok: false } },
      },
      { source: win, origin: PAGE_ORIGIN },
    );
    expect(await isStillPending(pending)).toBe(true);

    // Canonical browser event.origin matches the normalized targetOrigin.
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: { jsonrpc: "2.0", id: requestId, result: { ok: true } },
      },
      { source: win, origin: "https://expected.example" },
    );
    win.dispatchMessage(
      {
        type: WalletEvent.SPLICE_WALLET_REQUEST,
        request: { jsonrpc: "2.0", method: "accountsChanged", params: [] },
      },
      { source: win, origin: "https://expected.example" },
    );

    expect(await pending).toEqual({ result: { ok: true } });
    expect(received).toEqual(["accountsChanged"]);
  });

  test("falls back to crypto.getRandomValues when randomUUID is absent and rejects if Web Crypto is unavailable", async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const win = new ScopedFakeWindow();
    const transport = new WindowTransport(win as unknown as Window, { timeout: 100 });

    try {
      // Non-secure HTTP context: getRandomValues present, randomUUID absent.
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: {
          getRandomValues<T extends ArrayBufferView>(array: T): T {
            const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
            for (let i = 0; i < bytes.length; i++) {
              bytes[i] = i + 1;
            }
            return array;
          },
        },
      });

      const pending = transport.submit({ method: "status" });
      const requestId = (win.messages[0].message as { request: { id: string } }).request.id;
      expect(requestId).toBe("0102030405060708090a0b0c0d0e0f10");

      win.dispatchMessage(
        {
          type: WalletEvent.SPLICE_WALLET_RESPONSE,
          response: { jsonrpc: "2.0", id: requestId, result: { ok: true } },
        },
        { source: win, origin: PAGE_ORIGIN },
      );
      expect(await pending).toEqual({ result: { ok: true } });

      // Web Crypto completely absent: submit() rejects loudly instead of falling back to Math.random().
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: undefined,
      });

      await expect(transport.submit({ method: "status" })).rejects.toThrow(/Web Crypto/);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "crypto", originalDescriptor);
      } else {
        delete (globalThis as { crypto?: unknown }).crypto;
      }
    }
  });
});

test("REQ-DAPP-TRANSPORT-006 RPC exceptions survive both server and postMessage cloning", async () => {
  const error = new RpcClientError(-32603, "", { outcome: "unconfirmed", canRetry: false });
  const server = createCantonServer({
    ...createStubHandlers(),
    prepareExecute: async () => {
      throw error;
    },
  });
  const params = {
    commands: [{ CreateCommand: { templateId: "Pkg:Demo:Ping", createArguments: {} } }],
  };
  const payload = await server.handleRequest("prepareExecute", params);
  const expected = { code: -32603, message: "", data: { outcome: "unconfirmed", canRetry: false } };
  expect(structuredClone(payload)).toEqual({ error: expected });
  const win = new FakeWindow();
  const transport = new WindowTransport(win as unknown as Window);
  const request = createCantonClient(transport).prepareExecute(params);
  const {
    request: { id },
  } = win.messages[0].message as { request: { id: string } };
  transport.submitResponse(id, { error });
  win.emitMessage(structuredClone(win.messages[1].message));
  await expect(request).rejects.toEqual(expected);
  expect(win.listenerCount("message")).toBe(0);
});

test("REQ-DAPP-TRANSPORT-002 a failed send leaves no pending transaction", async () => {
  jest.useFakeTimers();
  try {
    const win = new FakeWindow();
    win.postMessage = () => {
      throw new Error("send failed");
    };
    const timers = jest.getTimerCount();
    const transport = new WindowTransport(win as unknown as Window);
    await expect(transport.submit({ method: "prepareExecute" })).rejects.toThrow("send failed");
    expect(win.listenerCount("message")).toBe(0);
    expect(jest.getTimerCount()).toBe(timers);
  } finally {
    jest.useRealTimers();
  }
});
