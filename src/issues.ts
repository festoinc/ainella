const guidance = {
  INVESTIGATION_REQUIRED: [
    "No UI or API investigation has succeeded.",
    "Open the feature or call its approved API before saving scenario YAML.",
  ],
  PLANNING_PATH_FORBIDDEN: [
    "Planning can only save scenario YAML under .ainella/scenarios/.",
    "Save any remaining scenarios, then call finish with the saved scenario IDs. The manager can call test_implementation separately for each ID.",
  ],
  NETWORK_POLICY_BLOCKED: [
    "Network policy blocked this origin or method.",
    "Use an approved origin and method or call wait to request approval for the required change.",
  ],
  SETUP_REQUIRED: [
    "Ainella has no approved environment to work in.",
    "Call setup_project with name, description, environments (webUrl/apiUrl, networkPolicy), policies, roles with credentialsRef and features, then retry.",
  ],
  PENDING_CHANGES: [
    "The checkout has pending changes.",
    "Call repository_diff with the failed job id, then job_recover with the action it returns (resume to repair those same files, commit to keep them) before starting another change.",
  ],
  REPEATED_FAILURE: [
    "The same operation failed twice.",
    "Review the failure and correct its cause before starting a new job.",
  ],
  ATTEMPT_LIMIT: [
    "The attempt limit was reached.",
    "Review the last failure and correct its cause before starting a new job.",
  ],
} as const;
export type Code = keyof typeof guidance;
export class ActionError extends Error {
  code: Code;
  constructor(code: Code) {
    super(guidance[code][0]);
    this.code = code;
  }
}
export function issue(
  code: Code,
  phase: string,
  path?: string,
  cause?: string,
) {
  const [message, nextAction] = guidance[code];
  const safe =
    path &&
    path.length <= 200 &&
    /^(?:[\w-]+\/|\.ainella\/)*[\w.-]+\.(?:ts|yaml|md)$/.test(path) &&
    !path.includes("..") &&
    !/credentials|node_modules|storageState/i.test(path);
  return {
    code,
    phase,
    ...(safe && { path }),
    message: cause ? message + " " + cause : message,
    nextAction: String(nextAction),
    retryable: [
      "INVESTIGATION_REQUIRED",
      "PLANNING_PATH_FORBIDDEN",
      "NETWORK_POLICY_BLOCKED",
      "SETUP_REQUIRED",
    ].includes(code),
  };
}
export type Issue = ReturnType<typeof issue>;
export function explain(problem: Issue) {
  return [
    problem.code,
    problem.phase,
    problem.path,
    problem.message,
    problem.nextAction,
  ]
    .filter(Boolean)
    .join(" · ");
}
