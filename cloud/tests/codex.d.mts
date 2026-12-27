export function verifyCodex(options: {
  relay?: boolean;
  authorize: (url: string, projectId: string) => Promise<void>;
}): Promise<void>;
