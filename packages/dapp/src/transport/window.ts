/**
 * Window postMessage transport for dApp ↔ Extension communication.
 *
 * Uses window.postMessage for cross-context communication between
 * the injected script (main world) and content script (isolated world).
 */

import { WalletEvent } from "../messages/events.js";
import {
  isSpliceMessageEvent,
  jsonRpcRequest,
  jsonRpcResponse,
  type RequestPayload,
  type ResponsePayload,
} from "../messages/schemas.js";
import { RpcErrorCode, RpcErrorMessage, isRpcError, rpcError } from "../rpc/errors.js";
import type { BidirectionalTransport, NotificationListener, TransportOptions } from "./types.js";
import { DEFAULT_TRANSPORT_OPTIONS } from "./types.js";

// Allow five minutes for approval, 40 seconds for submission and 40 for the reply.
const TRANSACTION_TIMEOUT_MS = 380_000;

function unknownOutcome(reason: string): ResponsePayload {
  const code = RpcErrorCode.TRANSACTION_OUTCOME_UNKNOWN;
  return {
    error: rpcError(code, `${reason}. ${RpcErrorMessage[code]}`, {
      outcome: "unknown",
      canRetry: false,
      source: "window-transport",
    }),
  };
}

/**
 * Generate a unique cryptographically random request ID via Web Crypto.
 */
function generateId(): string {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.randomUUID === "function") {
    return webCrypto.randomUUID();
  }
  if (typeof webCrypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    webCrypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  throw new Error(
    "WindowTransport requires Web Crypto (crypto.randomUUID or crypto.getRandomValues) to generate request IDs",
  );
}

type NotificationFrame = {
  type: WalletEvent.SPLICE_WALLET_REQUEST;
  request: {
    jsonrpc: "2.0";
    method: string;
    params?: unknown;
  };
  target?: string;
};

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null;
}

function hasOwn(value: Record<PropertyKey, unknown>, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function parseNotificationFrame(data: unknown): NotificationFrame | undefined {
  if (!isRecord(data) || data.type !== WalletEvent.SPLICE_WALLET_REQUEST) {
    return undefined;
  }

  const request = data.request;
  if (!isRecord(request)) {
    return undefined;
  }

  // The shared request channel uses JSON-RPC id presence as the direction guard:
  // id present is a request, id absent is a wallet-pushed notification.
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string" || hasOwn(request, "id")) {
    return undefined;
  }

  if (hasOwn(data, "target") && typeof data.target !== "string") {
    return undefined;
  }

  return {
    type: WalletEvent.SPLICE_WALLET_REQUEST,
    request: hasOwn(request, "params")
      ? { jsonrpc: "2.0", method: request.method, params: request.params }
      : { jsonrpc: "2.0", method: request.method },
    ...(typeof data.target === "string" ? { target: data.target } : {}),
  };
}

function normalizeExpectedOrigin(targetOrigin: string): string | undefined {
  if (targetOrigin === "*" || targetOrigin === "/") {
    return undefined;
  }
  try {
    const parsed = new URL(targetOrigin);
    return parsed.origin === "null" ? targetOrigin : parsed.origin;
  } catch {
    return targetOrigin;
  }
}

/**
 * Window-based transport using postMessage.
 *
 * Used by the injected provider to communicate with the content script.
 */
export class WindowTransport implements BidirectionalTransport {
  private readonly options: typeof DEFAULT_TRANSPORT_OPTIONS;
  private readonly transactionTimeout: number;
  private readonly expectedOrigin: string | undefined;
  private readonly win: Window;
  private readonly notificationListeners = new Map<symbol, NotificationListener>();
  private notificationMessageListener: ((event: MessageEvent) => void) | undefined;

  constructor(win: Window, options: TransportOptions = {}) {
    this.win = win;
    this.transactionTimeout = options.timeout ?? TRANSACTION_TIMEOUT_MS;
    this.options = {
      timeout: options.timeout ?? DEFAULT_TRANSPORT_OPTIONS.timeout,
      targetOrigin: options.targetOrigin ?? DEFAULT_TRANSPORT_OPTIONS.targetOrigin,
      target: options.target ?? DEFAULT_TRANSPORT_OPTIONS.target,
    };
    this.expectedOrigin = normalizeExpectedOrigin(this.options.targetOrigin);
  }

  private isTrustedMessageEvent(event: MessageEvent): boolean {
    if (event.source !== this.win) {
      return false;
    }
    if (this.expectedOrigin !== undefined && event.origin !== this.expectedOrigin) {
      return false;
    }
    return true;
  }

