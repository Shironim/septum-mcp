export async function handleServeCommand(
  serveFn?: () => Promise<void>,
): Promise<void> {
  if (!serveFn) {
    throw new Error(
      "MCP server runner was not injected by the composition root.",
    );
  }
  await serveFn();
}
