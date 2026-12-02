/** Transport only: callers own schema, retries, budget, cancellation and response handling. */
export function postOpenRouterChat(input: {
  key: string;
  title: string;
  signal: AbortSignal;
  body: Record<string, unknown>;
  request?: typeof fetch;
}) {
  return (input.request ?? fetch)(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + input.key,
        "Content-Type": "application/json",
        "X-Title": input.title,
      },
      body: JSON.stringify(input.body),
      signal: input.signal,
    },
  );
}
