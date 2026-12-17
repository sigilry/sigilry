import { afterEach, beforeEach, jest, describe, expect, mock, test } from "bun:test";
import {
  announceProvider,
  createDiscoveryStore,
  type DiscoveryStoreListener,
  type SpliceAnnounceDetail,
} from "../src/discovery/index.js";
import type { StatusEvent } from "../src/generated/schemas.js";
import { WalletEvent } from "../src/messages/events.js";
import { SpliceWalletRequestMessage } from "../src/messages/schemas.js";
import type { SpliceProvider } from "../src/provider/interface.js";
import { RpcErrorCode } from "../src/rpc/errors.js";

class FakeDiscoveryWindow extends EventTarget {
  canton?: SpliceProvider;
  messages: Array<{ message: unknown; targetOrigin?: string }> = [];

  postMessage(message: unknown, targetOrigin?: string): void {
    this.messages.push({ message, targetOrigin });
  }

  emitMessage(data: unknown): void {
    const event = new Event("message");
    Object.defineProperties(event, {
      data: { value: data },
      source: { value: this },
      origin: { value: "https://example.com" },
    });
    this.dispatchEvent(event);
  }
}

const injectedProvider: SpliceProvider = {
  emit: () => false,
  on() {
    return this;
  },
  removeListener() {
    return this;
  },
  request: (async () => {
    throw new Error("injected provider request is not used by discovery store tests");
  }) as SpliceProvider["request"],
};

function makeDetail(overrides: Partial<SpliceAnnounceDetail> = {}): SpliceAnnounceDetail {
  const target = overrides.target ?? "wallet-a";
  return {
    id: target,
    name: "Wallet A",
    icon: "data:image/svg+xml,<svg />",
    target,
    rdns: "com.example.wallet-a",
    uuid: "uuid-wallet-a",
    ...overrides,
  };
}

function statusResult(): StatusEvent {
  return {
    provider: {
      id: "test-wallet",
      providerType: "browser",
    },
    connection: {
      isConnected: false,
      isNetworkConnected: false,
    },
  };
}

function setWindow(win: FakeDiscoveryWindow | undefined): void {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: win,
    writable: true,
  });
}

function dispatchAnnouncement(detail: SpliceAnnounceDetail): void {
  window.dispatchEvent(new CustomEvent("canton:announceProvider", { detail }));
}

afterEach(() => {
  setWindow(undefined);
});

