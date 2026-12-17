/**
 * Transport abstraction for RPC communication.
 *
 * Transports handle the actual message delivery between dApp and extension.
 */
import type { RequestPayload, ResponsePayload } from "../messages/schemas.js";

export type NotificationMeta = {
  target?: string;
};

export type NotificationListener = (
  method: string,
  params: unknown,
  meta: NotificationMeta,
) => void;

/**
 * RPC transport interface.
 *
 * Implementations handle the communication mechanism (postMessage, HTTP, etc.)
 */
export interface RpcTransport {
  /**
   * Submit an RPC request and wait for response.
   *
   * @param payload - Request payload with method and params
   * @returns Promise resolving to success or error response
   */
  submit(payload: RequestPayload): Promise<ResponsePayload>;
}

/**
 * Bidirectional transport that can also receive messages.
 */
export interface BidirectionalTransport extends RpcTransport {
  /**
   * Subscribe to wallet-pushed JSON-RPC notifications.
   *
   * @param listener - Notification callback invoked for id-less request frames
   * @returns Unsubscribe function
   */
  onNotification(listener: NotificationListener): () => void;

  /**
   * Send a wallet-pushed notification to listeners.
   *
   * @param event - Notification method name
   * @param payload - Notification params payload
   * @param target - Optional routing key for browser-extension messaging
   */
  notify(event: string, payload: unknown, target?: string): void;

  /**
   * Send a response back to the requester.
   *
   * @param id - Request ID to respond to
   * @param payload - Response payload
   */
  submitResponse(id: string | number | null, payload: ResponsePayload): void;
}

/**
 * Transport configuration options.
 */
export interface TransportOptions {
  /** Override all WindowTransport deadlines in ms. In 4.x the two execution methods default to 380000, other requests to 30000. */
  timeout?: number;
  /**
   * Target origin for outbound `postMessage` calls and inbound origin enforcement.
   * Defaults to `"/"` (HTML same-origin). When set to a concrete origin other than
   * `"*"` or `"/"`, inbound `MessageEvent.origin` must also match this value.
   */
  targetOrigin?: string;
  /** Optional routing key for browser-extension messaging */
  target?: string;
}

/** General defaults. Passing timeout explicitly overrides transaction deadlines too. */
export const DEFAULT_TRANSPORT_OPTIONS: Required<
  Pick<TransportOptions, "timeout" | "targetOrigin">
> & {
  target: string | undefined;
} = {
  timeout: 30000, // 30 seconds
  targetOrigin: "/",
  target: undefined,
};
