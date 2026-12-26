import type { ToolSet } from "ai";
import { readableData, TOOL_HTML_KEYS } from "@/utils/ai/content-sanitizer";

/** What an AI is sent: the text a reader sees, in the prompt and in tool results. */
export function readableRequest<T extends object>(options: T): T {
  const { prompt, messages } = options as {
    prompt?: unknown;
    messages?: unknown;
  };
  return {
    ...options,
    ...(prompt === undefined ? {} : { prompt: readableData(prompt) }),
    ...(messages === undefined ? {} : { messages: readableData(messages) }),
  };
}

export function readableTools<TTools extends ToolSet | undefined>(
  tools: TTools,
): TTools {
  if (!tools) return tools;

  const wrapped: ToolSet = {};
  for (const [name, definition] of Object.entries(tools)) {
    const execute = definition.execute;
    wrapped[name] = execute
      ? {
          ...definition,
          execute(
            input: Parameters<typeof execute>[0],
            options: Parameters<typeof execute>[1],
          ) {
            const output = execute.call(definition, input, options);
            if (isAsyncIterable(output)) return readableStream(output);
            return Promise.resolve(output).then((value) =>
              readableData(value, { htmlKeys: TOOL_HTML_KEYS }),
            );
          },
        }
      : definition;
  }
  return wrapped as TTools;
}

async function* readableStream(output: AsyncIterable<unknown>) {
  for await (const chunk of output)
    yield readableData(chunk, { htmlKeys: TOOL_HTML_KEYS });
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" && value !== null && Symbol.asyncIterator in value
  );
}
