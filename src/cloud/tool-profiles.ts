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
    task: 'Claim queued work with work_next and inspect. In parallel, read closer crops and command_guide for geometry.put, group.updateMembers and opening.put. Send the whole region as one work_next finish, with inspect for the next. To see traces first, use work_edit, render, then report ready. For an assigned workId, use work_edit with review true.',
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
    task: 'Coordinate a queue with work_start and activity. Review drafts with work_review, then pass each check to one parallel work_submit. Only publish reviewed changes when authorized.',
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
