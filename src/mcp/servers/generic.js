import { unwrapToolResult } from "../tool-call.js";

export async function handleGenericRequest({ action, payload, callTool }) {
  const rawResult = await callTool(action, payload);
  const parsed = unwrapToolResult(rawResult);
  if (parsed.data !== null) {
    return parsed.data;
  }

  if (parsed.texts.length === 1) {
    return {
      text: parsed.texts[0]
    };
  }

  if (parsed.texts.length > 1) {
    return {
      texts: parsed.texts
    };
  }

  return {};
}
