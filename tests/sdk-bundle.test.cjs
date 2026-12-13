const assert = require("node:assert/strict");
const { test } = require("node:test");
const { sdkBundleProblem } = require("./sdk-bundle.cjs");

// The other tests load dist/sdk.cjs. A bundle from another SDK revision makes them fail for reasons
// that have nothing to do with the change being tested, so this test names the cause.
test("dist/sdk.cjs was built from the pinned SDK revision", () => {
    assert.equal(sdkBundleProblem(), undefined);
});
