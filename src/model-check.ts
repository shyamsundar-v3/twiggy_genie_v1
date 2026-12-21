import "dotenv/config";
import OpenAI from "openai";
const {
  LLM_BASE_URL: baseURL,
  LLM_API_KEY: apiKey,
  LLM_MODEL: model,
} = process.env;
if (!baseURL || !apiKey || !model) throw Error("Missing LLM settings");
const client = new OpenAI({ baseURL, apiKey, maxRetries: 0, timeout: 60000 });
const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
  {
    role: "user",
    content: "Call lookup for Pune. Repeat the returned city code.",
  },
];
const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "lookup",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  },
];
const stream = () =>
  client.chat.completions.create({ model, messages, tools, stream: true });
let id = "",
  name = "",
  args = "",
  answer = "";
for await (const chunk of await stream()) {
  const call = chunk.choices[0]?.delta.tool_calls?.[0];
  if (call) {
    id += call.id ?? "";
    name += call.function?.name ?? "";
    args += call.function?.arguments ?? "";
  }
}
if (!id || name !== "lookup" || JSON.parse(args).city !== "Pune")
  throw Error("Unexpected tool call");
messages.push(
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
  },
  { role: "tool", tool_call_id: id, content: "PNQ" },
);
for await (const chunk of await stream())
  answer += chunk.choices[0]?.delta.content ?? "";
if (!answer.includes("PNQ")) throw Error("Tool result missing");
console.log(model, "PASS streamed lookup(Pune) and tool response PNQ");
