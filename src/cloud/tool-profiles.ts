// Optional discovery views. Always enforce the underlying grant as well.
const shared = [
  'skill_read',
  'project_list',
  'project_read',
  'wingman_read',
  'wingman_image',
  'sheet_render',
];
export const toolProfiles = {
  plans: {
    task: 'Screen plans with sheet_search, compare regions with sheet_survey, and confirm details with sheet_inspect.',
    tools: [
      ...shared,
      'sheet_search',
      'sheet_survey',
      'sheet_find',
      'sheet_inspect',
      'sheet_text',
    ],
  },
  trace: {
    task: 'Use the assigned workId or claim with work_next. Use sheet_inspect, read command_guide before editing, save on work_edit, then check work_review. Report ready through work_next for queued work.',
    tools: [
      ...shared,
      'sheet_inspect',
      'library_read',
      'command_guide',
      'work_next',
      'work_edit',
      'work_review',
    ],
  },
  lead: {
    task: 'Coordinate a queue with work_start and activity. Use work_review before work_submit. Only publish reviewed changes when authorized.',
    tools: [
      ...shared,
      'project_create',
      'plan_upload',
      'project_import',
      'activity',
      'project_changes',
      'estimate',
      'work_start',
      'work_next',
      'work_review',
      'work_submit',
      'work_discard',
      'wingman_send',
    ],
  },
};
export type ToolProfile = keyof typeof toolProfiles;
export function isToolProfile(value: string): value is ToolProfile {
  return Object.hasOwn(toolProfiles, value);
}
