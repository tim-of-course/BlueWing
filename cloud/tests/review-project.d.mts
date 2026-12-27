export function withReviewProject(
  check: (fixture: {
    projectId: string;
    reply: (question: string) => Promise<void>;
  }) => Promise<void>,
): Promise<void>;
