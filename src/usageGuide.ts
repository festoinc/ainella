export const HOW_TO_USE_AINELLA = `Ainella is a professional QA agent and autonomous QA manager.

HOW TO WORK WITH AINELLA
- Act like a manager: describe the business flow, user outcome and acceptance criteria in plain language.
- Say what should work (positive flow), what should fail or be rejected (negative flow), and any important business rules or edge cases.
- Do NOT prescribe technical implementation details: no CSS selectors, element IDs, URLs/routes, test code, Playwright APIs, wait strategies, or internal step-by-step instructions. Ainella investigates the live application, decides how to interact with it, writes and runs Playwright tests, and has an independent architect review the work.
- Never include credentials, passwords, OTPs, tokens or secrets in requests, prompts, logs, test code or the project description. Target URLs and credentials belong in Test Assets, where Ainella reads them at runtime.

IMPORTANT DISCOVERIES AND THE MAIN PROJECT DESCRIPTION
- Whenever planning, testing or review uncovers important business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions or discovered behavior, save it into the main project description with update_project_description so future work has durable context.
- Use get_project_description first to read the current project description before updating it.
- Describe notes in plain language as a manager. Do NOT include selectors, routes, test code, technical implementation details or internal instructions, and never include credentials, passwords, tokens or secrets.
- Updates replace the single latest-only project description (there is no version history or old description versions); the updated description becomes context for later planning, testing and review.

RECOMMENDED WORKFLOW
1. Confirm the target application and its credentials are configured in Test Assets.
2. Read the current main project description with get_project_description when you need existing business context.
3. Create scenarios with plan_scenario:
   - mode "direct_testing": for live application exploration and behavior discovery. Give a plain-language request such as "Do a positive login flow with valid credentials and a negative login flow with invalid credentials." Add business context when useful.
   - mode "tdd": when you have authoritative written requirements; pass them as docs objects { title, content, source? } and describe the behavior to plan.
   - To refine existing scenarios, pass their scenario_ids (updates in place and preserves IDs).
4. Poll wait_for_request or get_request until the request reaches a terminal status. If it is rejected or failed, read the review/error and clarify the managerial request; do not take over technical implementation.
5. Review the scenarios with list_scenarios or get_scenario.
6. Cover scenarios with create_test: pass scenario_ids and a short managerial objective, for example "Cover these positive and negative login scenarios end-to-end and validate the outcomes." Do not dictate selectors or test code. If tests fail, use fix_tests with the reported failure context.
7. Use delete_scenarios for obsolete scenarios. When work uncovers important business rules, terminology, constraints, acceptance criteria, domain knowledge, conventions or discovered behavior, update_project_description with plain-language managerial notes (read get_project_description first if useful) to keep the single latest-only project description current.
8. Job-creating tools accept an optional idempotency_key (1-200 characters) for safe retries. Submission tools return immediately with { request_id, status: "queued" }.

EXAMPLES OF GOOD MANAGERIAL REQUESTS
- "Do a positive login flow with valid credentials that reaches the authenticated dashboard, and a negative login flow with invalid credentials that shows an error and stays logged out."
- "Create a note, verify it appears in the list, and verify an empty title is rejected."
- "Explore the checkout flow for missing address and expired payment errors."
- "Save these discovered business rules to the project description: refunds are allowed within 30 days of purchase, and expired payment cards must show a plain-language error."
`;
