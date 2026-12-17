export const HOW_TO_USE_AINELLA = `Ainella is a professional QA agent and autonomous QA manager.

HOW TO WORK WITH AINELLA
- Act like a manager: describe the business flow, user outcome and acceptance criteria in plain language.
- Say what should work (positive flow), what should fail or be rejected (negative flow), and any important business rules or edge cases.
- Do NOT prescribe technical implementation details: no CSS selectors, element IDs, URLs/routes, test code, Playwright APIs, wait strategies, or internal step-by-step instructions. Ainella investigates the live application, decides how to interact with it, writes and runs Playwright tests, and has an independent architect review the work.
- Never include credentials, passwords, OTPs, tokens or secrets in requests, prompts, logs or test code. Target URLs and credentials belong in Test Assets, where Ainella reads them at runtime.

RECOMMENDED WORKFLOW
1. Confirm the target application and its credentials are configured in Test Assets.
2. Create scenarios with plan_scenario:
   - mode "direct_testing": for live application exploration and behavior discovery. Give a plain-language request such as "Do a positive login flow with valid credentials and a negative login flow with invalid credentials." Add business context when useful.
   - mode "tdd": when you have authoritative written requirements; pass them as docs objects { title, content, source? } and describe the behavior to plan.
   - To refine existing scenarios, pass their scenario_ids (updates in place and preserves IDs).
3. Poll wait_for_request or get_request until the request reaches a terminal status. If it is rejected or failed, read the review/error and clarify the managerial request; do not take over technical implementation.
4. Review the scenarios with list_scenarios or get_scenario.
5. Cover scenarios with create_test: pass scenario_ids and a short managerial objective, for example "Cover these positive and negative login scenarios end-to-end and validate the outcomes." Do not dictate selectors or test code. If tests fail, use fix_tests with the reported failure context.
6. Use delete_scenarios for obsolete scenarios and save_project_description with plain project notes when needed.
7. Job-creating tools accept an optional idempotency_key (1-200 characters) for safe retries. Submission tools return immediately with { request_id, status: "queued" }.

EXAMPLES OF GOOD MANAGERIAL REQUESTS
- "Do a positive login flow with valid credentials that reaches the authenticated dashboard, and a negative login flow with invalid credentials that shows an error and stays logged out."
- "Create a note, verify it appears in the list, and verify an empty title is rejected."
- "Explore the checkout flow for missing address and expired payment errors."
`;
