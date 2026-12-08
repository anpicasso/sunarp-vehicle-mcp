import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createServer, guidance, queryScript } from "./server.js";

const env = { BYPARR_JS_API: "http://localhost:8191/js/sessions", BYPARR_JS_PROXY: "http://proxy:1055" };
// Synthetic one-pixel PNG, never a real vehicle or owner record.
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const fixture = () => ({ result: { status: 200, data: { cod: 1, model: {
  imagen: png, msgAlertaRobo: "", sedes: [{ prefijo: "TEST", regPubId: "01", oficRegId: "02",
    nombre: "TEST OFFICE", fgBaja: "0", placa: "ABC123", numPartida: "000123" }],
} } } });
async function connect(request, config = env) {
  const server = createServer(config, request);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return client;
}
function mock(result = fixture()) {
  const calls = [];
  return { calls, request: async (url, options) => {
    calls.push({ url, ...options, body: options.body && JSON.parse(options.body) });
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json(url.endsWith("/evaluate") ? result : { id: "test_session" });
  } };
}
test("one tool, English schema, image content, prompt, proxy and guaranteed close", async () => {
  const m = mock(); const c = await connect(m.request);
  try {
    assert.equal(c.getServerVersion().version, "0.1.1");
    assert.equal(c.getInstructions(), guidance);
    const { tools } = await c.listTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "lookup_vehicle_sunarp");
    assert.ok(tools[0].description.includes("registered vehicle owner(s), but only after processing the returned image"));
    assert.ok(!tools[0].outputSchema.properties.owners);
    assert.ok(tools[0].outputSchema.properties.imageBase64);
    const result = await c.callTool({ name: tools[0].name, arguments: { plate: "ABC123" } });
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.offices[0].registrationNumber, "000123");
    assert.equal(result.structuredContent.imageBase64, png);
    assert.deepEqual(result.content[1], { type: "image", data: png, mimeType: "image/png" });
    assert.ok(!result.content[0].text.includes(png));
    assert.equal(m.calls.length, 3);
    assert.equal(m.calls[0].body.proxy, env.BYPARR_JS_PROXY);
    assert.ok(m.calls[0].body.wait_for.includes("cf-turnstile-response"));
    assert.equal(m.calls[1].body.arg, "ABC123");
    assert.equal(m.calls[1].body.script, queryScript);
    assert.equal(m.calls[2].method, "DELETE");
    assert.equal((await c.listPrompts()).prompts.length, 1);
    const prompt = await c.getPrompt({ name: "interpret_vehicle_sunarp", arguments: { plate: "ABC123" } });
    assert.ok(prompt.messages[0].content.text.includes(guidance));
  } finally { await c.close(); }
});
test("config and plate validation prevent calls; direct sessions omit proxy", async () => {
  for (const url of [undefined, "", "file:///x", "http://u:p@host/js/sessions", "http://host/?token=x"])
    assert.throws(() => createServer({ BYPARR_JS_API: url }), /BYPARR_JS_API/);
  assert.throws(() => createServer({ ...env, BYPARR_JS_PROXY: "ftp://proxy" }), /BYPARR_JS_PROXY/);
  const m = mock(); const c = await connect(m.request, { BYPARR_JS_API: env.BYPARR_JS_API + "/" });
  try {
    for (const args of [{ plate: "abc123" }, { plate: " ABC123" }, { plate: "../x" }, { plate: "A", extra: true }]) {
      const result = await c.callTool({ name: "lookup_vehicle_sunarp", arguments: args });
      assert.equal(result.isError, true);
    }
    assert.equal(m.calls.length, 0);
    await c.callTool({ name: "lookup_vehicle_sunarp", arguments: { plate: "ABC123" } });
    assert.ok(!("proxy" in m.calls[0].body));
    assert.equal(m.calls[0].url, env.BYPARR_JS_API);
  } finally { await c.close(); }
});
test("upstream failures, schema drift and invalid images are errors, always close, never retry", async () => {
  const variants = [
    { result: { status: 403, data: {} } }, { result: { status: 200, data: { cod: 0, mensaje: "PRIVATE" } } },
    { result: { status: 200, data: { cod: 1, model: {} } } },
    fixture(),
  ];
  variants[3].result.data.model.imagen = "c2VjcmV0";
  for (const variant of variants) {
    const m = mock(variant); const c = await connect(m.request);
    try {
      const result = await c.callTool({ name: "lookup_vehicle_sunarp", arguments: { plate: "ABC123" } });
      assert.equal(result.isError, true);
      assert.ok(!JSON.stringify(result).includes("PRIVATE"));
      assert.equal(m.calls.length, 3);
      assert.equal(m.calls[2].method, "DELETE");
    } finally { await c.close(); }
  }
});
test("transport errors are sanitized and cleanup has its own non-aborted signal", async () => {
  for (const stage of ["create", "evaluate"]) {
    const calls = [];
    const c = await connect(async (url, options) => {
      calls.push(options.method);
      if (options.method === "DELETE") {
        assert.equal(options.signal.aborted, false);
        return new Response(null, { status: 204 });
      }
      if (stage === "create" || url.endsWith("evaluate")) throw new Error("PRIVATE token url");
      return Response.json({ id: "s1" });
    });
    try {
      const result = await c.callTool({ name: "lookup_vehicle_sunarp", arguments: { plate: "ABC123" } });
      assert.equal(result.isError, true);
      assert.ok(!JSON.stringify(result).includes("PRIVATE"));
      assert.deepEqual(calls, stage === "create" ? ["POST"] : ["POST", "POST", "DELETE"]);
    } finally { await c.close(); }
  }
});
test("actual stdio initializes and discovers without contacting Byparr or SUNARP", async () => {
  const c = new Client({ name: "stdio-check", version: "1" });
  try {
    await c.connect(new StdioClientTransport({ command: process.execPath,
      args: [new URL("server.js", import.meta.url).pathname], env: { BYPARR_JS_API: env.BYPARR_JS_API }, stderr: "pipe" }));
    assert.equal((await c.listTools()).tools.length, 1);
    assert.equal((await c.listPrompts()).prompts.length, 1);
  } finally { await c.close(); }
});
