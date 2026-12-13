// Playwright's JSON reporter omits expect steps. Retain only the step title
// and matcher names, never actual values, arguments or assertion messages.
module.exports = class Expectations {
  onTestEnd(_, result) {
    for (const step of result.steps) {
      if (
        step.category !== "test.step" ||
        step.error ||
        !/^\d+\. /.test(step.title)
      )
        continue;
      const assertions = step.steps.filter(
        (s) => s.category === "expect" && !s.error,
      );
      if (!assertions.length || step.steps.some((s) => s.error)) continue;
      result.annotations.push({
        type: "ainella-step",
        description: JSON.stringify([
          step.title,
          assertions.map(
            (s) => s.title.match(/^Expect "(\w+)"/)?.[1] || "expect",
          ),
        ]),
      });
    }
  }
};
