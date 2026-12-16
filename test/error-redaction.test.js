import assert from "node:assert/strict";
import test from "node:test";
import { errorHandler, notFoundHandler } from "../src/middlewares/error.middleware.js";

function response() {
  return {
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

test("error diagnostics omit credentials in raw, nested and upstream details", (t) => {
  const secrets = [
    "sample-password",
    "654321",
    "sample-reset-token",
    "jwt-header.jwt-body.jwt-signature",
    "mongodb://sample-user:sample-db-password@database.example.test",
    "sample-cloud-secret",
  ];
  const raw = JSON.stringify({ password: secrets[0], otp: secrets[1], resetToken: secrets[2] });
  const cause = Object.assign(new Error(secrets[4]), {
    name: secrets[0],
    code: Number(secrets[1]),
    cause: new Error(secrets[5]),
  });
  const error = Object.assign(new Error(raw, { cause }), {
    operation: "reset-password.consume-token",
    upstreamErrorMessage: secrets[3],
    upstreamErrorStatusCode: Number(secrets[1]),
  });
  const logger = t.mock.method(console, "error", () => {});
  const res = response();

  errorHandler(error, {}, res, () => assert.fail("must handle the error"));

  assert.equal(res.statusCode, 500);
  const output = JSON.stringify([res.payload, ...logger.mock.calls.map(({ arguments: args }) => args)]);
  assert.match(output, /reset-password\.consume-token/);
  for (const secret of secrets) assert.ok(!output.includes(secret), "credential leaked");
});

test("raw client errors and late error stacks are not exposed", () => {
  const error = Object.assign(new Error("password=sample-password"), {
    statusCode: 400,
    publicMessage: "password=sample-password",
  });
  const res = response();
  errorHandler(error, {}, res, () => assert.fail("must handle the error"));
  assert.equal(res.statusCode, 400);
  assert.ok(!JSON.stringify(res.payload).includes("sample-password"));

  errorHandler(error, {}, { headersSent: true }, (nextError) => {
    assert.ok(!nextError.stack.includes("sample-password"));
  });
});

test("404 response does not reflect arbitrary request URLs or query values", () => {
  const res = response();
  notFoundHandler({ originalUrl: "/unknown?resetToken=sample-reset", method: "GET" }, res);
  assert.equal(res.statusCode, 404);
  assert.ok(!JSON.stringify(res.payload).includes("sample-reset"));
});