  /**
   * Submit an RPC request via postMessage and wait for response.
   * In 4.x a missing or unreadable execution reply leaves the outcome unknown. Do not resubmit.
   * The data.source field describes the transport and cannot authenticate the sender.
   */
  async submit(payload: RequestPayload): Promise<ResponsePayload> {
    const id = generateId();
    const request = jsonRpcRequest(id, payload);

    const { method } = request;
    const transaction = method === "prepareExecute" || method === "prepareExecuteAndWait";
    const timeout = transaction ? this.transactionTimeout : this.options.timeout;

    return new Promise((resolve, reject) => {
      // oxlint-disable-next-line no-console -- debug transport requests
      console.debug("[splice] sending request", { method, id });

      let settled = false;
      const settle = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timeoutId);
        this.win.removeEventListener("message", listener);
        return true;
      };
      const listener = (event: MessageEvent) => {
        if (!this.isTrustedMessageEvent(event)) {
          return;
        }

        // Validate message structure
        if (!isSpliceMessageEvent(event)) {
          return;
        }

        // Only handle responses
        if (event.data.type !== WalletEvent.SPLICE_WALLET_RESPONSE) {
          return;
        }

        // Match response to request by ID
        if (event.data.response.id !== id) {
          return;
        }

        const { response } = event.data;
        if (!settle()) return;
        const hasError =
          "error" in response &&
          !(transaction && response.error === undefined && response.result !== undefined);
        // oxlint-disable-next-line no-console -- debug transport responses
        console.debug("[splice] received response", { method, id, hasError });
        if (hasError && transaction && !isRpcError(response.error)) {
          // Older senders can lose Error fields to structured clone.
          resolve(unknownOutcome(`Unreadable wallet error for '${method}'`));
        } else if (hasError) {
          resolve({ error: response.error });
        } else {
          resolve({ result: response.result });
        }
      };

      const timeoutId = setTimeout(() => {
        if (!settle()) return;
        // oxlint-disable-next-line no-console -- error visibility for debugging
        console.error("[splice] request timed out", { method, id });
        const message = `Request '${method}' timed out after ${timeout}ms`;
        if (transaction) {
          resolve(unknownOutcome(message));
        } else {
          resolve({ error: rpcError(RpcErrorCode.LIMIT_EXCEEDED, message) });
        }
      }, timeout);

      this.win.addEventListener("message", listener);
      try {
        this.win.postMessage(
          {
            type: WalletEvent.SPLICE_WALLET_REQUEST,
            request,
            ...(this.options.target ? { target: this.options.target } : {}),
          },
          this.options.targetOrigin,
        );
      } catch (error) {
        if (!settle()) return;
        reject(error);
      }
    });
  }

  /**
   * Subscribe to id-less JSON-RPC notifications sent over postMessage.
   */
  onNotification(listener: NotificationListener): () => void {
    const subscriptionId = Symbol("notificationListener");
    this.notificationListeners.set(subscriptionId, listener);
    this.installNotificationListener();

    let subscribed = true;
    return () => {
      if (!subscribed) {
        return;
      }
      subscribed = false;
      this.notificationListeners.delete(subscriptionId);
      if (this.notificationListeners.size === 0) {
        this.removeNotificationListener();
      }
    };
  }

  /**
   * Send a wallet-pushed notification via postMessage.
   */
  notify(event: string, payload: unknown, target?: string): void {
    const message: NotificationFrame = {
      type: WalletEvent.SPLICE_WALLET_REQUEST,
      request: {
        jsonrpc: "2.0",
        method: event,
        params: payload,
      },
      ...(target !== undefined ? { target } : {}),
    };

    this.win.postMessage(message, this.options.targetOrigin);
  }

  /**
   * Send a response back via postMessage.
   */
  submitResponse(id: string | number | null, payload: ResponsePayload): void {
    const response = jsonRpcResponse(id, payload);
    this.win.postMessage(
      {
        type: WalletEvent.SPLICE_WALLET_RESPONSE,
        response,
      },
      this.options.targetOrigin,
    );
  }

  private installNotificationListener(): void {
    if (this.notificationMessageListener) {
      return;
    }

    const listener = (event: MessageEvent) => {
      this.handleNotificationEvent(event);
    };
    this.notificationMessageListener = listener;
    this.win.addEventListener("message", listener);
  }

  private removeNotificationListener(): void {
    if (!this.notificationMessageListener) {
      return;
    }

    this.win.removeEventListener("message", this.notificationMessageListener);
    this.notificationMessageListener = undefined;
  }

  private handleNotificationEvent(event: MessageEvent): void {
    if (!this.isTrustedMessageEvent(event)) {
      return;
    }

    const frame = parseNotificationFrame(event.data);
    if (!frame) {
      return;
    }

    if (this.options.target && frame.target && frame.target !== this.options.target) {
      return;
    }

    for (const listener of this.notificationListeners.values()) {
      listener(frame.request.method, frame.request.params, { target: frame.target });
    }
  }
}
