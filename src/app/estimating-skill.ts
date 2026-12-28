import { takeoffGuide } from './takeoff-guide';

// Served to CLI/Wingman agents by `estimating.skill`: the shared guide plus the
// desktop commands it leaves out. Plain text; Bluewing does not enforce it.
export const estimatingSkill = `${takeoffGuide}
## Desktop commands

- Notes: notes.read, or notes.search for a topic. Annotations: annotation.list. Takeoffs: takeoff.list. For a phase or change order, switch with takeoff.select before working. The selection lasts until you change it, does not move the user's view, and is shared with anyone else using the CLI, so also put takeoffId on every request. connect and takeoff.list show which one is selected.
- If the sheets are not already named from the plan page labels, run the AI Page Naming workflow (sheet.naming.start) without asking.
- To point something out temporarily, render a sheet, snippet or construction view and pass its returned viewId in the views array of the messages.send payload. Each view accepts a caption and annotations with kind, points, and text for a text mark. Use arrow, text, line, rectangle, ellipse or revision-cloud. Normalize points from the top left of that rendered image: x = pixelX / imageWidth, y = pixelY / imageHeight (0–1). For user-attached views, open the image path on each view and inspect it alongside the saved camera or drawing bounds and annotation data.
- When a render returns notShownToUser, name its takeoff and direct the estimator to Rendered in the Wingman activity log. Opening that view switches takeoffs.
- Before you finish, run quantities.inspect and construction.inspect, each with {"payload":{"compact":true}}. Both should report complete. Read sourceCoverage in the quantities result.
- Render 3D views with construction.render. Its categories option filters by scope. Use snippet.render or sheet.render for evidence images.
- Save documents you write in projectFolder, which estimating.skill returns alongside this text (the folder holding the Bluewing project file). If it is null, ask the user where to save them. Name a handoff document <project>-<takeoffId>-handoff.html and tell the user its path.
- quantities.exportEstiMaker saves the purchased quantities for EstiMaker, named <project>-<takeoffId>.estimaker.json. In the result, a missingQuantityRowCount above zero means some items still have no quantity. Export again after changing the takeoff.
`;

/** Folder containing a project file path, for Windows or POSIX separators. */
export function projectFolder(path: string): string {
  const end = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return end > 0 ? path.slice(0, end) : end === 0 ? path.slice(0, 1) : '.';
}
