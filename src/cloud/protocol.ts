import type { HistoryItem, Changes } from '../core/session';
import type { WireChange } from './ownership-delta';
import type { CommandCall, CommandResult, Project } from '../core/types';

/** Largest shared page preview. Real plan pages reach about 260 KB, and
 * editors skip larger images. */
export const maxPreview = 384 * 1024;

export type Role = 'owner' | 'editor' | 'viewer';
export interface Member {
  id: string;
  name: string;
  role: Role;
  /** Verified address this member signs in with. */
  email?: string | null;
}
export interface SignInOptions {
  /** The hosted WorkOS page is available to every organization. */
  sso: boolean;
  /** Organization whose members can use its own email and password. */
  password: string | null;
}
export interface Account extends Omit<Member, 'email'> {
  orgId: string;
  orgName: string;
}
export interface StorageReport {
  totals: {
    originals: number;
    reused: number;
    uploading: number;
    importing: number;
    trashed: number;
    attachments: number;
  };
  unfinished: Array<{
    id: string;
    name: string;
    created: number;
    former: 0 | 1;
    bytes: number;
  }>;
  more: boolean;
}
export interface ProjectInfo {
  id: string;
  name: string;
  revision: number;
  updated: number;
}
export interface TrashedProject {
  id: string;
  name: string;
  /** When it is permanently deleted, in Unix seconds. */
  deletes: number;
}
export interface AgentDraft {
  id: string;
  agent: string;
  takeoffId: string;
  scope: string;
  sheetId?: string;
  baseRevision: number;
  ticket?: {
    queue: string;
    state: string;
    attempt: number;
    note?: string;
    worker?: string;
  };
}
export type DraftReview = {
  work: AgentDraft;
  revision: number;
} & (
  | { conflict: string }
  | {
      liveRevision: number;
      changed: boolean;
      warnings: string[];
      patch: Changes;
    }
);
export interface Connection {
  id: string;
  kind: 'token' | 'grant';
  label: string;
  projectId: string | null;
  writable: 0 | 1 | 2;
  computeOnly: number;
  noCloudJobs: number;
  expires: number;
}
export interface Allowance {
  limit: number | null;
  used: number;
  revision: number;
}
export interface Directory {
  user: Account;
  members: Member[];
  projects: ProjectInfo[];
  /** Only owners see these. */
  trashed: TrashedProject[];
  connections: Connection[];
  storage: { bytes: number; limit: number };
  allowance: Allowance;
  emailSignIn: boolean;
}
/** Instructions an organization's owners write for every agent it connects. */
export interface SkillInfo {
  name: string;
  description: string;
  revision: number;
  updated: number;
}
export interface Skill extends SkillInfo {
  content: string;
}
/** The handoff document stored for one takeoff. */
export interface HandoffInfo {
  takeoffId: string;
  draft: boolean;
  /** Milliseconds. */
  updated: number;
}
export const handoffLimit = 25 * 1024 * 1024;
export type JobSource = 'web' | 'helper' | 'team' | 'cloud' | 'cache' | 'local';
export type Usage = Record<JobSource, number> & { day: string };
export interface ComputeReport extends Usage {
  available: Record<'web' | 'helper' | 'team', number>;
  databaseBytes?: number;
}
export function emptyUsage(): Usage {
  return {
    day: new Date().toISOString().slice(0, 10),
    web: 0,
    helper: 0,
    team: 0,
    cloud: 0,
    cache: 0,
    local: 0,
  };
}
export interface ProjectSync {
  revision: number;
  snapshot?: Project;
  changes?: WireChange[];
  history: { undo: HistoryItem[]; redo: HistoryItem[] };
}
export interface Edit extends CommandCall {
  operationId: string;
  expectedRevision: number;
  /** Only add the pages of an uploaded PDF, after the sheets already there.
   * Pages already in the project are left alone, so a retry is safe. */
  addSheets?: true;
}
export interface EditResult {
  result: Omit<CommandResult, 'project'>;
  revision: number;
  replayed?: boolean;
}
/** A view reference contains coordinates only. The editor paints its own pixels. */
export interface SharedPlan {
  projectId: string;
  takeoffId: string;
  revision: number;
  caption?: string;
  view: {
    kind: 'plan';
    sheetId: string;
    bounds: { x: number; y: number; width: number; height: number };
    mode: 'plan' | 'combined' | 'takeoff';
    highlightIds?: string[];
    categories?: (string | null)[];
  };
  frame: { width: number; height: number };
  annotations: never[];
}
export interface LiveNotice {
  kind: 'revision' | 'work' | 'message' | 'control' | 'agent';
  revision: number;
  by: string;
  command: string;
  at: number;
  visual?: SharedPlan;
  /** The edit itself, when it is small. It continues from the revision before,
   * exactly as a sync from there would. Older tabs ignore it and ask. */
  sync?: Pick<ProjectSync, 'changes' | 'history'>;
}
export const partSize = 8 * 1024 * 1024;
export const apiVersion = '1';