describe("createDiscoveryStore", () => {
  test("dedupes announced wallets by info.uuid", () => {
    setWindow(new FakeDiscoveryWindow());
    const store = createDiscoveryStore();

    dispatchAnnouncement(makeDetail());
    dispatchAnnouncement(makeDetail({ name: "Wallet A Again" }));

    expect(store.getProviders()).toHaveLength(1);
    expect(store.getProviders()[0].info.uuid).toBe("uuid-wallet-a");
    store.destroy();
  });

  test("findProvider resolves by info.rdns", () => {
    setWindow(new FakeDiscoveryWindow());
    const store = createDiscoveryStore();

    dispatchAnnouncement(makeDetail({ rdns: "com.example.wallet-a" }));

    expect(store.findProvider({ rdns: "com.example.wallet-a" })?.info.name).toBe("Wallet A");
    expect(store.findProvider({ rdns: "com.example.missing" })).toBeUndefined();
    store.destroy();
  });

  test("eager construction discovers a wallet that announced before the store existed", () => {
    setWindow(new FakeDiscoveryWindow());
    const unsubscribeAnnouncement = announceProvider(makeDetail());

    const store = createDiscoveryStore();

    expect(store.getProviders().map((wallet) => wallet.info.rdns)).toEqual([
      "com.example.wallet-a",
    ]);
    store.destroy();
    unsubscribeAnnouncement();
  });

  test("reset clears then re-requests announced providers", () => {
    setWindow(new FakeDiscoveryWindow());
    const unsubscribeAnnouncement = announceProvider(makeDetail());
    const store = createDiscoveryStore();

    store.clear();
    expect(store.getProviders()).toEqual([]);
    store.reset();

    expect(store.getProviders()).toHaveLength(1);
    expect(store.getProviders()[0].info.uuid).toBe("uuid-wallet-a");
    store.destroy();
    unsubscribeAnnouncement();
  });

  test("destroy clears providers and unsubscribes from future announcements", () => {
    setWindow(new FakeDiscoveryWindow());
    const store = createDiscoveryStore();

    dispatchAnnouncement(makeDetail());
    store.destroy();
    dispatchAnnouncement(makeDetail({ uuid: "uuid-wallet-b", rdns: "com.example.wallet-b" }));

    expect(store.getProviders()).toEqual([]);
  });

  test("destroy suppresses the injected fallback", () => {
    const win = new FakeDiscoveryWindow();
    win.canton = injectedProvider;
    setWindow(win);
    const store = createDiscoveryStore();

    expect(store.getProviders()).toHaveLength(1);
    store.destroy();

    expect(store.getProviders()).toEqual([]);
  });

  test("subscribe with emitImmediately emits the current provider set", () => {
    setWindow(new FakeDiscoveryWindow());
    const store = createDiscoveryStore();
    dispatchAnnouncement(makeDetail());
    const listener = mock<DiscoveryStoreListener>(() => {});

    store.subscribe(listener, { emitImmediately: true });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].map((wallet) => wallet.info.uuid)).toEqual(["uuid-wallet-a"]);
    expect(listener.mock.calls[0][1]).toEqual({ added: store.getProviders() });
    store.destroy();
  });

  test("legacy flat details synthesize complete info and dedupe by target-derived uuid", () => {
    setWindow(new FakeDiscoveryWindow());
    const store = createDiscoveryStore();
    const legacyDetail = {
      id: "legacy-wallet",
      name: "Legacy Wallet",
      icon: "data:image/svg+xml,<svg />",
      target: "legacy-wallet",
    } as unknown as SpliceAnnounceDetail;

    dispatchAnnouncement(legacyDetail);
    const [legacyWallet] = store.getProviders();
    dispatchAnnouncement({ ...legacyDetail, name: "Legacy Wallet Again" });

    expect(store.getProviders()).toHaveLength(1);
    expect(legacyWallet.info.rdns).toBe("canton.legacy");
    expect(legacyWallet.info.uuid).toBeString();
    expect(legacyWallet.info.uuid).toBe(store.getProviders()[0].info.uuid);
    store.destroy();
  });

  test("injected fallback surfaces only until an announced provider is observed", () => {
    const win = new FakeDiscoveryWindow();
    win.canton = injectedProvider;
    setWindow(win);
    const store = createDiscoveryStore();

    const [fallback] = store.getProviders();
    expect(store.getProviders()).toHaveLength(1);
    expect(fallback.info.rdns).toBe("canton.injected");
    expect(fallback.getProvider()).toBe(injectedProvider);
    expect(fallback.getProvider({ timeout: 5 })).toBe(injectedProvider);

    dispatchAnnouncement(makeDetail());

    expect(store.getProviders().map((wallet) => wallet.info.rdns)).toEqual([
      "com.example.wallet-a",
    ]);
    store.destroy();
  });

  test("announced wallet getProvider forwards custom timeout to the transport", async () => {
    setWindow(new FakeDiscoveryWindow());
    const store = createDiscoveryStore();
    dispatchAnnouncement(makeDetail({ target: "wallet-timeout" }));

    const [wallet] = store.getProviders();
    const provider = wallet.getProvider({ timeout: 5 });

    await expect(provider.request({ method: "status" })).rejects.toMatchObject({
      code: RpcErrorCode.LIMIT_EXCEEDED,
      message: expect.stringContaining("5ms"),
    });
    store.destroy();
  });

  test("announced wallet getProvider keeps the default timeout when opts are omitted", async () => {
    const win = new FakeDiscoveryWindow();
    setWindow(win);
    const store = createDiscoveryStore();
    dispatchAnnouncement(makeDetail({ target: "wallet-default-timeout" }));

    const [wallet] = store.getProviders();
    const request = wallet.getProvider().request({ method: "status" });
    const message = win.messages[0].message as { request: { id: string | number | null } };

    const earlyResult = await Promise.race([
      request.then(
        () => "settled",
        () => "settled",
      ),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 10)),
    ]);

    expect(earlyResult).toBe("pending");
    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_RESPONSE,
      response: {
        jsonrpc: "2.0",
        id: message.request.id,
        result: statusResult(),
      },
    });
    await expect(request).resolves.toEqual(statusResult());
    store.destroy();
  });

  test("announced wallet target overrides caller-supplied transport target", async () => {
    const win = new FakeDiscoveryWindow();
    setWindow(win);
    const store = createDiscoveryStore();
    dispatchAnnouncement(makeDetail({ target: "announced-wallet" }));

    const [wallet] = store.getProviders();
    const request = wallet.getProvider({ target: "caller-target", timeout: 100 }).request({
      method: "status",
    });
    const message = win.messages[0].message as { request: { id: string | number | null } };

    expect(win.messages[0].message).toMatchObject({ target: "announced-wallet" });
    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_RESPONSE,
      response: {
        jsonrpc: "2.0",
        id: message.request.id,
        result: statusResult(),
      },
    });
    await expect(request).resolves.toEqual(statusResult());
    store.destroy();
  });

  test("clear removes announced providers and leaves the injected fallback visible", () => {
    const win = new FakeDiscoveryWindow();
    win.canton = injectedProvider;
    setWindow(win);
    const store = createDiscoveryStore();
    dispatchAnnouncement(makeDetail());
    const listener = mock<DiscoveryStoreListener>(() => {});
    store.subscribe(listener);

    store.clear();

    expect(store.getProviders().map((wallet) => wallet.info.rdns)).toEqual(["canton.injected"]);
    expect(listener.mock.calls.at(-1)?.[1]?.removed?.map((wallet) => wallet.info.uuid)).toEqual([
      "uuid-wallet-a",
    ]);
    store.destroy();
  });
});

