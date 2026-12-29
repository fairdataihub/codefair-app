import { afterEach, beforeEach, jest } from "@jest/globals";

// Nothing in the regression suite may reach a real service, even if a developer
// has production credentials in their shell. Live tests have a separate runner.
beforeEach(() => {
  jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error(
      "Unexpected network request in publication regression test",
    );
  });
});

afterEach(() => {
  jest.useRealTimers();
});
