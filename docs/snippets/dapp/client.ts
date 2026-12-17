import { createCantonClient, WindowTransport } from "@sigilry/dapp";

export async function getStatus() {
  const transport = new WindowTransport(window);
  const client = createCantonClient(transport);
  return await client.status();
}