describe("announced transaction deadlines", () => {
  const params = {
    commandId: "cmd",
    commands: [{ CreateCommand: { templateId: "Pkg:Demo:Ping", createArguments: {} } }],
  };
  const tx = {
    commandId: "cmd",
    status: "executed" as const,
    payload: { updateId: "update", completionOffset: 1 },
  };
  let win: FakeDiscoveryWindow;
  let store: ReturnType<typeof createDiscoveryStore>;

  beforeEach(() => {
    jest.useFakeTimers();
    win = new FakeDiscoveryWindow();
    setWindow(win);
    store = createDiscoveryStore();
    dispatchAnnouncement(makeDetail());
  });

  afterEach(() => {
    jest.useRealTimers();
    store.destroy();
  });

  function reply(index: number, payload: object) {
    const { request } = SpliceWalletRequestMessage.parse(win.messages[index].message);
    win.emitMessage(
      structuredClone({
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response: { jsonrpc: "2.0", id: request.id, ...payload },
      }),
    );
  }

  for (const method of ["prepareExecute", "prepareExecuteAndWait"] as const) {
    test(`REQ-DAPP-TRANSPORT-004 ${method} receives a delayed reply with one dispatch`, async () => {
      const request = store.getProviders()[0].getProvider().request({ method, params });
      jest.advanceTimersByTime(379_999);
      const result = method === "prepareExecute" ? null : { tx };
      reply(0, { result });
      await expect(request).resolves.toEqual(result);
      expect(win.messages).toHaveLength(1);
      expect(win.messages[0].message).toMatchObject({ request: { method, params } });
    });

    for (const timeout of [undefined, 30_000, 0]) {
      test(`REQ-DAPP-TRANSPORT-005 ${method} has unknown outcome at ${timeout ?? "default"} expiry`, async () => {
        const provider = store.getProviders()[0].getProvider({ timeout });
        const request = provider.request({ method, params });
        const deadline = timeout ?? 380_000;
        jest.advanceTimersByTime(deadline);
        await expect(request).rejects.toEqual({
          code: -32090,
          message: `Request '${method}' timed out after ${deadline}ms. Transaction outcome unknown. Do not resubmit. Check transaction history.`,
          data: { outcome: "unknown", canRetry: false, source: "window-transport" },
        });
        expect(win.messages).toHaveLength(1);
      });
    }
  }

  test("REQ-DAPP-TRANSPORT-004 status keeps the 30 second deadline", async () => {
    const request = store.getProviders()[0].getProvider().request({ method: "status" });
    jest.advanceTimersByTime(30_000);
    await expect(request).rejects.toEqual({
      code: -32005,
      message: "Request 'status' timed out after 30000ms",
    });
  });

  for (const error of [
    {
      code: -32603,
      message: "Unconfirmed",
      data: { outcome: "unconfirmed", canRetry: false, receipt: { commandId: "cmd" } },
    },
    { code: -32005, message: "Approval expired", data: { submitted: false } },
    { code: 4001, message: "User rejected", data: null },
  ]) {
    test(`REQ-DAPP-TRANSPORT-006 preserves wallet error ${error.code} after 340 seconds`, async () => {
      const request = store
        .getProviders()[0]
        .getProvider()
        .request({ method: "prepareExecuteAndWait", params });
      jest.advanceTimersByTime(340_000);
      reply(0, { error });
      await expect(request).rejects.toEqual(error);
      expect(win.messages).toHaveLength(1);
    });
  }

  for (const method of ["prepareExecute", "prepareExecuteAndWait"] as const) {
    test(`REQ-DAPP-TRANSPORT-005 ${method} reports unreadable errors immediately`, async () => {
      const provider = store.getProviders()[0].getProvider();
      for (const error of [
        Object.assign(new Error("unconfirmed"), { code: -32603, data: { canRetry: false } }),
        { code: "UNKNOWN", message: "retry now" },
        undefined,
      ]) {
        const timers = jest.getTimerCount();
        const request = provider.request({ method, params });
        reply(win.messages.length - 1, { error });
        expect(jest.getTimerCount()).toBe(timers);
        await expect(request).rejects.toEqual({
          code: -32090,
          message: `Unreadable wallet error for '${method}'. Transaction outcome unknown. Do not resubmit. Check transaction history.`,
          data: { outcome: "unknown", canRetry: false, source: "window-transport" },
        });
      }
    });
  }
  test("REQ-DAPP-TRANSPORT-005 keeps a defined result alongside an undefined error", async () => {
    const request = store
      .getProviders()[0]
      .getProvider()
      .request({ method: "prepareExecute", params });
    reply(0, { result: null, error: undefined });
    expect(jest.getTimerCount()).toBe(0);
    await expect(request).resolves.toBeNull();
  });

  test("REQ-DAPP-TRANSPORT-002 ignores a late reply but still delivers txChanged", async () => {
    const provider = store.getProviders()[0].getProvider();
    const events: unknown[] = [];
    provider.on("txChanged", (event) => events.push(event));
    const request = provider.request({ method: "prepareExecuteAndWait", params });
    jest.advanceTimersByTime(380_000);
    await expect(request).rejects.toMatchObject({ code: -32090 });
    jest.advanceTimersByTime(1000);
    const status = provider.request({ method: "status" });
    jest.advanceTimersByTime(4000);
    reply(0, { result: { tx } });
    expect(events).toEqual([]);
    jest.advanceTimersByTime(1000);
    win.emitMessage({
      type: WalletEvent.SPLICE_WALLET_REQUEST,
      target: "wallet-a",
      request: { jsonrpc: "2.0", method: "txChanged", params: tx },
    });
    expect(events).toEqual([tx]);
    reply(1, { result: statusResult() });
    await expect(status).resolves.toEqual(statusResult());
    expect(win.messages).toHaveLength(2);
  });
});
