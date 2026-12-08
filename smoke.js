import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

if (!process.env.SUNARP_TEST_PLATE || !process.env.BYPARR_JS_API) {
  throw new Error("Set BYPARR_JS_API and SUNARP_TEST_PLATE to an authorized plate; optional BYPARR_JS_PROXY.");
}
const client = new Client({ name: "sunarp-live-check", version: "1" });
try {
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [new URL("server.js", import.meta.url).pathname], env: {
      BYPARR_JS_API: process.env.BYPARR_JS_API,
      ...(process.env.BYPARR_JS_PROXY ? { BYPARR_JS_PROXY: process.env.BYPARR_JS_PROXY } : {}),
    }, stderr: "pipe" }));
  const result = await client.callTool({ name: "lookup_vehicle_sunarp",
    arguments: { plate: process.env.SUNARP_TEST_PLATE } }, undefined, { timeout: 240_000 });
  assert.equal(result.isError, false, result.isError ? result.content[0].text : undefined);
  assert.ok(result.structuredContent.offices.length);
  assert.equal(result.content[1].data, result.structuredContent.imageBase64);
  assert.equal(result.content[1].mimeType, "image/png");
  console.log("Live stdio lookup OK: structured registry fields and PNG image received. Personal data not logged.");
} finally { await client.close(); }
