import type { Buffer } from 'node:buffer';
import type { Assembly, Project } from '../../src/core/types';

export declare function largeProject(
  base: Project,
  assetId: string,
  library: { assemblies: Record<string, Assembly> },
  traces: number,
): Project;
export declare function upload(project: Project): Buffer;
