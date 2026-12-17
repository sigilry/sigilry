import { expect, test } from "bun:test";
import { useExerciseChoice } from "../src/hooks/useExerciseChoice.js";
import { useSubmitCommand } from "../src/hooks/useSubmitCommand.js";
import { parseError } from "../src/types.js";
import {
  act,
  createHookWrapper,
  createMockProvider,
  DISCONNECTED_STATUS,
  registerTestIsolation,
  renderHook,
  waitFor,
} from "./testUtils.js";

registerTestIsolation();

const expired = {
  code: -32090,
  message:
    "Request 'prepareExecuteAndWait' timed out after 380000ms. Transaction outcome unknown. Do not resubmit. Check transaction history.",
  data: { outcome: "unknown", canRetry: false, source: "window-transport" },
};

for (const hook of ["useSubmitCommand", "useExerciseChoice"] as const) {
  test(`REQ-REACT-TX-001 ${hook} surfaces the full warning without retrying`, async () => {
    let submissions = 0;
    const provider = createMockProvider(({ method }) => {
      if (method === "status") return DISCONNECTED_STATUS;
      if (method === "prepareExecuteAndWait") {
        submissions++;
        throw expired;
      }
      throw new Error(`Unexpected method ${method}`);
    });
    const { Wrapper, queryClient } = createHookWrapper({ provider });
    queryClient.setDefaultOptions({ mutations: { retry: 1, retryDelay: 0 } });
    const useTransaction = hook === "useSubmitCommand" ? useSubmitCommand : useExerciseChoice;
    const { result } = renderHook(() => useTransaction(), { wrapper: Wrapper });
    await act(async () => {
      const submission =
        "submitAsync" in result.current
          ? result.current.submitAsync({
              commands: [{ CreateCommand: { templateId: "Pkg:Demo:Ping", createArguments: {} } }],
            })
          : result.current.exerciseAsync({
              templateId: "Pkg:Demo:Ping",
              contractId: "contract",
              choice: "Accept",
              choiceArgument: {},
            });
      await expect(submission).rejects.toBe(expired);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(submissions).toBe(1);
    expect(result.current.error).toEqual({
      message: expired.message,
      code: "TRANSACTION_OUTCOME_UNKNOWN",
      action: { type: "none" },
      raw: expired,
    });
  });
}

test("REQ-REACT-TX-001 respects wallet retry advice before message heuristics", () => {
  const error = {
    code: -32603,
    message: "Confirmation rejected by verifier",
    data: { outcome: "unconfirmed", canRetry: false },
  };
  expect(parseError(error)).toEqual({
    message: error.message,
    code: "INTERNAL_ERROR",
    action: { type: "none" },
    raw: error,
  });
  expect(parseError({ ...error, code: 4001 })).toMatchObject({
    code: "USER_REJECTED",
    action: { type: "none" },
  });
});

test("REQ-REACT-TX-001 preserves explicit wallet classifications when retry is disabled", () => {
  for (const [code, classification] of [
    [4100, "NOT_CONNECTED"],
    ["INSUFFICIENT_FUNDS", "INSUFFICIENT_FUNDS"],
  ] as const) {
    const error = { code, message: "Wallet error".repeat(12), data: { canRetry: false } };
    expect(parseError(error)).toEqual({
      code: classification,
      message: error.message,
      raw: error,
      action: { type: "none" },
    });
  }
});
