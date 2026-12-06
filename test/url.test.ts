import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeUrl } from "../src/browser/actions.ts";

describe("normalizeUrl", () => {
  it("adds http:// for local hosts and https:// otherwise", () => {
    const cases: Array<[string, string]> = [
      ["localhost:3000", "http://localhost:3000"],
      ["localhost", "http://localhost"],
      ["app.localhost:5173/x", "http://app.localhost:5173/x"],
      ["127.0.0.1:8080/path", "http://127.0.0.1:8080/path"],
      ["192.168.1.5", "http://192.168.1.5"],
      ["[::1]:3000", "http://[::1]:3000"],
      ["example.com", "https://example.com"],
      ["example.com:8443/a?b=1", "https://example.com:8443/a?b=1"],
      ["https://example.com", "https://example.com"],
      ["http://localhost:3000", "http://localhost:3000"],
      ["about:blank", "about:blank"],
      ["data:text/html,hi", "data:text/html,hi"],
      ["file:///tmp/x.html", "file:///tmp/x.html"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(normalizeUrl(input), expected, input);
    }
  });
});
